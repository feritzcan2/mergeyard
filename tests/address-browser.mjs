// Optional browser exercise for projects that are not on GitHub: a folder on
// the computer, then its sign-in in the settings.
import assert from "node:assert/strict";
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { SECRET, schedule, start } from "./address-fixture.mjs";

test("a folder on the computer becomes a project with its own sign-in", async (t) => {
  const s = await start(t, () => ({ say: "Nothing to do." }), {
    // The person chooses a folder inside of the repository.
    env: (dir) => ({
      MERGEYARD_FIXTURE_WINDOW: join(dir, "projects", "app", "src"),
    }),
  });
  mkdirSync(join(s.dir, "projects", "app", "src"));
  // People find their folders from their home.
  const home = s.api.options.env.HOME;
  cpSync(join(s.dir, "projects"), join(home, "projects"), { recursive: true });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1100, height: 900 },
  });
  const [name, value] = s.cookie.split("=");
  await context.addCookies([{ name, value, url: s.api.origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const shot = (name) =>
    page.screenshot({ path: `target/address-${name}.png`, fullPage: true });

  await page.goto(s.api.origin);
  await page.getByLabel("Project name").fill("Shop");
  await page.getByLabel("Folder on a computer").check();
  await shot("choose");
  const comes = page.getByText(/Comes from 127\.0\.0\.1/);
  await page.getByRole("button", { name: "Choose folder…" }).click();
  await comes.waitFor();
  await page
    .getByText(join(s.dir, "projects", "app"), { exact: true })
    .waitFor();
  await shot("window");
  await page.reload();
  await page.getByLabel("Project name").fill("Shop");
  await page.getByLabel("Folder on a computer").check();
  await page.getByRole("button", { name: "Browse in this page" }).click();
  await page.getByRole("button", { name: /^projects/ }).click();
  await page.getByRole("button", { name: /^app.*Git repository/ }).waitFor();
  await shot("list");
  const find = page.getByLabel("Find a folder or enter its path");
  await find.fill("nothing");
  await page.getByText("No folder has this name.").waitFor();
  await find.fill(join(home, "projects", "app"));
  await find.press("Enter");
  await comes.waitFor();
  await shot("folder");
  await page.getByRole("button", { name: "Create project" }).click();
  await page
    .getByRole("alert")
    .getByText(/Sign in to it once/)
    .waitFor();
  await page.getByLabel("Use another username and password").check();
  await page.getByLabel("Username", { exact: true }).fill("ana");
  await page.getByLabel("Password or access token").fill(SECRET);
  assert(
    await page.getByLabel("Let agents push with this sign-in").isChecked(),
  );
  await shot("sign-in");
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await shot("phone");
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.getByRole("button", { name: "Create project" }).click();
  await page
    .getByRole("heading", { name: "Choose the default agent" })
    .waitFor();
  const [{ repo, source }] = (await s.snapshot()).projects;
  assert.deepEqual([source.username, source.lend], ["ana", true]);

  await s.post("workflows", {
    repo,
    version: 0,
    flow: { entry: "", merged: [], triggers: [schedule], steps: s.steps },
  });
  await s.post("agents/default", { model: "opus" });
  const at = (path) => page.goto(s.api.origin + "/#/projects/" + repo + path);
  await at("/settings");
  await page.getByRole("tab", { name: "General" }).click();
  await shot("settings");
  const lend = page.getByLabel("Let agents push with this sign-in");
  await lend.uncheck();
  await page.getByText("Saved", { exact: true }).waitFor();
  assert.equal((await s.snapshot()).projects[0].source.lend, false);
  await page.getByRole("button", { name: "Change…" }).click();
  await page.getByLabel("Password or access token").fill("wrong");
  await page.getByRole("button", { name: "Save sign-in" }).click();
  await page
    .getByRole("alert")
    .getByText(/with the sign-in that it was given/)
    .waitFor();
  await shot("refused");
  await at("/workflow");
  await page
    .getByText("Raise the price")
    .first()
    .waitFor()
    .catch(() => {});
  await shot("workflow");
  await page.goto(s.api.origin + "/#/runs");
  await shot("runs");
  assert.deepEqual(errors, []);
});
