// Optional browser exercise for Integrations · Jira.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { workspace, repo } from "./slack-fixture.mjs";
import { issue, jira, saved } from "./jira-fixture.mjs";

test("Jira — connect the site, then follow an issue on the map and in Runs", async (t) => {
  const f = await workspace(t, { MERGEYARD_FIXTURE_SCAN_SECONDS: "1" });
  const site = jira();
  f.mock.files = { "export.js": "old" };
  f.mock.other = site.answer;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(6000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const [name, value] = f.cookie.split("=");
  await page.context().addCookies([{ name, value, url: f.api.origin }]);
  await page.goto(f.api.origin);
  await button("Jira").click();
  assert.match(page.url(), /#\/jira/);
  await page.screenshot({ path: "target/jira-setup.png", fullPage: true });
  await page.getByLabel("Site").fill(saved.MERGEYARD_JIRA_SITE);
  await page.getByLabel("Email address").fill(saved.MERGEYARD_JIRA_EMAIL);
  await page.getByLabel("API token").fill("wrong");
  assert.equal(await page.getByLabel("Site").getAttribute("type"), "text");
  assert.equal(
    await page.getByLabel("API token").getAttribute("type"),
    "password",
  );
  await button("Save and check").click();
  await page.getByText(/does not accept this email address/).waitFor();
  await page.getByLabel("API token").fill(saved.MERGEYARD_JIRA_TOKEN);
  await button("Save and check").click();
  await page
    .getByText(/Connected to acme.atlassian.net as MergeYard bot/)
    .waitFor();
  await page.getByText("No workflow starts from Jira yet.").waitFor();
  const trigger = {
    on: "jira",
    id: "jira",
    entry: "ask",
    project: "APP",
    label: "ready-for-dev",
    component: "backend",
  };
  const steps = [
    { id: "ask", name: "Ask", type: "approval", instructions: "Go?" },
  ];
  await f.call("workflows", {
    repo,
    version: 0,
    flow: {
      entry: "ask",
      triggers: [trigger],
      merged: [{ branch: "release", entry: "ask" }],
      steps,
    },
  });
  await page.getByText("APP · backend · label ready-for-dev").waitFor();
  await f.until(() => f.api.sql("SELECT baseline FROM trigger_watch") === "[]");
  site.issues = [issue(12)];
  await f.until((s) => s.runs[0]?.state === "Awaiting approval");
  await page.screenshot({ path: "target/jira.png", fullPage: true });
  await button("Open workflow · " + repo).click();
  await page.getByRole("heading", { name: "Jira issue" }).waitFor();
  await page.getByText("APP · backend · label ready-for-dev").waitFor();
  // Pull requests stay directly above the branches.
  assert.deepEqual(await page.locator(".line-event h3").allTextContents(), [
    "Jira issue",
    "PR opened",
    "Merged to release",
  ]);
  const link = page.getByRole("link", { name: "APP-12" }).first();
  await link.waitFor();
  assert.equal(
    await link.getAttribute("href"),
    "https://acme.atlassian.net/browse/APP-12",
  );
  await page.screenshot({ path: "target/jira-map.png", fullPage: true });
  await page.goto(f.api.origin + "/#/runs");
  const row = page.locator(".runRow").filter({ hasText: "Improve exports" });
  await row.getByRole("link", { name: "APP-12" }).waitFor();
  await page.screenshot({ path: "target/jira-runs.png", fullPage: true });
  await row.getByRole("link", { name: "Improve exports" }).click();
  await page.getByRole("link", { name: "APP-12" }).first().waitFor();
  site.projects = {};
  await page.goto(f.api.origin + "/#/problems");
  await page.getByText("Jira issues cannot start work").waitFor();
  await button("Open Jira settings").click();
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  assert.deepEqual(issues, []);
});
