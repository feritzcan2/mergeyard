// Optional browser exercise for a suggestion after a long run: where it is
// listed, how it reads, and the change that Assistant prepares from it.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/shop";
const step = {
  id: "unit",
  name: "Unit tests",
  type: "command",
  instructions: "npm test || exit 10",
};
const detail =
  "Run the tests in UTC\n\nThe run took **25 minutes**. Twelve tests failed because of the time zone.\n\n- Add `TZ=UTC` in front of `npm test`.\n- It saves about 10 minutes.";

test("browser — a suggestion after a long run becomes a change to check", async (t) => {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  // The second look finds the same again.
  const [title, text] = [detail.split("\n")[0], detail.split("\n\n")[1]];
  const api = await assistantServer(t, undefined, async (payload) => {
    if (!payload.system.includes("has just ended after")) return;
    await released;
    return { use: [["suggest", { title, text }]] };
  });
  await api.call("projects", { repo });
  const flow = { entry: step.id, steps: [step] };
  await api.call("workflows", { repo, version: 0, flow });
  api.sql(`BEGIN;
    INSERT INTO runs(id,repo,number,request,sha,title,state,result,updated)
      VALUES(2,'${repo}',7,'r2','${"a".repeat(40)}','Round prices','Done','Passed',unixepoch());
    INSERT INTO bindings(run,workflow,step,answer) VALUES(2,1,'unit',1);
    INSERT INTO run_work(run,worked) VALUES(2,1500);
    INSERT OR REPLACE INTO advice(run,step,digest,state,text) VALUES(2,'unit','','Looked','${detail}');
    INSERT OR REPLACE INTO problems(repo,code,detail,run) VALUES('${repo}','advice-unit','${detail}',2);
    COMMIT;`);
  api.suggest("Prepare the change that you suggested for run #2.", {
    kind: "step",
    name: "unit",
    fields: { instructions: "TZ=UTC npm test || exit 10" },
  });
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

  await page.goto(api.origin + "/#/problems?project=org%2Fshop");
  await page.getByText("Suggestions from Assistant").waitFor();
  const row = page.locator("article", { hasText: "Run the tests in UTC" });
  // The reasons are for the page of the run.
  assert.doesNotMatch(await row.innerText(), /Twelve tests/);
  await page.screenshot({ path: "target/advice-list.png" });
  await row.getByRole("button", { name: "Read the suggestion" }).click();

  const part = page.getByRole("region", { name: "Suggestion" });
  await part.getByText("Run the tests in UTC").waitFor();
  await part.getByText("Details").click();
  await part.getByText("Twelve tests failed").waitFor();
  await page.screenshot({ path: "target/advice-run.png" });
  await page.setViewportSize({ width: 390, height: 700 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.setViewportSize({ width: 1280, height: 800 });

  // It asks for another look, and the earlier suggestion stays meanwhile.
  await part.getByRole("button", { name: "Look again" }).click();
  await part.getByText(/^Assistant (looks|is looking) at this run/).waitFor();
  await part.getByText("Run the tests in UTC").waitFor();
  await page.screenshot({ path: "target/advice-looking.png" });
  release();
  await part.getByRole("button", { name: "Look again" }).waitFor();

  await part.getByRole("button", { name: "Prepare this change" }).click();
  const save = page.getByRole("button", { name: "Save workflow" });
  await save.waitFor();
  // The plan asks for the decision now, so the page no longer offers to prepare it.
  await part
    .getByRole("button", { name: "Prepare this change" })
    .waitFor({ state: "detached" });
  await page.screenshot({ path: "target/advice-change.png" });
  const asked = api.requests.filter((r) =>
    r.messages[0].content.startsWith("Prepare the change"),
  );
  assert.equal(asked.length, 1);
  assert.equal((await api.snapshot()).projects[0].workflow, 1);

  // The suggestion is settled with the change.
  await save.click();
  await save.waitFor({ state: "hidden" });
  const left = (await api.snapshot()).problems;
  assert.deepEqual(
    left.filter((p) => p.code === "advice-unit"),
    [],
  );
  assert.deepEqual(errors, []);
});

test("browser — the conversation shows a look at a long run and brings what it found", async (t) => {
  const gates = [];
  const api = await assistantServer(t, undefined, async (payload) => {
    if (!payload.system.includes("has just ended after")) return;
    const found = await new Promise((resolve) => gates.push(resolve));
    return found
      ? { use: [["suggest", { title: "Run the tests in UTC", text: found }]] }
      : { use: [["read", { view: "runs" }]] };
  });
  t.after(() => gates.forEach((open) => open()));
  await api.call("projects", { repo });
  const flow = { entry: step.id, steps: [step] };
  await api.call("workflows", { repo, version: 0, flow });
  api.suggest("Prepare the change that you suggested for run #2.", {
    kind: "step",
    name: "unit",
    fields: { instructions: "TZ=UTC npm test || exit 10" },
  });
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
  await page.goto(api.origin + "/#/runs?project=org%2Fshop");
  const toggle = page.locator(".paToggle");
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");

  // A long run ends. The line below the page says what happens, and moves.
  api.sql(`BEGIN;
    INSERT INTO runs(id,repo,number,request,sha,title,state,result,updated)
      VALUES(2,'${repo}',7,'r2','${"a".repeat(40)}','Round prices','Done','Passed',unixepoch());
    INSERT INTO bindings(run,workflow,step,answer) VALUES(2,1,'unit',1);
    INSERT INTO run_work(run,worked) VALUES(2,1500);
    COMMIT;`);
  await page.getByText("Assistant looks at why run #2 took long").waitFor();
  assert.equal(await page.locator(".paToggle.paAtWork .paDots").count(), 1);
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await page.screenshot({ path: "target/advice-talk-closed.png" });
  await page.getByRole("button", { name: "Watch" }).click();
  const part = page.getByRole("group", {
    name: "Assistant on the time of run #2",
  });
  await part.getByText("This took 25 minutes.").waitFor();
  await page.screenshot({ path: "target/advice-talk-looking.png" });
  await page.getByRole("button", { name: "Close assistant" }).click();

  // What it found opens the conversation by itself.
  while (!gates.length) await page.waitForTimeout(25);
  gates[0]("Twelve tests failed because of the **time zone**.");
  await part.getByText("Run the tests in UTC").waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator(".paToggle.paAtWork").count(), 0);
  await page.screenshot({ path: "target/advice-talk.png" });

  // One press asks for the change here, and it is about this run.
  await part.getByRole("button", { name: "Prepare this change" }).click();
  const save = page.getByRole("button", { name: "Save workflow" });
  await save.waitFor();
  const prepare = part.getByRole("button", { name: "Prepare this change" });
  assert.equal(await prepare.count(), 0);
  // Its place takes the decision, also after a reload.
  const onMap = part.getByRole("button", { name: "Show on Workflow" });
  const accept = part.getByRole("button", { name: "Save change" });
  await onMap.or(accept).waitFor();
  if (await onMap.count()) await onMap.click();
  await accept.waitFor();
  await page.reload();
  await save.waitFor();
  if ((await toggle.getAttribute("aria-expanded")) === "false")
    await toggle.click();
  await accept.waitFor();
  assert.equal(await prepare.count(), 0);
  await page.screenshot({ path: "target/advice-talk-ready.png" });
  await accept.click();
  await save.waitFor({ state: "hidden" });
  await part.waitFor({ state: "detached" });
  assert.equal((await api.snapshot()).projects[0].workflow, 2);

  // Another look finds nothing and says so.
  await api.call("runs/2/advice", {});
  while (gates.length < 2) await page.waitForTimeout(25);
  await part.waitFor();
  gates[1]();
  await page
    .getByText("Assistant looked at run #2 and has nothing to suggest.")
    .waitFor();
  await part.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
});

test("browser — a run without a look shows the open suggestion of the earlier one", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const flow = { entry: step.id, steps: [step] };
  await api.call("workflows", { repo, version: 0, flow });
  const run = (id, worked) => `
    INSERT INTO runs(id,repo,number,request,sha,title,state,result,updated)
      VALUES(${id},'${repo}',7,'r${id}','${"a".repeat(40)}','Round prices','Done','Passed',unixepoch());
    INSERT INTO bindings(run,workflow,step,answer) VALUES(${id},1,'unit',1);
    INSERT INTO run_work(run,worked) VALUES(${id},${worked});`;
  api.sql(`BEGIN;${run(2, 1500)}
    INSERT OR REPLACE INTO advice(run,step,digest,state,text) VALUES(2,'unit','','Looked','${detail}');
    INSERT OR REPLACE INTO problems(repo,code,detail,run) VALUES('${repo}','advice-unit','${detail}',2);
    INSERT INTO dismissed_problems SELECT repo,code,since FROM open_problems WHERE code='advice-unit';
    ${run(3, 1600)}
    COMMIT;`);
  api.suggest("Prepare the change that you suggested for run #2.", {
    kind: "step",
    name: "unit",
    fields: { instructions: "TZ=UTC npm test || exit 10" },
  });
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
  await page.goto(api.origin + "/#/runs/local/3?project=org%2Fshop");
  const part = page.getByRole("region", { name: "Suggestion" });
  await part.getByText("Assistant already looked at this step").waitFor();
  await part.getByText("Run the tests in UTC").waitFor();
  await part.getByRole("button", { name: "Look at this run" }).waitFor();
  await page.screenshot({ path: "target/advice-earlier.png" });

  const prepare = part.getByRole("button", { name: "Prepare this change" });
  await prepare.click();
  const save = page.getByRole("button", { name: "Save workflow" });
  await save.waitFor();
  // The page of the run does not offer to prepare it once more.
  await page.goBack();
  await part.getByText("Run the tests in UTC").waitFor();
  assert.equal(await prepare.count(), 0);
  await page.getByRole("button", { name: "Show on Workflow" }).click();
  await save.click();
  await save.waitFor({ state: "hidden" });

  // The step changed, so nothing of it is left to do.
  await page.goto(api.origin + "/#/runs/local/3?project=org%2Fshop");
  await part.getByRole("button", { name: "Run #2" }).waitFor();
  assert.equal(await part.getByText("Run the tests in UTC").count(), 0);
  await part.getByRole("button", { name: "Run #2" }).click();
  await page.getByText("Run #2", { exact: true }).first().waitFor();
  await part.getByText("Run the tests in UTC").waitFor();
  assert.deepEqual(errors, []);
});
