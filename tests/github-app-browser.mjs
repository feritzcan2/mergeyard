// Optional browser exercise: create the GitHub App, install it and remove it.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";
import { appGithub } from "./github-app-fixture.mjs";

test("GitHub App — created in another tab, noticed on return, usable in the project wizard", async (t) => {
  const github = await appGithub(t, ({ path }) =>
    path.endsWith("/pulls") ? { data: [] } : undefined,
  );
  github.installed = [];
  const api = await server(t, { MERGEYARD_FIXTURE_URL: github.url });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const link = (name) => page.getByRole("link", { name, exact: true });
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await button("Connect").click();
  await button("GitHub").click();
  const organization = page.getByLabel("GitHub organization (optional)");
  // The page opens the form while nothing is connected, but keeps the focus.
  await organization.waitFor();
  assert(await organization.evaluate((e) => e !== document.activeElement));
  await page.screenshot({ path: "target/github-app-start.png" });
  await organization.fill("not an org");
  await page.keyboard.press("Enter");
  await page.getByText("letters, digits and single hyphens").waitFor();
  await organization.fill("org");
  await button("Create GitHub App").click();
  await link("Continue on GitHub").waitFor();
  await page.screenshot({ path: "target/github-app-continue.png" });

  // The launch page posts the manifest by itself, then GitHub returns.
  const [tab] = await Promise.all([
    context.waitForEvent("page"),
    link("Continue on GitHub").click(),
  ]);
  await tab.getByRole("link", { name: "Create GitHub App for org" }).click();
  await tab.getByRole("heading", { name: "The GitHub App is ready" }).waitFor();
  assert.equal(
    await tab
      .getByRole("link", { name: "Install on GitHub" })
      .getAttribute("href"),
    "https://github.com/apps/mergeyard-org/installations/new",
  );
  await tab.screenshot({ path: "target/github-app-return.png" });
  await tab.close();

  await link("Install on repositories").waitFor();
  await page.getByText(/^Not installed yet/).waitFor();
  await page.screenshot({ path: "target/github-app-created.png" });
  github.installed = ["org/repo", "org/tools"];
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByText(/^Installed for org · Checked/).waitFor();
  await link("Change repositories").waitFor();
  await page.screenshot({ path: "target/github-app-installed.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  const region = page.getByRole("region", { name: "Accounts", exact: true });
  assert(await region.evaluate((e) => e.scrollWidth <= e.clientWidth));
  await page.screenshot({ path: "target/github-app-390.png", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await link("Change repositories").focus();
  await page.keyboard.press("Escape");
  assert.equal(await region.locator("input").count(), 0);

  // The wizard lists what the app can see and no longer asks for GitHub.
  await page.goto(api.origin + "/#/setup");
  await page.getByRole("radio", { name: /org\/tools/ }).waitFor();
  assert.equal(await button("Manage · GitHub").count(), 0);
  await page.screenshot({ path: "target/github-app-wizard.png" });

  await page.goto(api.origin + "/#/github");
  await page.getByRole("button", { name: /^Manage · MergeYard/ }).click();
  await button("Remove GitHub App…").click();
  await page.getByText("MergeYard deletes the app’s key here.").waitFor();
  await page.screenshot({ path: "target/github-app-remove.png" });
  await button("Remove GitHub App").click();
  await organization.waitFor();
  await page.getByText("Not connected · Public repositories only").waitFor();
  assert.deepEqual(issues, []);
});
