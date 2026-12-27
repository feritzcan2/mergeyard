import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { watchSetup } from "./watch-fixture.mjs";

test(
  "Projects · inline opt-in, failure, cancel and retry, open PR picker, no native confirm",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { api, actor, repo } = await watchSetup(t);
    const browser = await chromium.launch({ channel: "chrome" });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1090, height: 670 },
    });
    page.setDefaultTimeout(9500);
    const [name, value] = actor.cookie.split("=");
    await page
      .context()
      .addCookies([
        { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
      ]);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("dialog", (dialog) => {
      errors.push(dialog.message());
      void dialog.dismiss();
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.goto(
      api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
    );
    await button("Project settings").click();
    const choice = page.getByLabel("Automation for " + repo);
    await choice.selectOption("watch");
    await button("Start with Claude Code").waitFor();
    assert.equal(await choice.inputValue(), "watch");
    assert.equal(api.sql("select count(*) from local_watches"), "0");
    await page
      .getByRole("group", { name: "Review automation" })
      .getByText("Cancel")
      .click();
    assert.equal(await choice.inputValue(), "off");
    await choice.selectOption("watch");
    await page.route(
      "**/api/v1/local-watch",
      (route) =>
        route.fulfill({
          status: 409,
          json: { error: "Confirm the new account." },
        }),
      { times: 1 },
    );
    await button("Start with Claude Code").click();
    await page.getByText("Confirm the new account.").waitFor();
    assert.equal(api.sql("select count(*) from local_watches"), "0");
    await button("Start with Claude Code").click();
    await page.getByText(/Claude Code on this Mac · Read only/).waitFor();
    await page.reload();
    await choice.waitFor();
    assert.equal(await choice.inputValue(), "watch");
    await page.setViewportSize({ width: 390, height: 770 });
    await choice.selectOption("off");
    const rect = await button("Stop automation").boundingBox();
    assert(rect && rect.x >= 0 && rect.x + rect.width <= 390);
    await button("Stop automation").click();
    await page.getByText("Manual trials only").waitFor();
    await button("Open workflow").click();
    await button("Try workflow").click();
    const dialog = page.getByRole("dialog", { name: "Try workflow" });
    await dialog.getByRole("button", { name: /#1 Tax rounding/ }).click();
    assert.equal(
      await dialog.getByLabel("Pull request number").inputValue(),
      "1",
    );
    assert(
      await dialog
        .getByRole("button", { name: /#2 Tax rounding/ })
        .isDisabled(),
    );
    assert(await button("Start trial").isDisabled());
    await dialog.getByText("Cancel", { exact: true }).click();
    assert.equal(api.sql("select count(*) from runs"), "0");
    assert.deepEqual(errors, []);
  },
);
