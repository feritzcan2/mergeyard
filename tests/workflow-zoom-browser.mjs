import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";
import { makeWorkflowExample } from "./workflow-map-fixture.mjs";

test("Workflow zoom keeps the pointer anchored and cards usable", async (t) => {
  const api = await assistantServer(t);
  const repo = await makeWorkflowExample(api);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1240, height: 820 },
  });
  page.setDefaultTimeout(7500);
  // Exercise the current UI even when the fixture binary predates this build.
  await page.route("**/app.js", (route) =>
    route.fulfill({ path: "dist/app.js", contentType: "text/javascript" }),
  );
  await page.route("**/app.css", (route) =>
    route.fulfill({ path: "dist/app.css", contentType: "text/css" }),
  );
  const [name, value] = api.cookie.split("=");
  await page.context().addCookies([{ url: api.origin, name, value }]);
  await page.goto(
    api.origin + "/#/projects/" + encodeURIComponent(repo) + "/workflow",
  );
  const card = page.getByRole("button", { name: "Step 1: Is the code good?" });
  await card.waitFor();
  const before = await card.boundingBox();
  const x = before.x + before.width / 2;
  const y = before.y + before.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(
    () => Number(document.querySelector(".wfMapContent").style.zoom) > 1,
  );
  const after = await card.boundingBox();
  assert.ok(after.width > before.width * 1.2);
  assert.ok(
    Math.abs(after.x + after.width / 2 - x) < 2,
    "Horizontal pointer anchor",
  );
  assert.ok(
    Math.abs(after.y + after.height / 2 - y) < 2,
    "Vertical pointer anchor",
  );
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(
    () => Number(document.querySelector(".wfMapContent").style.zoom) < 1.01,
  );
  const smaller = await card.boundingBox();
  assert.ok(Math.abs(smaller.width - before.width) < 2);
  await card.click();
  const details = page.getByRole("region", { name: "Selected step" });
  await details.getByText("Check the patch for incorrect behavior.").waitFor();
  assert.equal(await details.evaluate((el) => getComputedStyle(el).zoom), "1");
  await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
  assert.equal(
    await page.locator(".wfMapContent").evaluate((el) => el.style.zoom),
    "1",
  );
  const plus = page.getByRole("button", { name: "Zoom in", exact: true });
  while (await plus.isEnabled()) await plus.click();
  assert.equal(
    await page.locator(".wfMapContent").evaluate((el) => el.style.zoom),
    "2",
  );
  const minus = page.getByRole("button", { name: "Zoom out", exact: true });
  while (await minus.isEnabled()) await minus.click();
  assert.equal(
    await page.locator(".wfMapContent").evaluate((el) => el.style.zoom),
    "0.4",
  );
  await page.getByRole("button", { name: "Reset zoom to 100%" }).click();
  await details.getByRole("button", { name: "Close details" }).click();
  const board = page.locator(".wfMap");
  await plus.click();
  const bounds = await card.boundingBox();
  await page.mouse.move(bounds.x + 30, bounds.y + 10);
  const left = await board.evaluate((el) => el.scrollLeft);
  await page.mouse.down();
  await page.mouse.move(bounds.x - 70, bounds.y + 10, { steps: 5 });
  await page.mouse.up();
  assert.ok(await board.evaluate((el, left) => el.scrollLeft > left, left));
  assert.equal(await details.count(), 0, "Dragging a card does not select it");
});
