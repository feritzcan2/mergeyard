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
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const shot = (name) =>
    page.screenshot({ path: `target/github-${name}.png`, fullPage: true });
  const [name, value] = cookie.split("=");
  await page.context().addCookies([{ name, value, url: api.origin }]);
  await page.goto(api.origin + "/#/github");
  const row = (repo) =>
    page.getByRole("listitem").filter({
      has: page.getByLabel("GitHub account for " + repo, { exact: true }),
    });

  // Nobody has to ask for the first check.
  await row("work/api").getByText("Ready").waitFor();
  await row("home/shop").getByText("Can read, but not write").waitFor();
  await row("home/blog").getByText("No access to this repository").waitFor();
  await page.getByRole("heading", { name: /^work-user/ }).waitFor();
  await shot("accounts-before");

  await button("Add account").click();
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
  await row("home/shop").getByText("Use home-user").waitFor();
  await shot("accounts-offer");
  await button("Use it for all 2").click();
  await row("home/shop").getByText("Ready").waitFor();
  await row("home/blog").getByText("Ready").waitFor();
  assert.equal(await page.getByText("Use home-user").count(), 0);
  await shot("accounts-ready");

  // A choice counts at once.
  const choice = page.getByLabel("GitHub account for work/api");
  await choice.selectOption({ label: "home-user" });
  await row("work/api").getByText("No access to this repository").waitFor();
  await row("work/api").getByRole("button", { name: "Use work-user" }).click();
  await row("work/api").getByText("Ready").waitFor();
  assert.equal(await choice.inputValue(), "");
  await button("Check again").click();
  await button("Check again").waitFor();

  await page.setViewportSize({ width: 390, height: 820 });
  for (const name of ["Accounts", "Projects"])
    assert(
      await page
        .getByRole("region", { name, exact: true })
        .evaluate((e) => e.scrollWidth <= e.clientWidth),
    );
  await shot("accounts-390");
  await page.setViewportSize({ width: 1280, height: 900 });

  // The same choice is a setting of the project.
  await page.goto(api.origin + "/#/projects/home%2Fshop/settings");
  const works = page.getByRole("region", { name: "GitHub", exact: true });
  await works.getByText("Ready").waitFor();
  await works.scrollIntoViewIfNeeded();
  await shot("accounts-project");

  await button("GitHub").click();
  await button("Manage · home-user").click();
  await button("Remove account…").click();
  await page.getByText(/Shop.* then use the default account/).waitFor();
  await button("Remove account").click();
  await button("Manage · home-user").waitFor({ state: "detached" });
  await row("home/shop").getByText("Can read, but not write").waitFor();
  assert.deepEqual(issues, []);
});
