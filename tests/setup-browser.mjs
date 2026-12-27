// Optional browser exercise for the project setup wizard.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { setupServer } from "./setup-fixture.mjs";

const binary = join(
  process.env.CARGO_TARGET_DIR || "target",
  "debug",
  "mergeyard",
);

async function open(t, env) {
  const api = await setupServer(t, env);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
  });
  page.setDefaultTimeout(8000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  t.after(() => assert.deepEqual(issues, []));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const heading = (name) => page.getByRole("heading", { name, exact: true });
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await button("Connect").click();
  await heading("Set up your first project").waitFor();
  const fits = async () =>
    assert(
      await page
        .locator(".setup")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
  return { api, page, button, heading, fits };
}

test("Setup — the first visit starts in the wizard and ends with a connected computer", async (t) => {
  const { api, page, button, heading, fits } = await open(t);
  const next = button("Create project");
  await next.click();
  await page.getByText("Enter a project name.").waitFor();
  await page.getByLabel("Project name").fill("Payments");
  await next.click();
  await page.getByText(/^Choose a repository, or/).waitFor();
  await page.screenshot({ path: "target/setup-first.png" });

  // GitHub can be connected in place. Its repositories then appear.
  await button("Connect · GitHub").click();
  await page.getByRole("radio", { name: "Access tokens" }).check();
  await page.getByLabel("Read-only token").fill("github-token");
  await page.screenshot({ path: "target/setup-github.png" });
  await button("Save and check").click();
  const search = page.getByLabel("Git repository");
  await page.getByRole("radio", { name: /acme\/payments/ }).waitFor();
  await search.fill("PAY");
  assert.equal(await page.getByRole("radio").count(), 1);
  await page.getByRole("radio", { name: /acme\/payments/ }).check();
  assert.equal(await search.inputValue(), "acme/payments");
  assert.equal(await page.getByLabel("Project name").inputValue(), "Payments");
  assert.equal(await page.locator(".setup > [role=alert]").count(), 0);
  await page.screenshot({ path: "target/setup-project.png" });
  assert.equal(api.sql("SELECT count(*) FROM projects"), "0");
  await next.click();

  // The computer runs the command that the page shows.
  await heading("Connect a computer").waitFor();
  assert.match(page.url(), /#\/setup\?project=acme%2Fpayments$/);
  await page.reload();
  await heading("Connect a computer").waitFor();
  await button("Create command").click();
  const command = page.getByLabel("Run this command in its terminal");
  const [name, ...args] = (await command.inputValue()).split(" ");
  assert.equal(name, "mergeyard");
  assert.equal(args.at(-1), "acme/payments");
  await page.screenshot({ path: "target/setup-computer.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  await fits();
  await page.screenshot({ path: "target/setup-computer-390.png" });
  await page.setViewportSize({ width: 1280, height: 860 });
  const home = mkdtempSync(join(tmpdir(), "mergeyard-computer-"));
  const start = (...args) =>
    spawn(binary, args, {
      env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" },
      stdio: "ignore",
    });
  let program = start(...args);
  t.after(async () => {
    program.kill();
    rmSync(home, { recursive: true, force: true });
  });
  // The default agent is chosen once, for every project.
  await heading("Choose the default agent").waitFor();
  const chosen = (name) => page.locator(`select[name=${name}]`).inputValue();
  assert.equal(await chosen("model"), "opus");
  assert.equal(await chosen("effort"), "medium");
  assert.equal(await page.getByText("Claude Code chooses").count(), 0);
  await page.locator("select[name=effort]").selectOption("xhigh");
  await page.screenshot({ path: "target/setup-agent.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  await fits();
  await page.setViewportSize({ width: 1280, height: 860 });
  await button("Save agent").click();
  await heading("Payments is ready").waitFor();
  await page.getByText("Claude Code · Opus · Extra high reasoning").waitFor();
  await button("Change agent").click();
  await page.locator("select[name=model]").selectOption("fable");
  await button("Save agent").click();
  await page.getByText("Claude Code · Fable · Extra high reasoning").waitFor();
  await page.screenshot({ path: "target/setup-ready.png" });
  // The next step is the workflow, with templates to start from.
  await button("Create workflow").click();
  await heading("No workflow yet").waitFor();
  assert.match(page.url(), /projects\/acme%2Fpayments\/workflow$/);
  await page.screenshot({ path: "target/setup-workflow.png" });
  await button("Close assistant").click();
  await page.goBack();
  await button("Project settings").click();
  await heading("Payments").waitFor();
  await page.getByText("acme/payments", { exact: true }).first().waitFor();
  await page.screenshot({ path: "target/setup-opened.png" });
  // The new project is the chosen one, also when MergeYard is opened again.
  await button("Switch project: acme/payments").waitFor();
  await page.goto("about:blank");
  await page.goto(api.origin);
  await heading("Payments / Runs").waitFor();
  assert.match(page.url(), /#\/runs\?project=acme%2Fpayments$/);

  // New agents follow it, and it can be changed later.
  await button("Agents").click();
  await button("New agent").click();
  assert.equal(
    await page.locator("select[name=model]").inputValue(),
    "default",
  );
  await page
    .locator("option", { hasText: "Default agent (Fable)" })
    .waitFor({ state: "attached" });
  await page
    .locator("option", { hasText: "Default agent (Extra high)" })
    .waitFor({ state: "attached" });
  await page.getByLabel("Agent name").fill("Reviewer");
  await page.getByLabel("Expertise").fill("Review");
  await button("Create agent").click();
  await page.getByText("Fable · Extra high", { exact: true }).waitFor();
  await button("Change default").click();
  await page.locator("select[name=effort]").selectOption("low");
  await button("Save default").click();
  await page
    .getByText("Claude Code · Fable · Low reasoning", { exact: true })
    .first()
    .waitFor();
  await page.screenshot({ path: "target/agents-default.png" });

  // Its page says what is missing there and when it is gone.
  await button("Computers").click();
  const list = page.getByRole("region", { name: "Computers" });
  await list.getByText("Install claude on this computer.").waitFor();
  assert.equal(
    api.sql("SELECT way,folder FROM computers"),
    "Local folder|~/.mergeyard/work",
  );
  await list.getByLabel(/^Jobs at once/).selectOption("5");
  await list
    .getByLabel(/^Jobs at once/)
    .and(page.locator("select"))
    .waitFor();
  await page.screenshot({ path: "target/computers.png" });
  program.kill();
  await list.getByText(/^Offline/).waitFor();
  await button("Settings").click();
  await page.getByText(/^Work waits until MergeYard runs again/).waitFor();
  program = start("connect");
  await page.getByText(/^Work waits until/).waitFor({ state: "detached" });
  assert.equal(api.sql("SELECT slots FROM computers"), "5");
  await button("Computers").click();
  await page.setViewportSize({ width: 390, height: 820 });
  assert(await list.evaluate((e) => e.scrollWidth <= e.clientWidth));
  await page.screenshot({ path: "target/computers-390.png" });
  page.once("dialog", (dialog) => dialog.accept());
  await list.getByRole("button", { name: /^Remove/ }).click();
  await list.getByText("No computer is connected yet.").waitFor();
  if (program.exitCode === null) await once(program, "exit");
  assert.equal(program.exitCode, 78);
});

test("Setup — later projects use the same wizard, and it can be left", async (t) => {
  const { api, page, button, heading, fits } = await open(t, {
    MERGEYARD_GITHUB_TOKEN: "github-token",
  });
  api.sql("INSERT INTO projects(repo) VALUES('acme/payments')");
  await page.evaluate(() =>
    fetch("/api/v1/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "acme/lib-1" }),
    }),
  );
  const add = async () => {
    await page.getByRole("button", { name: /^Switch project/ }).click();
    await page.getByRole("menuitem", { name: "Add project…" }).click();
  };
  await add();
  await heading("Add a project").waitFor();
  assert.match(page.url(), /#\/setup$/);
  const used = page.getByRole("radio", { name: /acme\/payments/ });
  await used.waitFor();
  assert(await used.isDisabled());
  await page.getByLabel("Project name").fill("Again");
  await page
    .getByLabel("Git repository")
    .fill("https://github.com/Acme/Payments");
  await button("Create project").click();
  await page.getByText("Acme/Payments already has a project.").waitFor();
  await page.setViewportSize({ width: 390, height: 820 });
  await fits();
  await page.screenshot({ path: "target/setup-add-390.png" });
  await button("Cancel").click();
  await page.getByRole("heading", { name: / \/ Runs$/ }).waitFor();
  assert.equal(api.sql("SELECT count(*) FROM projects"), "2");

  // Whoever goes on before an answer arrives stays where they went.
  await page.setViewportSize({ width: 1280, height: 860 });
  const during = async (path, work) => {
    let answer;
    const held = new Promise((done) => (answer = done));
    await page.route("**/api/v1/" + path, async (route) => {
      await held;
      await route.continue();
    });
    const sent = page.waitForRequest("**/api/v1/" + path);
    await work();
    await sent;
    await button("Agents").click();
    await heading("Agents").first().waitFor();
    const updated = page.waitForResponse(/\/api\/v1\/(updates|snapshot)/);
    answer();
    await page.waitForResponse("**/api/v1/" + path);
    await updated;
    await button("Agents").and(page.locator(":enabled")).waitFor();
    assert.match(page.url(), /#\/agents/);
    assert.equal(await page.locator("header h2").innerText(), "Agents");
  };
  await page.goto(api.origin + "/#/setup?project=acme%2Flib-1");
  await button("Do this later").click();
  await during("agents/default", () => button("Save agent").click());
  await add();
  await during("projects/setup", async () => {
    await page.getByLabel("Project name").fill("Later");
    await page.getByLabel("Git repository").fill("acme/later");
    await button("Create project").click();
  });
  assert.equal(api.sql("SELECT count(*) FROM projects"), "3");
});
