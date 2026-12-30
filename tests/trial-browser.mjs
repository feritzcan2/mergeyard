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
  assert.equal(await button("Test this step").count(), 0);
  await card(/^Step 2: Fix/).click();
  await button("Test this step").click();
  const step = page.getByRole("dialog", { name: "Test Fix" });
  await step.getByText("Test Fix").waitFor();
  await step.getByRole("button", { name: /#7 Billing change/ }).click();
  assert.equal(await step.getByLabel("Pull request number").inputValue(), "7");
  await page.screenshot({ path: "target/step-trial.png" });
  const sent = page.waitForRequest((r) => r.url().endsWith("/step-trials"));
  await button("Start test", step).click();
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
  await whole.getByText("Real run").waitFor();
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

test("Run workflow selects the merge trigger and its PRs", async (t) => {
  const repo = "org/billing";
  const pr = {
    number: 8,
    title: "Merged billing change",
    state: "closed",
    draft: false,
    merged: true,
    merged_at: new Date().toISOString(),
    merge_commit_sha: commit("merged"),
    head: { sha: commit("head"), repo: { full_name: repo } },
    base: { sha: commit("base"), ref: "main" },
  };
  const api = await assistantServer(t, (req, res) =>
    res.end(
      JSON.stringify(
        req.url.includes("/pulls?")
          ? req.url.includes("state=closed")
            ? [pr]
            : []
          : pr,
      ),
    ),
  );
  await api.call("projects", { repo });
  await api.call("workflows", {
    repo,
    version: 0,
    flow: {
      entry: "opened",
      merged: [{ branch: "main", entry: "merged" }],
      steps: ["opened", "merged"].map((id) => ({
        id,
        name: id,
        type: "approval",
        instructions: "Continue?",
      })),
    },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const [name, value] = api.cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Run workflow" });
  await dialog.getByLabel("Pull request number").fill("7");
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("Trigger", { exact: true }).selectOption("main");
  assert.equal(await dialog.getByLabel("Pull request number").inputValue(), "");
  assert.equal(await dialog.getByRole("checkbox").isChecked(), false);
  await dialog.getByRole("heading", { name: "Merged pull requests" }).waitFor();
  await dialog
    .getByRole("button", { name: /#8 Merged billing change/ })
    .click();
  await dialog.getByRole("checkbox").check();
  const sent = page.waitForRequest((r) => r.url().endsWith("/workflow-trials"));
  await dialog.getByRole("button", { name: "Start run" }).click();
  assert.equal((await sent).postDataJSON().branch, "main");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    api.sql("SELECT step FROM bindings WHERE parent IS NULL"),
    "merged",
  );
  assert.equal(api.sql("SELECT sha FROM runs LIMIT 1"), commit("merged"));
});

test("PR picker pages results and filters authors across the whole list", async (t) => {
  const repo = "org/billing";
  let pulls = Array.from({ length: 23 }, (_, i) => ({
    number: i + 1,
    title: "Change " + (i + 1),
    draft: false,
    user: { login: i < 12 ? "alice" : "bob" },
    head: { sha: commit("head"), repo: { full_name: repo } },
    base: { sha: commit("base"), ref: "main" },
  }));
  const api = await assistantServer(t, (req, res) => {
    const closed = req.url.includes("state=closed");
    res.end(
      JSON.stringify(
        pulls.map((p) => ({
          ...p,
          state: closed ? "closed" : "open",
          merged_at: closed ? "2020-01-01T00:00:00Z" : null,
        })),
      ),
    );
  });
  await api.call("projects", { repo });
  await api.call("workflows", {
    repo,
    version: 0,
    flow: {
      entry: "gate",
      merged: [{ branch: "main", entry: "gate" }],
      steps: [
        {
          id: "gate",
          name: "Gate",
          type: "approval",
          instructions: "Continue?",
        },
      ],
    },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7500);
  const [name, value] = api.cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  await page.getByRole("button", { name: "Run workflow", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Run workflow" });
  const next = dialog.getByRole("button", { name: "Next", exact: true });
  const previous = dialog.getByRole("button", {
    name: "Previous",
    exact: true,
  });
  for (const branch of ["", "main"]) {
    await dialog.getByLabel("Trigger", { exact: true }).selectOption(branch);
    await dialog.getByText("Page 1 of 3 · 23 PRs", { exact: true }).waitFor();
    assert.equal(await dialog.locator(".wtPulls button").count(), 10);
    assert.equal(await previous.isDisabled(), true);
    await next.click();
    await next.click();
    assert.equal(await dialog.locator(".wtPulls button").count(), 3);
    assert.equal(await next.isDisabled(), true);
    await previous.click();
    await dialog.getByRole("button", { name: /#13 Change 13/ }).click();
    await dialog.getByLabel("Developer", { exact: true }).selectOption("bob");
    await dialog.getByText("Page 1 of 2 · 11 PRs", { exact: true }).waitFor();
    assert.equal(await dialog.locator(".wtPulls button").count(), 10);
    assert.equal(
      await dialog.locator('.wtPulls button[aria-pressed="true"]').count(),
      1,
    );
    await next.click();
    assert.equal(await dialog.locator(".wtPulls button").count(), 1);
    await dialog.getByLabel("Developer", { exact: true }).selectOption("");
    await dialog.getByText("Page 1 of 3 · 23 PRs", { exact: true }).waitFor();
    assert.equal(
      await dialog.getByLabel("Pull request number").inputValue(),
      "13",
    );
  }
  await dialog.getByLabel("Developer", { exact: true }).selectOption("bob");
  await next.click();
  pulls = pulls.filter((p) => p.number === 13);
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await dialog.getByText("Page 1 of 1 · 1 PRs", { exact: true }).waitFor();
  pulls = [];
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await dialog
    .getByText("No merged pull requests in org/billing into main by @bob.")
    .waitFor();
  assert.equal(
    await dialog
      .getByRole("navigation", { name: "Pull request pages" })
      .count(),
    0,
  );
  assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
});
