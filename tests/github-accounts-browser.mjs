// Optional browser exercise for several GitHub accounts.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { start } from "./github-accounts-fixture.mjs";

test("GitHub accounts — a project without access gets an account that has it", async (t) => {
  const { api, cookie, state, post } = await start(t);
  await post("connections/check", {
    service: "github",
    values: {
      MERGEYARD_GITHUB_TOKEN: "read-work",
      MERGEYARD_GITHUB_WRITE_TOKEN: "write-work",
    },
  });
  await post("projects/setup", { name: "Orders", repo: "work/api" }, 204);
  await post("projects/setup", { name: "Shop", repo: "home/shop" }, 204);
  await post("projects", { repo: "home/blog" }, 204);
  state.open = ["home/shop"];
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(5000);
  // No test loads a picture from GitHub. The letter takes its place.
  await page.route("https://avatars.githubusercontent.com/**", (r) =>
    r.abort(),
  );
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const shot = (name) =>
    page.screenshot({ path: `target/github-${name}.png`, fullPage: true });
  const [name, value] = cookie.split("=");
  await page.context().addCookies([{ name, value, url: api.origin }]);
  await page.goto(api.origin + "/#/github");
  const row = (repo) =>
    page.locator(".branches li").filter({
      has: page.locator(`a[href*="${encodeURIComponent(repo)}"]`),
    });
  // A project hangs from the account that it works as.
  const under = (account, repo) =>
    page
      .getByRole("listitem")
      .filter({ has: button("Manage · " + account) })
      .locator(".branches li")
      .filter({ has: page.locator(`a[href*="${encodeURIComponent(repo)}"]`) });

  // Nobody has to ask for the first check.
  await row("work/api").getByText("Ready").waitFor();
  await row("home/shop").getByText("Can’t write to this repository").waitFor();
  await row("home/blog").getByText("Can’t open this repository").waitFor();
  await page.getByRole("heading", { name: /^work-user/ }).waitFor();
  await shot("accounts-before");

  await button("Add account").click();
  await page.getByRole("radio", { name: "GitHub App" }).check();
  await page.getByLabel("GitHub organization (optional)").waitFor();
  assert.equal(await page.getByLabel("Read-only token").count(), 0);
  await shot("accounts-add-app");
  await page.getByRole("radio", { name: "Access tokens" }).check();
  await page.getByLabel("Read-only token").fill("bad");
  await shot("accounts-add");
  const submit = page
    .getByRole("form", { name: "New account" })
    .getByRole("button", { name: "Add account" });
  await submit.click();
  await page
    .getByText(/rejected the read-only token.*Nothing was saved/)
    .waitFor();
  await page.getByLabel("Read-only token").fill("read-home");
  await page.getByLabel("Publication token (optional)").fill("write-home");
  await submit.click();
  await button("Manage · home-user").waitFor();
  await button("Move both to home-user").waitFor();
  await shot("accounts-offer");
  await button("Move both to home-user").click();
  for (const repo of ["home/shop", "home/blog"])
    await under("home-user", repo).getByText("Ready").waitFor();
  assert.equal(await button("Move both to home-user").count(), 0);
  await shot("accounts-ready");

  // A choice counts at once.
  await page
    .getByLabel("Move work/api to another account")
    .selectOption({ label: "home-user" });
  await under("home-user", "work/api")
    .getByText("Can’t open this repository")
    .waitFor();
  await shot("accounts-moved");
  await button("Move to work-user").click();
  await under("work-user", "work/api").getByText("Ready").waitFor();

  // An error goes away with its cause, also when both tokens had the same one.
  const account = page.getByRole("listitem").filter({
    has: button("Manage · home-user"),
  });
  state.down = true;
  await button("Check again").click();
  await account
    .getByText(/Could not reach GitHub/)
    .nth(1)
    .waitFor();
  await button("Check again").waitFor();
  state.down = false;
  await button("Check again").click();
  await account.getByText("Reads and writes").waitFor();
  assert.equal(await account.getByText(/Could not reach GitHub/).count(), 0);
  await button("Check again").waitFor();

  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page
      .getByRole("region", { name: "GitHub accounts" })
      .evaluate((e) => e.scrollWidth <= e.clientWidth),
  );
  await shot("accounts-390");
  await page.setViewportSize({ width: 1280, height: 900 });

  // The same choice is a setting of the project.
  await page.goto(api.origin + "/#/projects/home%2Fshop/settings");
  await page.getByRole("tab", { name: "General" }).click();
  const works = page.getByRole("region", { name: "GitHub", exact: true });
  await works.getByText("Ready").waitFor();
  assert.equal(
    await page
      .getByRole("tab", { name: "General" })
      .getByLabel("Needs attention")
      .count(),
    0,
  );
  await works.scrollIntoViewIfNeeded();
  await shot("accounts-project");

  // Another choice during a check is checked as well.
  const project = works.getByLabel("GitHub account for home/shop");
  const second = await post("github-accounts", {
    read: "read-home",
    write: "write-home",
    name: "Second",
  });
  let release, held;
  const reached = new Promise((resolve) => (held = resolve));
  const gate = new Promise((resolve) => (release = resolve));
  state.hold = (path, token) => {
    if (path !== "/repos/home/shop/pulls" || token !== "read-work") return;
    held();
    return gate;
  };
  await project.selectOption("");
  await reached;
  await works.getByText("Checking…").waitFor();
  await project.selectOption({ label: "Second" });
  await works.getByText("Ready").waitFor();
  release();
  state.hold = () => undefined;
  await project.selectOption({ label: "home-user" });
  await works.getByText("Ready").waitFor();
  await post("github-accounts/remove", { id: second.id }, 204);

  await button("GitHub").click();
  await button("Manage · home-user").click();
  await button("Remove account…").click();
  await page.getByText(/Shop.* then use the default account/).waitFor();
  await button("Remove account").click();
  await button("Manage · home-user").waitFor({ state: "detached" });
  await row("home/shop").getByText("Can’t write to this repository").waitFor();
  assert.deepEqual(issues, []);
});
