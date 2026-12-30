// Optional browser exercise for what waits for a person: one page for all of
// it, what an answer leads to, an answer that fails, and the way back.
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
      instructions: "Look",
      yes: "ask",
      no: null,
    },
    {
      id: "ask",
      type: "approval",
      name: "Fix it?",
      instructions: "Go on?",
      yes: "code",
      no: null,
    },
    {
      id: "code",
      type: "write",
      name: "Write the fix",
      instructions: "Fix",
      yes: null,
      no: null,
    },
  ],
};
const sha = (id) => String(id).padStart(40, "a");
const long = Array.from({ length: 90 }, (_, n) => "- Finding " + n).join("\n");
/** One run of a step on a pull request, after its parent. */
const run = (id, number, step, state, result, { parent = null, answer } = {}) =>
  `INSERT INTO runs(id,repo,number,request,sha,state,title,result)
      VALUES(${id},'org/one',${number},'r${id}','${sha(id)}','${state}','Change ${number}','${result}');
    INSERT INTO bindings(run,workflow,parent,step,answer)
      VALUES(${id},1,${parent},'${step}',${answer ?? "NULL"});
    INSERT INTO automatic VALUES(${id},'main',1,1);`;

test("Decisions — one page lists them, an answer says where it leads, and Back leaves the run behind", async (t) => {
  // GitHub lists the pull requests, but shows none until it is told to.
  let online = false;
  const heads = { 41: 2, 42: 3, 43: 4, 44: 5 };
  const pull = (number) => ({
    number: Number(number),
    title: "Change " + number,
    state: "open",
    draft: false,
    changed_files: 1,
    user: { login: "ada" },
    labels: [],
    head: { sha: sha(heads[number]), ref: "f", repo: { full_name: "org/one" } },
    base: { sha: "main", ref: "main", repo: { full_name: "org/one" } },
  });
  const api = await assistantServer(t, (req, res) => {
    const number = /\/pulls\/(\d+)$/.exec(req.url)?.[1];
    if (number && !online) return res.writeHead(500).end("{}");
    const list = req.url.startsWith("/repos/org/one/pulls?");
    res.end(
      JSON.stringify(
        number ? pull(number) : list ? Object.keys(heads).map(pull) : [],
      ),
    );
  });
  for (const repo of ["org/one", "org/two"])
    await api.call("projects", { repo });
  api.sql(`BEGIN;
    INSERT INTO workflows VALUES('org/one',1,'${JSON.stringify(graph)}');
    INSERT OR REPLACE INTO policies(repo,enabled,version) VALUES('org/one',1,1);
    ${run(1, 41, "review", "Done", long, { answer: 1 })}
    ${run(2, 41, "ask", "Awaiting approval", "Go on?", { parent: 1 })}
    ${run(3, 42, "review", "Done", "Found a bug", { answer: 0 })}
    ${run(4, 43, "review", "Blocked", "No space left")}
    ${run(5, 44, "review", "Trial ready", "Nothing found")}
    INSERT INTO first_trials(run,repo,digest,answer) VALUES(5,'org/one','d',0);
    INSERT INTO problems(repo,code,detail,run) VALUES('org/one','run-4','No space left',4);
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
  const button = (name) => page.getByRole("button", { name, exact: true });
  const hash = () => new URL(page.url()).hash;

  // The card of a question names the agent whose result comes with it.
  await page.goto(api.origin + "/#/projects/org%2Fone/workflow");
  await page
    .locator(".line-card", { hasText: "Fix it?" })
    .getByText("Includes: Review")
    .waitFor();
  await page.screenshot({ path: "target/question-card.png" });

  // What waits for an answer and what stopped are on one page, with one count.
  await page.goto(api.origin + "/#/runs");
  await page
    .locator("aside")
    .getByRole("button", { name: /^Needs attention\s*3$/ })
    .click();
  const waiting = page.getByRole("region", { name: "Waiting for your answer" });
  await waiting.waitFor();
  assert.equal(await waiting.locator(".runRow").count(), 2);
  await page.getByText("Stopped or needs a setting").waitFor();
  assert.equal(await page.locator(".problems article").count(), 1);
  assert.equal(await page.getByText("Nothing needs you").count(), 0);
  await page.screenshot({ path: "target/attention.png" });

  // A row is a link: with a modifier key it opens in a new tab.
  const row = waiting.getByRole("link", { name: /Change 41/ });
  assert.equal(await row.getAttribute("href"), "#/runs/local/2");
  const [tab] = await Promise.all([
    context.waitForEvent("page"),
    row.click({ modifiers: ["ControlOrMeta"] }),
  ]);
  await tab.getByRole("heading", { name: "Fix it?" }).waitFor();
  await tab.close();
  assert.equal(hash(), "#/problems");

  // The approval says what follows each answer.
  await row.click();
  const approval = page.getByRole("region", { name: "Approval" });
  const follows = approval.locator(".runNext > div");
  await follows.getByText("Write the fix").waitFor();
  assert.deepEqual(await follows.allInnerTexts(), [
    "Approve\n→ Write the fix",
    "Decline\n→ The workflow ends",
  ]);
  await page.screenshot({ path: "target/decision.png" });

  // An answer that fails says so beside its button, also far down the page.
  const inView = (el) =>
    el.evaluate((e) => {
      const box = e.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight;
    });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByText("Finding 89").scrollIntoViewIfNeeded();
    await button("Approve").click();
    const alert = approval.getByRole("alert");
    await alert.waitFor();
    assert.ok(await inView(alert));
    assert.ok(await inView(button("Approve")));
    assert.equal(await page.locator('.runPage > [role="alert"]').count(), 0);
    await page.screenshot({ path: `target/decision-failed-${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Along the chain and back again: the run is not behind the page any more.
  await page
    .getByRole("group", { name: "Workflow chain" })
    .getByRole("button", { name: /^Review/ })
    .click();
  await page.getByRole("heading", { name: "Review", exact: true }).waitFor();
  await page.reload();
  await button("Back to Needs attention").click();
  await waiting.waitFor();
  assert.equal(hash(), "#/problems");
  await page.goBack();
  await page.getByLabel("Search runs").waitFor();
  assert.equal(hash(), "#/runs");
  await page.goForward();
  await row.click();
  await approval.waitFor();
  await button("Back to Needs attention").click();
  await page.locator(".runRow:focus").getByText("Change 41").waitFor();

  // A first result has its answer. Accepting it leads to one place.
  await waiting.getByRole("link", { name: /Change 44/ }).click();
  const review = page.getByRole("region", { name: "Review first result" });
  await review.getByText("Accepting ends the workflow").waitFor();
  assert.deepEqual(await review.locator(".runNext > div").allInnerTexts(), [
    "Next step\n→ The workflow ends",
  ]);
  await button("Accept result").click();
  await review.getByRole("alert").waitFor();
  await page.screenshot({ path: "target/decision-first.png" });

  // The answer No is a result. Only work that stopped is marked as a failure.
  await page.goto(api.origin + "/#/runs");
  const mark = (title) =>
    page
      .locator(".runRow", { hasText: title })
      .locator(".runMark")
      .getAttribute("class");
  await page.locator(".runRow", { hasText: "Change 42" }).waitFor();
  assert.equal(await mark("Change 42"), "runMark no");
  assert.equal(await mark("Change 43"), "runMark bad");
  await page.screenshot({ path: "target/run-marks.png" });

  // A page that was opened by its address is replaced when it is left.
  await page.goto("about:blank");
  await page.goto(api.origin + "/#/runs/local/2");
  await approval.waitFor();
  online = true;
  await button("Decline").click();
  await page.getByText("Answer: Declined").waitFor();
  await button("Back to Runs").click();
  await page.getByLabel("Search runs").waitFor();
  await page.goBack();
  assert.equal(page.url(), "about:blank");
  assert.deepEqual(errors, []);
});

test("Live work — the activity stands above the result until the agent is done", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo: "org/one" });
  api.sql(`BEGIN;
    INSERT INTO workflows VALUES('org/one',1,'${JSON.stringify(graph)}');
    ${run(1, 41, "review", "Preparing", "Agent · command 1")}
    INSERT INTO agent_activity(run,kind,title,body,ok,finished) VALUES
      (1,'command','git show --stat HEAD','3 files changed',1,unixepoch()),
      (1,'command','npm test',NULL,NULL,NULL);
    COMMIT;`);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = api.cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  page.setDefaultTimeout(7500);
  await page.goto(api.origin + "/#/runs/local/1");
  const activity = page.getByRole("region", { name: "Activity" });
  await activity.getByText("npm test").waitFor();
  const parts = () =>
    page
      .locator(".runMain > section")
      .evaluateAll((all) => all.map((s) => s.getAttribute("aria-label")));
  const order = async () =>
    (await parts()).filter((s) => ["Activity", "Result"].includes(s));
  assert.deepEqual(await order(), ["Activity", "Result"]);
  await activity.getByText("git show --stat HEAD").click();
  await activity.getByText("3 files changed").waitFor();
  await page.screenshot({ path: "target/live-run.png" });
  api.sql(`BEGIN;
    UPDATE agent_activity SET finished=unixepoch(),ok=1 WHERE finished IS NULL;
    UPDATE runs SET state='Done',result='All fine' WHERE id=1;
    INSERT INTO events(run) VALUES(1);
    COMMIT;`);
  await page.getByText("All fine").waitFor();
  assert.deepEqual(await order(), ["Result", "Activity"]);
  // What someone opened there stays open.
  await activity.getByText("3 files changed").waitFor();
});
