// Optional browser exercise: create the GitHub App, install it and remove it.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";
import { appGithub } from "./github-app-fixture.mjs";

test("GitHub App — created in another tab, noticed on return, usable in the project wizard", async (t) => {
  const github = await appGithub(t, ({ path, limits, token }) =>
    path.endsWith("/pulls") &&
    (limits || (token === "default" && path.startsWith("/repos/home/")))
      ? { data: [] }
      : undefined,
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
  // No test loads a picture from GitHub. The letter takes its place.
  await page.route("https://avatars.githubusercontent.com/**", (r) =>
    r.abort(),
  );
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const link = (name) => page.getByRole("link", { name, exact: true });
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await button("Connect").click();
  await button("Skip for now").click();
  await button("GitHub").click();
  const organization = page.getByLabel("GitHub organization (optional)");
  // Nothing is open before a way is chosen, and the choice keeps the focus.
  const way = page.getByRole("radio", { name: "GitHub App" });
  await way.waitFor();
  assert.equal(await organization.count(), 0);
  await page.screenshot({ path: "target/github-app-ways.png" });
  await way.check();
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
  const cookies = await context.cookies();
  const cookie = cookies.map((c) => c.name + "=" + c.value).join("; ");
  const post = async (path, body) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    assert(res.ok, path);
    return res.json().catch(() => null);
  };
  const row = (repo) =>
    page.locator(".branches li").filter({
      has: page.locator(`a[href*="${encodeURIComponent(repo)}"]`),
    });
  await post("projects", { repo: "org/repo" });
  await row("org/repo").getByText("Can’t open this repository").waitFor();
  await page.getByText(/^Not installed yet/).waitFor();
  await page.screenshot({ path: "target/github-app-created.png" });
  github.installed = ["org/repo", "org/tools"];
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByText("Installed for org", { exact: true }).waitFor();
  await link("Change repositories").waitFor();
  await row("org/repo").getByText("Ready").waitFor();
  await page.screenshot({ path: "target/github-app-installed.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  const region = page.getByRole("region", {
    name: "GitHub accounts",
    exact: true,
  });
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

  // The default account is the app where it is installed, and else a user.
  await post("connections/check", {
    service: "github",
    values: { MERGEYARD_GITHUB_TOKEN: "default" },
  });
  const { id } = await post("github-accounts", { read: "own", name: "Other" });
  const repos = ["org/repo", "org/tools", "home/a", "home/b"];
  for (const repo of repos.slice(1)) await post("projects", { repo });
  await post("github-projects", { repos, account: id });
  await page.goto(api.origin + "/#/github");
  await button("Move both to MergeYard <org>").waitFor();
  await button("Move both to octo").waitFor();
  const choices = (repo) => row(repo).locator("option").allTextContents();
  assert.deepEqual(await choices("org/repo"), ["Move to…", "MergeYard <org>"]);
  assert.deepEqual(await choices("home/a"), ["Move to…", "octo"]);
  await page.screenshot({ path: "target/github-app-offers.png" });
  await button("Move both to MergeYard <org>").click();
  await row("org/tools").getByText("Ready").waitFor();
  await post("github-accounts/remove", { id });
  await post("connections", { key: "MERGEYARD_GITHUB_TOKEN", value: null });
  await page.getByRole("button", { name: /^Manage · MergeYard/ }).click();
  await button("Remove GitHub App…").click();
  await page.getByText("MergeYard deletes the app’s key here.").waitFor();
  await page.screenshot({ path: "target/github-app-remove.png" });
  await button("Remove GitHub App").click();
  await way.waitFor();
  await page.getByText("Not connected · Public repositories only").waitFor();
  assert.deepEqual(issues, []);
});
