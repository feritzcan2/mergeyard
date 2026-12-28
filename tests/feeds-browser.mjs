import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { setup } from "./feeds-fixture.mjs";

test("browser — a private package feed asks for its token", async (t) => {
  const it = await setup(t);
  const { api, cookie } = it;
  it.moves(undefined);
  const project = { name: "Repo", repo: "org/repo" };
  await api.post("/api/v1/projects/setup", project, cookie);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const [name, value] = cookie.split("=");
  const session = { name, value, httpOnly: true, sameSite: "Strict" };
  await context.addCookies([{ url: api.origin, ...session }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const shot = (name) =>
    process.env.SHOTS &&
    page.screenshot({ path: `${process.env.SHOTS}/feeds-${name}.png` });
  const menu = page
    .getByRole("navigation", { name: "Project" })
    .getByRole("button", { name: /^Runtime/ });
  const section = page.getByRole("region", { name: "Private packages" });
  const open = async () => {
    const first = await api.restart();
    await context.addCookies([{ url: first.origin, ...session }]);
    await page.goto(first.origin + "/#/runtime?project=org%2Frepo");
    await page.getByLabel("Name of the variable").waitFor();
  };

  // Without a private feed only the variables are there.
  await open();
  await page.waitForTimeout(500);
  assert.equal(await section.count(), 0);
  assert.equal(await menu.innerText(), "Runtime");

  it.moves(
    "https://pkgs.dev.azure.com/acme/_packaging/Acme/nuget/v3/index.json",
  );
  await open();
  await section.getByText("Needs a token").waitFor();
  assert.match(await menu.innerText(), /Needs token/);
  assert.equal(await page.locator(".feedsWait").count(), 1);
  assert.equal(
    await section.getByLabel("Create it at").inputValue(),
    "https://dev.azure.com/acme/_usersSettings/tokens",
  );
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await shot("missing");
  await section.getByRole("button", { name: "Copy link" }).click();
  await section.getByRole("button", { name: "Copied" }).waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    "https://dev.azure.com/acme/_usersSettings/tokens",
  );
  await section.getByLabel("Token for Acme").fill("wrong-token");
  await section.getByRole("button", { name: "Check and save" }).click();
  await section.getByText(/does not accept this token/).waitFor();
  await shot("wrong");
  await section.getByLabel("Token for Acme").fill("good-token-1");
  await section.getByRole("button", { name: "Check and save" }).click();
  await section.getByText("Token saved").waitFor();
  assert.equal(await menu.innerText(), "Runtime");
  assert.equal(await page.locator(".feedsWait").count(), 0);
  // It has its own place, so it is not listed as a variable too.
  assert.equal(
    await page.getByText("NuGetPackageSourceCredentials_Acme").count(),
    0,
  );
  assert.doesNotMatch(await page.content(), /good-token-1/);
  await section.scrollIntoViewIfNeeded();
  await shot("saved");

  await section.getByRole("button", { name: "Remove the token" }).click();
  await section.getByText("Needs a token").waitFor();
  await section.getByRole("button", { name: "Not needed" }).click();
  await section.getByText("Used without a token").waitFor();
  assert.equal(await menu.innerText(), "Runtime");
  await page.setViewportSize({ width: 390, height: 800 });
  await shot("narrow");
  assert.deepEqual(errors, []);
});
