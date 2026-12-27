// Optional browser exercise for several GitHub accounts.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";
import { services } from "./connections-fixture.mjs";

test("GitHub accounts — added, given projects and removed in place", async (t) => {
  const mock = await services(t);
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: mock.url,
    MERGEYARD_GITHUB_TOKEN: "first",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  for (const repo of ["octo/shop", "octo/blog"])
    await api.post("/api/v1/projects", { repo }, cookie);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(5000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const [name, value] = cookie.split("=");
  await page.context().addCookies([{ name, value, url: api.origin }]);
  await page.goto(api.origin);
  await button("GitHub").click();
  await button("Add account").click();
  await page.getByLabel("Read-only token").fill("bad");
  await button("Save and check").click();
  await page
    .getByText(/rejected the read-only token.*Nothing was saved/)
    .waitFor();
  await page.getByLabel("Read-only token").fill("read");
  await page.getByLabel("Publication token (optional)").fill("write");
  await page.getByLabel("Name (optional)").fill("Personal");
  await page.getByRole("checkbox").first().check();
  await page.screenshot({
    path: "target/github-accounts-form.png",
    fullPage: true,
  });
  await button("Save and check").click();
  await page.getByText(/^Used by /).waitFor();
  await page.screenshot({ path: "target/github-accounts.png" });
  await button("Manage · Personal").click();
  assert(await page.getByRole("checkbox").first().isChecked());
  await button("Remove publication token").click();
  await page.getByText(/^Publishing ·/).waitFor({ state: "detached" });
  await page.setViewportSize({ width: 390, height: 820 });
  await button("Manage · Personal").click();
  const region = page.getByRole("region", { name: "Connection", exact: true });
  assert(await region.evaluate((e) => e.scrollWidth <= e.clientWidth));
  await page.screenshot({
    path: "target/github-accounts-390.png",
    fullPage: true,
  });
  await button("Remove account…").click();
  await page.getByText(/uses? the GitHub connection above/).waitFor();
  await button("Remove account").click();
  await button("Manage · Personal").waitFor({ state: "detached" });
  assert.deepEqual(issues, []);
});
