import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

test("browser — the sidebar switches the project across pages", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const sha = "a".repeat(40);
  execFileSync("sqlite3", [
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    ".timeout 2000",
    `BEGIN;
    INSERT INTO projects VALUES('org/ledger',0),('org/payments',0);
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES
      (1,'org/ledger',7,'a','${sha}','Blocked','Stopped'),
      (2,'org/payments',8,'b','${sha}','Blocked','Stopped');
    INSERT INTO problems(repo,code,detail,run) VALUES
      ('org/ledger','example-a','Ledger failed',1),
      ('org/payments','example-b','Payments failed',2);
    COMMIT;`,
  ]);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const [name, value] = cookie.split("=");
  await context.addCookies([
    { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(api.origin + "/#/problems");
  const trigger = page.getByRole("button", { name: /^Switch project/ });
  const label = (text) =>
    page.getByRole("button", { name: "Switch project: " + text, exact: true });
  const option = (name) =>
    page.getByRole("menuitemradio", { name, exact: true });
  const nav = (name) => page.locator("aside nav").getByRole("button", { name });

  await label("All projects").click();
  await page.screenshot({ path: "target/project-switcher.png" });
  // The keyboard moves through the menu, and Escape returns to the trigger.
  await page.keyboard.press("ArrowDown");
  assert(
    await option("org/ledger").evaluate((e) => e === document.activeElement),
  );
  await page.keyboard.press("Escape");
  assert(await trigger.evaluate((e) => e === document.activeElement));
  await trigger.click();
  await option("org/payments").click();
  await label("org/payments").waitFor();
  await page.getByText("Payments failed").waitFor();
  assert.equal(await page.getByText("Ledger failed").count(), 0);
  await page.getByText("1 in other projects").waitFor();

  // The choice follows navigation, reload and Back.
  await nav(/^Runs/).click();
  await label("org/payments").waitFor();
  await page.reload();
  await label("org/payments").waitFor();
  await nav(/^Workflow/).click();
  await trigger.click();
  await option("org/ledger").click();
  assert.match(page.url(), /projects\/org%2Fledger\/workflow$/);
  await page.goBack();
  await label("org/payments").waitFor();
  await nav(/^Problems/).click();
  await page.getByRole("button", { name: "Show all projects" }).click();
  await page.getByText("Ledger failed").waitFor();

  await page.getByRole("button", { name: "Close assistant" }).click();
  await page.setViewportSize({ width: 390, height: 780 });
  await trigger.click();
  const box = await page.getByRole("menu").boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 390);
  await page.screenshot({ path: "target/project-switcher-390.png" });
  await page.getByRole("menuitem", { name: "Add project…" }).click();
  await page.getByRole("heading", { name: "Add a project" }).waitFor();
  assert.deepEqual(errors, []);
});
