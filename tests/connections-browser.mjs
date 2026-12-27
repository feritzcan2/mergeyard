// Optional browser exercise for the server connection forms.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";
import { services } from "./connections-fixture.mjs";

test("Connections — one row per service, forms open in place and removals explain their effect", async (t) => {
  const mock = await services(t);
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: mock.url,
    MERGEYARD_NEW_RELIC_KEY: "test",
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(5000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  page.on("dialog", (dialog) => {
    issues.push("Unexpected dialog: " + dialog.message());
    void dialog.dismiss();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await button("Connect").click();
  await button("Connections").click();
  const region = page.getByRole("region", { name: "Server connections" });
  const github = page.getByRole("region", { name: "Connection", exact: true });
  const row = (name) =>
    page.getByRole("listitem").filter({
      has: page.getByRole("heading", { name, exact: true }),
    });
  const stored = async () =>
    page.evaluate(async () =>
      (await (await fetch("/api/v1/snapshot")).json()).connections
        .filter((c) => c.configured)
        .map((c) => c.key)
        .sort(),
    );
  await region.waitFor();
  assert.equal(await region.getByRole("listitem").count(), 1);
  assert.equal(await region.locator("input").count(), 0);
  await row("New Relic").getByText("Managed by server environment").waitFor();
  assert.equal(await row("New Relic").getByRole("button").count(), 1);
  await button("Check · New Relic").click();
  await row("New Relic").getByText("2 accounts").waitFor();
  await page.screenshot({ path: "target/connections.png" });

  // A rejected key is explained in the form and not saved.
  const save = (name) =>
    row(name).getByRole("button", { name: "Save and check" }).click();
  // GitHub has a page of its own, which starts with the open form.
  await button("GitHub").click();
  mock.revoked = true;
  await page.getByLabel("Read-only token").fill("bad");
  await save("GitHub");
  await row("GitHub").getByRole("alert").waitFor();
  assert.deepEqual(await stored(), ["MERGEYARD_NEW_RELIC_KEY"]);
  mock.revoked = false;
  await page.screenshot({ path: "target/connections-form.png" });
  await page.getByLabel("Read-only token").fill("read");
  await page.getByLabel("Publication token (optional)").fill("write");
  mock.down = true;
  await save("GitHub");
  await page.getByText("Could not reach GitHub").waitFor();
  assert(!(await stored()).includes("MERGEYARD_GITHUB_TOKEN"));
  await button("Save without checking").click();
  await page.getByText("Saved, not checked", { exact: true }).waitFor();
  mock.down = false;
  await button("Check · GitHub").click();
  await page.getByText(/^Connected as octo · Checked/).waitFor();
  await page.getByText(/^Publishing · Connected as octo/).waitFor();
  mock.revoked = true;
  await button("Check · GitHub").click();
  await page.getByText(/GitHub rejected the read-only token/).waitFor();
  mock.revoked = false;
  await button("Check · GitHub").click();
  await page.getByText(/^Connected as octo · Checked/).waitFor();
  await page.screenshot({ path: "target/github.png" });
  await button("Manage · GitHub").click();
  await button("Remove publication token…").click();
  await page.getByText("can no longer publish to GitHub").waitFor();
  await button("Keep").click();
  assert((await stored()).includes("MERGEYARD_GITHUB_WRITE_TOKEN"));
  await page.setViewportSize({ width: 390, height: 820 });
  assert(await github.evaluate((e) => e.scrollWidth <= e.clientWidth));
  await page.screenshot({
    path: "target/github-390.png",
    fullPage: true,
  });
  await button("Remove publication token…").click();
  await button("Remove publication token").click();
  await page.getByText(/^Publishing ·/).waitFor({ state: "detached" });
  const left = await stored();
  assert(left.includes("MERGEYARD_GITHUB_TOKEN"));
  assert(!left.includes("MERGEYARD_GITHUB_WRITE_TOKEN"));

  await button("Manage · GitHub").click();
  await page.keyboard.press("Escape");
  assert.equal(await github.locator("input").count(), 0);
  assert.deepEqual(issues, []);
});
