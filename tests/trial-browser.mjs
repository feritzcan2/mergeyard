import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";
import { addAgent, commit } from "./fixture.mjs";

test("Workflow page · try one step or run the whole workflow on an open PR", async (t) => {
  const repo = "org/billing";
  const pr = {
    number: 7,
    title: "Billing change",
    state: "open",
    draft: false,
    changed_files: 1,
    head: { sha: commit("abc"), repo: { full_name: repo } },
    base: { sha: "def", ref: "main" },
  };
  const api = await assistantServer(
    t,
    (req, res) =>
      res.end(
        JSON.stringify(
          req.url.includes("/files?")
            ? [{ filename: "bill.cs", patch: "+fixed" }]
            : req.url.includes("/pulls?")
              ? [pr]
              : pr,
        ),
      ),
    () => "Corrected the price.",
  );
  await api.call("projects", { repo });
  await api.call("policy", { repo, watch: false });
  const actor = await addAgent(api, api.cookie);
  await api.call("workflows", {
    repo,
    version: 0,
    flow: {
      entry: "check",
      steps: [
        {
          id: "check",
          name: "Check",
          type: "command",
          instructions: "make check",
          yes: "fix",
        },
        {
          id: "fix",
          name: "Fix",
          type: "write",
          actor,
          instructions: "Correct it",
          no: "gate",
        },
        {
          id: "gate",
          name: "Decision",
          type: "approval",
          instructions: "Go on?",
        },
      ],
    },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1240, height: 875 },
  });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const [name, value] = api.cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  const url =
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow";
  const button = (name, within = page) =>
    within.getByRole("button", { name, exact: true });
  const card = (name) => page.getByRole("button", { name });

  // One step, chosen on the map.
  await page.goto(url);
  await card(/^Step 3: Decision/).click();
  await page.getByRole("group", { name: "Step 3 details" }).waitFor();
  assert.equal(await button("Try this step").count(), 0);
  await card(/^Step 2: Fix/).click();
  await button("Try this step").click();
  const step = page.getByRole("dialog", { name: "Run trial" });
  await step.getByText("Try Fix").waitFor();
  await step.getByRole("button", { name: /#7 Billing change/ }).click();
  assert.equal(await step.getByLabel("Pull request number").inputValue(), "7");
  await page.screenshot({ path: "target/step-trial.png" });
  const sent = page.waitForRequest((r) => r.url().endsWith("/step-trials"));
  await button("Start trial", step).click();
  const { key, ...body } = (await sent).postDataJSON();
  assert.ok(key);
  assert.deepEqual(body, {
    repo,
    number: 7,
    step: "fix",
    version: 1,
    approve: true,
  });
  await step.waitFor({ state: "hidden" });
  await page.getByText("This was a dry run without write access").waitFor();

  // The whole path needs automation, because it writes to GitHub.
  await page.goto(url);
  const whole = page.getByRole("dialog", { name: "Run workflow" });
  await button("Run workflow").click();
  await whole.getByText(/Automation is off/).waitFor();
  await button("Close", whole).click();
  await api.call("policy", { repo, watch: true });
  await page.reload();
  await button("Run workflow").click();
  await whole.getByText(/This is a real run/).waitFor();
  await whole.getByRole("button", { name: /#7 Billing change/ }).click();
  await whole.getByRole("checkbox").check();
  await page.screenshot({ path: "target/workflow-run.png" });
  await button("Start run", whole).click();
  await whole.waitFor({ state: "hidden" });
  let runs;
  for (let i = 0; i < 100; i++) {
    runs = (await api.snapshot()).runs;
    if (runs[0].state === "Trial ready") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(
    [runs[0].step, runs[0].state, runs[0].automatic],
    ["check", "Trial ready", 1],
  );
  // The map shows it like every other run.
  await page.goto(url);
  await page
    .locator(".line-card", { has: card(/^Step 1: Check/) })
    .getByText("1 needs review")
    .waitFor();
  await page.screenshot({ path: "target/workflow-map-run.png" });
  assert.deepEqual(errors, []);
});
