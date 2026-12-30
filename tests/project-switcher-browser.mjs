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
    INSERT INTO projects VALUES('org/ledger'),('org/payments');
    INSERT INTO policies(repo,enabled) VALUES('org/payments',0);
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES
      (1,'org/ledger',7,'a','${sha}','Blocked','Stopped'),
      (2,'org/payments',8,'b','${sha}','Blocked','Stopped');
    INSERT INTO problems(repo,code,detail,run) VALUES
      ('org/ledger','example-a','Ledger failed',1),
      ('org/payments','example-b','Payments failed',2);
    COMMIT;`,
  ]);
  const browser = await chromium.launch();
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

  // Every page of a project stays in the menu, whatever is chosen.
  const project = page.getByRole("navigation", { name: "Project" });
  const pages = async () =>
    (await project.getByRole("button").allTextContents()).map((text) =>
      text.replace(/\d+$/, ""),
    );
  const title = (name) => page.getByRole("heading", { name, exact: true });
  await title("All projects / Needs attention").waitFor();
  const all = [
    "Workflow",
    "Tasks",
    "Runs",
    "Needs attention",
    "Runtime",
    "Settings",
  ];
  assert.deepEqual(await pages(), all);

  // The list says what waits in each project and which one runs by hand only.
  await label("All projects").click();
  assert.match(
    await option("org/ledger").innerText(),
    /^L\s+ledger\s+org\s+1$/,
  );
  assert.match(
    await option("org/payments").innerText(),
    /^P\s+payments\s+org\s+Manual\s+1$/,
  );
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
  await title("payments / Needs attention").waitFor();
  await nav("Settings").click();
  await title("payments / Settings").waitFor();
  await page.getByRole("tab", { name: "Automation" }).click();
  await page.getByLabel("First results for org/payments").waitFor();
  await page.screenshot({ path: "target/project-settings.png" });
  await trigger.click();
  await option("org/ledger").click();
  await page.getByRole("tab", { name: "Automation" }).click();
  await page.getByLabel("First results for org/ledger").waitFor();

  // A page of the server stays the same and keeps the choice. Another choice
  // there leads to the runs of that project.
  await nav("GitHub").click();
  await title("GitHub").first().waitFor();
  await label("org/ledger").waitFor();
  await page.screenshot({ path: "target/project-switcher-server.png" });
  await trigger.click();
  await option("org/payments").click();
  await title("payments / Runs").waitFor();
  // The former page of all projects is their runs.
  await page.goto(api.origin + "/#/projects");
  await title("All projects / Runs").waitFor();
  assert.equal(await nav("Projects").count(), 0);
  await trigger.click();
  await option("org/ledger").click();
  await title("ledger / Runs").waitFor();
  // A link to a project that is not here says so.
  await page.goto(api.origin + "/#/projects/org%2Fgone/settings");
  await page.getByText("This link does not match a project or run").waitFor();
  await title("All projects / Runs").waitFor();
  await trigger.click();
  await option("All projects").click();
  await title("All projects / Runs").waitFor();
  assert.deepEqual(await pages(), all);

  // What needs one project takes the one that was chosen last. So does
  // MergeYard when it is opened again.
  for (const name of ["Settings", "Runtime", "Workflow"]) {
    await nav(name).click();
    await title("ledger / " + name).waitFor();
    await trigger.click();
    await option("All projects").click();
    await title("All projects / Runs").waitFor();
  }
  const reopen = async () => {
    await page.goto("about:blank");
    await page.goto(api.origin);
  };
  await reopen();
  await title("ledger / Workflow").waitFor();
  // A run from the list of all projects is no choice.
  await trigger.click();
  await option("All projects").click();
  await page.locator(".runRow", { hasText: "org/payments" }).click();
  await page.waitForURL(/#\/runs\/local\/2/);
  await reopen();
  await title("ledger / Workflow").waitFor();
  // Neither is a look at the wizard for another project.
  await trigger.click();
  await page.getByRole("menuitem", { name: "Add project…" }).click();
  await page.getByRole("heading", { name: "Add a project" }).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await label("org/ledger").waitFor();
  await trigger.click();
  await option("org/payments").click();
  await reopen();
  await title("payments / Workflow").waitFor();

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
  await nav(/^Needs attention/).click();
  await page.getByRole("button", { name: "Show all projects" }).click();
  await page.getByText("Ledger failed").waitFor();

  // Runs says how much goes on in what is chosen, and nothing while it rests.
  const work = nav(/^Runs/).locator(".navWork");
  assert.equal(await work.count(), 0);
  await page.route("**/api/v1/snapshot*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const run = (id, repo, state) => ({ ...json.runs[0], id, repo, state });
    json.runs.unshift(
      run(5, "org/payments", "Reviewing"),
      run(4, "org/ledger", "Queued"),
      run(3, "org/ledger", "Queued"),
    );
    await route.fulfill({ response, json });
  });
  await page.reload();
  const says = (text) => page.locator(`.navWork[title="${text}"]`).waitFor();
  await says("1 active, 2 queued");
  await page.screenshot({ path: "target/project-switcher-work.png" });
  await trigger.click();
  await option("org/ledger").click();
  await says("2 queued");
  await page.setViewportSize({ width: 800, height: 700 });
  await page.screenshot({ path: "target/project-switcher-800.png" });
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.setViewportSize({ width: 390, height: 780 });
  await trigger.click();
  const box = await page.getByRole("menu").boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 390);
  await page.screenshot({ path: "target/project-switcher-390.png" });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /^Menu/ }).click();
  await project.waitFor();
  await page.screenshot({ path: "target/project-menu-390.png" });
  await trigger.click();
  await page.getByRole("menuitem", { name: "Add project…" }).click();
  await page.getByRole("heading", { name: "Add a project" }).waitFor();
  assert.deepEqual(errors, []);
});
