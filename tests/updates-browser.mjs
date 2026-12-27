import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const rows = (page) => page.locator(".runRow .runTitle");
const heading = (page, id) =>
  page.getByRole("heading", { name: "Run #" + id, exact: true });
const missing = (page) =>
  page.getByRole("alert").filter({ hasText: "does not match" });
const updates = "/api/v1/updates?since=";

// Delay an actual server response, including its original device and cursor.
async function hold(page, pattern) {
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const timeout = setTimeout(
    () => ready.reject(Error("No request for " + pattern)),
    7500,
  );
  await page.route(
    pattern,
    async (route) => {
      const response = await route.fetch();
      clearTimeout(timeout);
      ready.resolve();
      await resume.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return { ready: ready.promise, resume: resume.resolve };
}

async function setup(t) {
  const api = await assistantServer(t);
  for (const repo of ["org/one", "org/two"])
    await api.call("projects", { repo });
  api.sql(`
    BEGIN;
    WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id < 206)
    INSERT INTO runs(id,repo,number,request,state,title,result)
    SELECT id,CASE id WHEN 4 THEN 'org/two' ELSE 'org/one' END,10,
           'test-'||id,'Done','Review '||id,'Result '||id FROM seq;
    INSERT INTO assignments(run,kind,question) VALUES(3,'Manual','Private task');
    INSERT INTO bindings(run,workflow,parent,step,answer)
      VALUES(1,1,NULL,'first',1),(2,1,1,'second',1);
    INSERT INTO problems(repo,code,detail,run) VALUES('org/one','old','Inspect previous run',2);
    UPDATE runs SET state='Blocked',number=9 WHERE id<3;
    COMMIT;
  `);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  context.setDefaultTimeout(7500);
  const errors = [];
  context.on("weberror", (error) => errors.push(error.error().message));
  t.after(() => assert.deepEqual(errors, []));
  const urls = [];
  context.on("request", (req) => urls.push(req.url().slice(api.origin.length)));
  async function session(cookie) {
    const [name, value] = cookie.split("=");
    await context.addCookies([
      { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
    ]);
  }
  await session(api.cookie);
  async function tab(path = "runs") {
    const page = await context.newPage();
    await page.goto(api.origin + "/#/" + path);
    await page.getByText("Connected", { exact: true }).waitFor();
    return page;
  }
  const snapshots = () => urls.filter((u) => u === "/api/v1/snapshot").length;
  return { ...api, session, tab, urls, snapshots };
}

test("incremental reads keep two tabs current through SSE, mutations and tab handoff", async (t) => {
  const { tab, sql, snapshot, snapshots, urls } = await setup(t);
  const first = await tab();
  const second = await tab();
  const before = await snapshot();
  assert.equal(await rows(first).count(), 200);
  assert.equal(await rows(first).last().innerText(), "Review 7");
  assert.equal(urls.filter((u) => u === "/api/v1/events").length, 1);
  const delta = first.waitForResponse(
    async (r) =>
      r.url().endsWith(updates + before.cursor) &&
      (await r.json()).runs?.some((x) => x.id === 207),
  );
  sql(
    "INSERT INTO runs(id,repo,number,request,state,title) VALUES(207,'org/one',11,'new','Done','New review')",
  );
  const body = await (await delta).json();
  assert.deepEqual(
    body.runs.map((r) => r.id),
    [207],
  );
  assert.equal(body.runIds.length, 200);
  assert.equal(body.projects, undefined);
  for (const page of [first, second]) {
    await page.getByText("New review", { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 200);
    assert.equal(await rows(page).last().innerText(), "Review 8");
  }
  // Hold a real read from before the mutation until its POST has succeeded.
  await button(first, "Members").click();
  const pending = await hold(first, "**/api/v1/updates?*");
  await button(first, "Refresh").click();
  await pending.ready;
  await first.getByLabel("Viewer name").fill("Test viewer");
  await button(first, "Create code").click();
  await first.getByLabel("Viewer code").waitFor();
  pending.resume();
  await first.getByText("Test viewer", { exact: true }).waitFor();
  await first.close();
  sql("DELETE FROM runs WHERE id=207");
  await second.getByText("Review 7", { exact: true }).waitFor();
  assert.equal(await rows(second).first().innerText(), "Review 206");
  assert.equal(await rows(second).count(), 200);
  assert.equal(snapshots(), 2);
});

test("the list and the page of a run say how long it worked, and count on while it works", async (t) => {
  const { tab, sql } = await setup(t);
  sql("INSERT INTO run_work(run,worked) VALUES(206,75),(205,3725)");
  const page = await tab();
  const took = (id) =>
    page
      .locator(".runRow", {
        has: page.getByText("Review " + id, { exact: true }),
      })
      .locator(".runTook");
  assert.equal(await took(206).innerText(), "1 min");
  assert.equal(await took(205).innerText(), "1 h 2 min");
  // Nothing is known about a run that never worked.
  assert.equal(await took(203).innerText(), "");
  sql("UPDATE runs SET state='Preparing' WHERE id=204");
  await took(204)
    .filter({ hasText: /^\d s$/ })
    .waitFor();
  // The server sends nothing while the run works.
  const seen = await took(204).innerText();
  await took(204).filter({ hasNotText: seen }).waitFor();
  sql(`UPDATE run_work SET since=since-100 WHERE run=204;
       UPDATE runs SET state='Done' WHERE id=204;`);
  await took(204).filter({ hasText: "1 min" }).waitFor();
  await took(204).click();
  await heading(page, 204).waitFor();
  const fact = page.locator(".runFacts div", { hasText: "Worked" });
  assert.equal(await fact.locator("dd").innerText(), "1 min");
});

test("historical links and in-app navigation read one exact run outside the recent list", async (t) => {
  const { tab, origin, sql, snapshots, urls } = await setup(t);
  const page = await tab("problems");
  await page
    .getByRole("link", { name: "PR #9 · Review 2", exact: true })
    .click();
  await heading(page, 2).waitFor();
  assert.ok(page.url().endsWith("#/runs/local/2?project=org%2Fone"));
  assert.ok(urls.includes("/api/v1/runs/2?repo=org%2Fone"));
  await button(page, "Open parent run #1").click();
  await heading(page, 1).waitFor();
  await page.getByText("Result 1", { exact: true }).waitFor();
  sql("UPDATE runs SET result='Updated history' WHERE id=1");
  await page.getByText("Updated history", { exact: true }).waitFor();
  assert.equal(await rows(page).count(), 200);
  assert.equal(await rows(page).last().innerText(), "Review 7");
  await page.goBack();
  await heading(page, 2).waitFor();
  const link = (id, repo) =>
    page.goto(
      origin + "/#/runs/local/" + id + "?project=" + encodeURIComponent(repo),
    );
  for (const id of [1, 206]) {
    await link(id, "org/two");
    await missing(page).waitFor();
    assert.equal(await page.locator(".runPage").count(), 0);
    await link(id, "org/one");
    await heading(page, id).waitFor();
  }
  await link(999, "org/one");
  await missing(page).waitFor();
  sql(
    "INSERT INTO runs(id,repo,number,request,state,title) VALUES(999,'org/one',12,'later','Done','Arrived later')",
  );
  await page.getByText("Arrived later").waitFor();
  assert.equal(await page.locator(".runPage").count(), 0);
  assert.equal(snapshots(), 1);
});

test("a late detail cannot overwrite navigation and a cursor gap requests a clean snapshot", async (t) => {
  const { tab, origin, sql, snapshots } = await setup(t);
  const page = await tab();
  const pending = await hold(page, "**/api/v1/runs/1");
  await page.goto(origin + "/#/runs/local/1");
  await pending.ready;
  await rows(page).first().click();
  await heading(page, 206).waitFor();
  pending.resume();
  const reset = page.waitForResponse(
    async (r) => r.url().includes(updates) && (await r.json()).reset,
  );
  sql(`BEGIN;
      INSERT INTO events(run) VALUES(NULL);
      DELETE FROM events WHERE seq=last_insert_rowid();
      UPDATE runs SET result='Current after reset' WHERE id=206;
      COMMIT;`);
  await reset;
  await page.getByText("Current after reset", { exact: true }).waitFor();
  assert.equal(await heading(page, 206).count(), 1);
  assert.equal(snapshots(), 2);
});

test("shared cookie changes discard delayed admin details and sign-out clears both tabs", async (t) => {
  const { tab, origin, sql, session, call, login } = await setup(t);
  const { code } = await call(
    "devices/invite",
    { name: "Restricted", repo: "org/one" },
    200,
  );
  const viewer = await login(code);
  const first = await tab("runs/local/3");
  await first.getByText("Private task", { exact: true }).waitFor();
  const second = await tab("members");
  const pending = await hold(first, "**/api/v1/runs/4");
  await first.goto(origin + "/#/runs/local/4");
  await pending.ready;
  await session(viewer);
  await button(second, "Refresh").click();
  await second.getByText("Administrator access required.").waitFor();
  sql("UPDATE runs SET title='Visible now' WHERE id=206");
  await first.getByText("Visible now", { exact: true }).waitFor();
  await missing(first).waitFor();
  pending.resume();
  const blocked = first.waitForResponse((r) =>
    r.url().endsWith("/api/v1/runs/3"),
  );
  await first.goto(origin + "/#/runs/local/3");
  assert.equal((await blocked).status(), 404);
  await missing(first).waitFor();
  await first.goto(origin + "/#/runs/local/2");
  await heading(first, 2).waitFor();
  assert.equal(await button(first, "Discuss this run").count(), 0);
  for (const page of [first, second])
    assert.doesNotMatch(
      await page.locator("body").innerText(),
      /Private task|org\/two|Result 4\b/,
    );
  await button(second, "Sign out").click();
  for (const page of [first, second]) {
    await page.getByLabel("Pairing code").waitFor();
    assert.equal(await page.locator(".runPage, .runRow").count(), 0);
  }
});

test("a direct response from a new device forces a fresh authorization before showing it", async (t) => {
  const { tab, origin, session, call, login, snapshots } = await setup(t);
  const { code } = await call(
    "devices/invite",
    { name: "Restricted", repo: "org/one" },
    200,
  );
  const viewer = await login(code);
  const page = await tab("members");
  const pending = await hold(page, "**/api/v1/updates?*");
  await button(page, "Refresh").click();
  await pending.ready;
  await session(viewer);
  await page.goto(origin + "/#/runs/local/2");
  await heading(page, 2).waitFor();
  pending.resume();
  assert.equal(snapshots(), 2);
  assert.equal(await button(page, "Discuss this run").count(), 0);
  assert.equal(await button(page, "Members").count(), 0);
});
