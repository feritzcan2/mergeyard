// A project has one switch: its workflow runs by itself, or only by hand.
// It runs by itself unless someone chose otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

test("Automation — a project runs its workflow unless it chose to stay manual", async (t) => {
  // GitHub without pull requests.
  const github = createServer((_, res) => res.end("[]")).listen(0, "127.0.0.1");
  await once(github, "listening");
  t.after(() => github.close());
  const api = await server(
    t,
    { MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + github.address().port },
    false,
  );
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const repo = "org/ledger";
  const flow = {
    entry: "ask",
    steps: [
      { id: "ask", name: "Ask", type: "approval", instructions: "Proceed?" },
    ],
  };
  const send = async (path, body) =>
    assert.equal((await api.post("/api/v1/" + path, body, cookie)).status, 204);
  await send("projects", { repo });
  const enabled = async () =>
    (
      await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json()
    ).projects[0].enabled;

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
  await page.goto(api.origin + "/#/projects/org%2Fledger/settings");
  const choice = page.getByRole("switch", {
    name: "Workflow automation for " + repo,
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const review = page.getByRole("group", { name: "Review automation" });
  // The arrow keys move through the tabs, and only one is open.
  const tab = (name) => page.getByRole("tab", { name });
  assert.equal(await tab("Automation").getAttribute("aria-selected"), "true");
  await tab("Automation").press("ArrowRight");
  await button("Delete project…").waitFor();
  assert.equal(await choice.isVisible(), false);
  await tab("General").press("ArrowLeft");
  await choice.waitFor();
  // A new project runs its workflow as soon as it has one.
  assert.equal(await choice.isChecked(), true);
  await page.getByText("Starts with the first workflow").waitFor();
  await page.screenshot({ path: "target/automation-default.png" });
  // It can choose to stay manual before, and take that back.
  await choice.uncheck();
  await review.getByText("Keep " + repo + " manual?").waitFor();
  await button("Keep manual").click();
  await page.getByText("Manual tests only").waitFor();
  assert.equal(await enabled(), 0);
  assert.equal(await choice.isChecked(), false);
  await choice.check();
  await review
    .getByText("Automation will start with the first workflow of " + repo)
    .waitFor();
  await button("Start with the first workflow").click();
  await page.getByText("Starts with the first workflow").waitFor();
  assert.equal(await enabled(), null);

  await send("workflows", { repo, version: 0, flow });
  await page.getByText("Runs on new commits").waitFor();
  assert.equal(await enabled(), 1);
  assert.equal(await choice.isChecked(), true);

  await choice.uncheck();
  await review.getByText("Stop automation for " + repo + "?").waitFor();
  await button("Stop automation").click();
  await page.getByText("Manual tests only").waitFor();
  assert.equal(await enabled(), 0);
  assert.equal(await choice.isChecked(), false);

  // Starting again says what agents will do from then on.
  await choice.check();
  await review.getByText(/Coding agents push and open draft PRs/).waitFor();
  await page.screenshot({ path: "target/automation.png" });
  await button("Cancel").click();
  await review.waitFor({ state: "detached" });
  assert.equal(await enabled(), 0);
  assert.equal(await choice.isChecked(), false);
  await choice.check();
  await button("Start automation").click();
  await page.getByText("Runs on new commits").waitFor();
  assert.equal(await enabled(), 1);

  // Every setting is saved when it is chosen, and says so in its place.
  const field = (label) => page.locator(".fieldSaves", { hasText: label });
  await page.locator(".field", { has: choice }).getByText("Saved").waitFor();
  const project = async () =>
    (
      await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json()
    ).projects[0];
  await page
    .getByLabel("First results for " + repo)
    .selectOption({ label: "Always accept" });
  await field("First results").getByText("Saved").waitFor();
  assert.equal((await project()).alwaysAccept, 1);
  const authors = page.getByLabel("Skip authors");
  await authors.fill("octo bot[bot]");
  await page.getByText("Saved when you press Return").waitFor();
  await authors.press("Tab");
  await field("Skip authors").getByText("Saved", { exact: true }).waitFor();
  assert.equal((await project()).excluded, "bot[bot],octo");
  assert.equal(await authors.inputValue(), "bot[bot], octo");
  await authors.fill("not/a/name");
  await authors.press("Enter");
  await field("Skip authors")
    .getByRole("alert")
    .getByText(/up to 500 GitHub usernames/)
    .waitFor();
  assert.equal(await authors.inputValue(), "not/a/name");
  await page.screenshot({ path: "target/project-settings-error.png" });
  await authors.press("Escape");
  assert.equal(await field("Skip authors").getByRole("alert").count(), 0);
  assert.equal(await authors.inputValue(), "bot[bot], octo");
  await page.screenshot({ path: "target/project-settings.png" });
  await page.setViewportSize({ width: 390, height: 800 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  await page.screenshot({ path: "target/project-settings-390.png" });
  assert.deepEqual(errors, []);
});
