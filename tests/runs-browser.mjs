// Optional browser exercise for the list of runs: what waits, one row for each
// pull request, search, older runs and notifications.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

const graph = {
  entry: "review",
  steps: [
    {
      id: "review",
      type: "read",
      name: "Review",
      identity: { name: "Software engineer" },
      instructions: "Look",
      yes: "ask",
      no: "ask",
    },
    { id: "ask", type: "approval", name: "Merge it?", instructions: "Go on?" },
  ],
};
/** One run of the workflow on a pull request, after its parent. */
const step = (id, number, title, state, result, parent = null) => {
  const ask = parent !== null;
  return `INSERT INTO runs(id,repo,number,request,sha,state,title,result)
      VALUES(${id},'org/one',${number},'r${id}','${String(id).padStart(40, "a")}','${state}','${title}','${result}');
    INSERT INTO bindings(run,workflow,parent,step,answer)
      VALUES(${id},1,${parent},'${ask ? "ask" : "review"}',${state === "Done" ? 1 : "NULL"});
    INSERT INTO automatic VALUES(${id},'main',1,1);`;
};

async function setup(t, github) {
  const api = await assistantServer(t, github);
  for (const repo of ["org/one", "org/two"])
    await api.call("projects", { repo });
  api.sql(`BEGIN;
    INSERT INTO workflows VALUES('org/one',1,'${JSON.stringify(graph)}');
    WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id < 206)
    INSERT INTO runs(id,repo,number,request,state,title,result,created)
    SELECT id,'org/two',id,'old-'||id,'Done','Old change '||id,'Fine',unixepoch()-172800 FROM seq;
    ${step(301, 41, "Fix price rounding", "Done", "Rounding is **wrong** for JPY.")}
    ${step(302, 41, "Fix price rounding", "Superseded", "Go on?", 301)}
    ${step(311, 41, "Fix price rounding", "Done", "Rounding is right now.")}
    ${step(312, 41, "Fix price rounding", "Awaiting approval", "Go on?", 311)}
    ${step(321, 42, "Retry uploads", "Blocked", "No space left")}
    COMMIT;`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = api.cookie.split("=");
  await context.addCookies([{ url: api.origin, name, value }]);
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  return { ...api, page };
}

test("Runs — one row for each pull request, with what waits for an answer above", async (t) => {
  const { origin, page, sql } = await setup(t);
  await page.goto(origin + "/#/runs");
  const waiting = page.getByRole("region", { name: "Waiting for your answer" });
  const row = waiting.locator(".runRow");
  await row.waitFor();
  assert.equal(await row.count(), 1);
  assert.match(await row.innerText(), /Fix price rounding/);
  await page
    .locator("aside")
    .getByRole("button", { name: /^Needs attention\s*1$/ })
    .waitFor();
  // The four runs of the pull request are its steps, the newest commit first.
  await waiting
    .getByRole("button", { name: "Show steps: Fix price rounding" })
    .click();
  const steps = waiting.getByRole("list", {
    name: "Steps of Fix price rounding",
  });
  assert.deepEqual(
    (await steps.locator(".runWhere").allInnerTexts()).map(
      (s) => s.match(/#(\d+)/)[1],
    ),
    ["311", "312", "301", "302"],
  );
  assert.deepEqual(await steps.locator(".runTitle").allInnerTexts(), [
    "Review",
    "Merge it?",
    "Review",
    "Merge it?",
  ]);
  await page.screenshot({ path: "target/runs.png" });

  // A line names its step, also after the workflow was saved again.
  const retry = page.locator(".runRow", { hasText: "Retry uploads" });
  assert.equal(await retry.locator(".runWho").innerText(), "Review");
  sql(
    `INSERT INTO workflows SELECT repo,2,body FROM workflows WHERE repo='org/one'`,
  );
  await page.reload();
  await retry.waitFor();
  assert.equal(await retry.locator(".runWho").innerText(), "Review");

  // The search finds a step, a run and a title; the status narrows it.
  const search = page.getByLabel("Search runs");
  const rows = page.locator(".runRow");
  await search.fill("run #301");
  assert.equal(await rows.count(), 1);
  await search.fill("uploads");
  assert.match(await rows.innerText(), /Retry uploads/);
  await search.fill("no such thing");
  await page.getByText(/Nothing matches among the newest 200 runs/).waitFor();
  await page.getByRole("button", { name: "Clear filter" }).click();
  await page.getByLabel("Status").selectOption("stopped");
  assert.equal(await rows.count(), 1);
  await page.getByLabel("Status").selectOption("");

  // Older runs come from the server, and the list says when it has them all.
  assert.equal(
    await page.getByText("Old change 1", { exact: true }).count(),
    0,
  );
  await page.getByText("The newest 200 runs are listed.").waitFor();
  await page.getByRole("button", { name: "Show older runs" }).click();
  await page.getByText("Old change 1", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Show older runs" }).count(),
    0,
  );

  await page.setViewportSize({ width: 390, height: 780 });
  assert(
    await page
      .locator(".runList")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await page.screenshot({ path: "target/runs-390.png" });
  await page.setViewportSize({ width: 1280, height: 800 });

  // The question comes with the result that led to it.
  await row.click();
  await page.getByRole("region", { name: "Question" }).waitFor();
  const before = page.getByRole("region", { name: "Result of Review" });
  await before.getByText("Rounding is right now.").waitFor();
  assert.equal(
    await page
      .locator(".runFacts")
      .getByRole("link", { name: "#41" })
      .getAttribute("href"),
    "https://github.com/org/one/pull/41",
  );
  const always = page.getByRole("checkbox", {
    name: "Always approve this step",
  });
  assert.equal(await always.isChecked(), false);
  await always.check();
  await page.getByText(/goes on without asking anyone/).waitFor();
  await page.screenshot({ path: "target/approval.png" });
});

test("Runs — skipped pull requests say why, and one starts the real workflow", async (t) => {
  // GitHub does not answer, so no scan takes these away again.
  const { origin, page, sql } = await setup(t, (_, res) =>
    res.writeHead(503).end(),
  );
  sql(`INSERT INTO policies(repo,enabled) VALUES('org/one',1);
    INSERT INTO skipped_pulls VALUES
      ('org/one',50,'a','Add an export',NULL,'dana','developer'),
      ('org/one',51,'b','Bump the parser',NULL,'robot[bot]','author'),
      ('org/two',7,'c','Old idea',NULL,'mona','earlier');`);
  await page.goto(origin + "/#/runs");
  const group = page.getByRole("region", { name: "Skipped pull requests" });
  await group.getByText("Developer was off").waitFor();
  await group.getByText("Open before automation started").waitFor();
  await page.screenshot({ path: "target/runs-skipped.png" });
  const start = (name) =>
    group.getByRole("button", { name: "Start workflow · " + name });
  // Automation of the other project is off.
  assert.equal(await start("org/two #7").isDisabled(), true);

  let sent;
  await page.route("**/api/v1/workflow-trials", (route) => {
    sent = route.request().postDataJSON();
    sql("DELETE FROM skipped_pulls WHERE number=50");
    return route.fulfill({ json: { id: 400 } });
  });
  await start("org/one #50").click();
  await start("org/one #50").waitFor({ state: "detached" });
  assert.deepEqual([sent.repo, sent.number, sent.version], ["org/one", 50, 1]);

  // The search and the status find them too. Many of them stay folded.
  await page.getByLabel("Search runs").fill("parser");
  assert.equal(await group.locator(".runSkip").count(), 1);
  assert.equal(await page.locator(".runRow").count(), 0);
  await page.getByLabel("Search runs").fill("");
  await page.getByLabel("Status").selectOption("stopped");
  assert.equal(await group.count(), 0);
  await page.getByLabel("Status").selectOption("");
  sql(`WITH RECURSIVE seq(n) AS (SELECT 60 UNION ALL SELECT n+1 FROM seq WHERE n<80)
    INSERT INTO skipped_pulls SELECT 'org/one',n,'x','Change '||n,NULL,'dana','earlier' FROM seq;`);
  const toggle = group.getByRole("button", { name: "Skipped 23" });
  await toggle.waitFor();
  assert.equal(await group.locator(".runSkip").count(), 0);
  await toggle.click();
  assert.equal(await group.locator(".runSkip").count(), 23);
  await page.setViewportSize({ width: 390, height: 780 });
  assert(
    await page
      .locator(".runList")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await page.screenshot({ path: "target/runs-skipped-390.png" });
});

test("Runs — an administrator who looks away gets a notification of what is new", async (t) => {
  const { origin, page, sql } = await setup(t);
  await page.addInitScript(() => {
    window.shown = [];
    let permission = "default";
    window.Notification = class {
      static get permission() {
        return permission;
      }
      static async requestPermission() {
        return (permission = "granted");
      }
      constructor(title, options) {
        window.shown.push({ title, ...options });
        window.last = this;
      }
      close() {}
    };
    window.away = false;
    document.hasFocus = () => !window.away;
  });
  await page.goto(origin + "/#/runs");
  await page.getByRole("button", { name: "Notify me" }).click();
  await page.getByRole("button", { name: "Notifications on" }).waitFor();
  const add = (id, number, title) =>
    sql(
      `BEGIN;${step(id, number, title, "Done", "Fine")}
       ${step(id + 1, number, title, "Awaiting approval", "Go on?", id)}COMMIT;`,
    );
  // Nothing while the page is in front, and nothing for what waited before.
  add(401, 51, "Seen change");
  await page.getByText("Seen change").first().waitFor();
  assert.deepEqual(await page.evaluate(() => window.shown), []);
  await page.evaluate(() => (window.away = true));
  add(411, 52, "Missed change");
  await page.waitForFunction(() => window.shown.length > 0);
  assert.deepEqual(await page.evaluate(() => window.shown), [
    {
      title: "Your answer is needed: Merge it?",
      body: "PR #52 · Missed change",
      tag: "mergeyard run 412",
    },
  ]);
  assert.match(await page.title(), /^\(\d+\) MergeYard$/);
  await page.evaluate(() => window.last.onclick());
  await page.getByRole("heading", { name: "Run #412", exact: true }).waitFor();
});
