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
  const row = (name) =>
    region.getByRole("listitem").filter({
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
  const mac = process.platform === "darwin";
  assert.equal(await region.getByRole("listitem").count(), 3);
  assert.equal(await region.locator("input").count(), 0);
  await row("New Relic").getByText("Managed by server environment").waitFor();
  assert.equal(await row("New Relic").getByRole("button").count(), 1);
  await button("Check · New Relic").click();
  await row("New Relic").getByText("2 accounts").waitFor();
  await page.screenshot({ path: "target/connections.png" });

  if (mac) {
    // Only the answers are simulated. The sign-in itself has its own test.
    await button("Accounts").click();
    const coding = page.getByRole("region", { name: "Coding access" });
    await coding.getByText("Not connected", { exact: true }).waitFor();
    let hold;
    await page.route("**/api/v1/coding-token", async (route) => {
      await new Promise((resolve) => (hold = resolve));
      await route
        .fulfill({ status: 502, json: { error: "Sign-in timed out." } })
        .catch(() => {});
    });
    await button("Sign in · Claude Code for coding").click();
    await coding.getByText("Waiting for you to sign in").waitFor();
    await button("Cancel sign-in · Claude Code for coding").click();
    await coding.getByText("Not connected", { exact: true }).waitFor();
    hold();
    await button("Sign in · Claude Code for coding").click();
    await coding.getByText("Waiting for you to sign in").waitFor();
    hold();
    await coding.getByText("Sign-in timed out.").waitFor();
    await page.unroute("**/api/v1/coding-token");
    await page.evaluate(() =>
      fetch("/api/v1/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "MERGEYARD_CLAUDE_TOKEN",
          value: "test-token",
        }),
      }),
    );
    await coding.getByText("Connected", { exact: true }).waitFor();
    await page.screenshot({ path: "target/connections-coding.png" });
    await button("Disconnect · Claude Code for coding").click();
    await button("Confirm disconnect · Claude Code for coding").click();
    await coding.getByText("Not connected", { exact: true }).waitFor();
    assert(!(await stored()).includes("MERGEYARD_CLAUDE_TOKEN"));
    await button("Connections").click();
    await region.waitFor();
  }

  // A rejected key is explained in the form and not saved.
  const save = (name) =>
    row(name).getByRole("button", { name: "Save and check" }).click();
  await button("Connect · Anthropic API").click();
  await page.getByLabel("API key", { exact: true }).fill("bad-key");
  await save("Anthropic API");
  await page.getByText("Anthropic rejected the API key").waitFor();
  assert.deepEqual(await stored(), ["MERGEYARD_NEW_RELIC_KEY"]);

  // The first key brings the model list, and the form waits for a choice.
  await page.getByLabel("API key", { exact: true }).fill("test-key");
  await save("Anthropic API");
  await page.getByText("Key saved. Choose a default model.").waitFor();
  await page.getByLabel("Default model").selectOption("model-1");
  const toggle = await button("Manage · Anthropic API").boundingBox();
  const form = await row("Anthropic API").locator("form").boundingBox();
  assert(form.y >= toggle.y + toggle.height, "The form opens below its row");
  await page.screenshot({ path: "target/connections-form.png" });
  await save("Anthropic API");
  await page.getByText("Default model · model-1").waitFor();
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute("aria-label") ===
      "Manage · Anthropic API",
  );
  // Reopening lists the models for the saved key.
  await button("Manage · Anthropic API").click();
  await row("Anthropic API").getByRole("combobox").waitFor();
  assert.equal(
    await page.getByLabel("API key", { exact: true }).inputValue(),
    "",
  );
  await page.getByLabel("Default model").selectOption("");
  await save("Anthropic API");
  await row("Anthropic API").getByText("No default model").waitFor();

  await button("Connect · GitHub").click();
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
  await page.screenshot({ path: "target/connections.png" });
  await button("Manage · GitHub").click();
  await button("Remove publication token…").click();
  await page.getByText("can no longer publish to GitHub").waitFor();
  await button("Keep").click();
  assert((await stored()).includes("MERGEYARD_GITHUB_WRITE_TOKEN"));
  await page.setViewportSize({ width: 390, height: 820 });
  assert(await region.evaluate((e) => e.scrollWidth <= e.clientWidth));
  await page.screenshot({
    path: "target/connections-390.png",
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
  assert.equal(await region.locator("input").count(), 0);
  assert.deepEqual(issues, []);
});
