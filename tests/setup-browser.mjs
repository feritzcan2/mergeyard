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
import { computer } from "./computer-fixture.mjs";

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
  const listed = page.getByRole("radiogroup", { name: "Your repositories" });
  assert.equal(await listed.getByRole("radio").count(), 1);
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
  await page.getByText(/^Claude Code was not found on /).waitFor();
  assert.equal(await page.getByText("Claude Code chooses").count(), 0);
  await page.locator("select[name=model]").selectOption("fable");
  await page.locator("select[name=effort]").selectOption("xhigh");
  await page.screenshot({ path: "target/setup-agent.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  await fits();
  await page.setViewportSize({ width: 1280, height: 860 });
  await button("Save agent").click();
  // The agent goes on from here. This computer has no Claude Code, so it is
  // offered first, and nothing that cannot work yet.
  await heading("One more step before the agent can begin").waitFor();
  assert.match(page.url(), /projects\/acme%2Fpayments\/workflow$/);
  await page
    .getByRole("button", { name: /^Install Claude Code on / })
    .waitFor();
  assert.equal(await button("Let the agent begin").count(), 0);
  assert.equal(await page.getByLabel("Message", { exact: true }).count(), 0);
  assert.equal(await button("Agents").count(), 0);
  await page.screenshot({ path: "target/setup-begins.png" });
  // The rest of the app is one press away, with templates to start from.
  await button("Continue without the agent").click();
  await heading("No workflow yet").waitFor();
  await page.screenshot({ path: "target/setup-workflow.png" });
  await button("Project settings").click();
  await heading("Payments").waitFor();
  await page.getByText("acme/payments", { exact: true }).first().waitFor();
  await page.screenshot({ path: "target/setup-opened.png" });
  // The new project is the chosen one, also when MergeYard is opened again.
  await button("Switch project: acme/payments").waitFor();
  await page.goto("about:blank");
  await page.goto(api.origin);
  await heading("Payments / Workflow").waitFor();
  assert.match(page.url(), /#\/workflow\?project=acme%2Fpayments$/);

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
  await page.locator(".agentPick").getByText("Extra high").first().waitFor();
  await button("Change default").click();
  await page.locator("select[name=effort]").selectOption("low");
  await button("Save default").click();
  await page
    .getByText("Claude Code · Fable · Low reasoning", { exact: true })
    .first()
    .waitFor();
  await page.screenshot({ path: "target/agents-default.png" });
  // Another program always gets a model of its own, with the levels it knows.
  const model = (id, usual, efforts) => ({
    id,
    usual,
    effort: "medium",
    efforts,
  });
  const agents = JSON.stringify([
    {
      id: "codex",
      version: "1",
      signedOut: true,
      models: [
        model("gpt-9-sol", false, ["low", "medium"]),
        model("gpt-9-astra", true, ["low", "medium", "high"]),
      ],
    },
  ]);
  // The real program would replace this list with its own.
  const ended = once(program, "exit");
  program.kill();
  await ended;
  await button("New agent").click();
  await page.locator("select[name=provider]").selectOption("codex");
  // The form is open while the computer tells its models.
  api.sql(`UPDATE computers SET agents='${agents}'`);
  await page.waitForFunction(
    () => document.querySelector("select[name=model]")?.value === "gpt-9-astra",
  );
  assert.equal(await page.getByText("Codex chooses").count(), 0);
  // It is installed there, but nobody signed in.
  await page.getByText(/^Codex is not signed in on /).waitFor();
  // The sign-in happens in this browser. The computer is played here.
  const path = "**/api/v1/computers/sign-in";
  const sent = [];
  let state = { url: null, code: null, done: false, problem: null };
  const imports = [];
  await page.route(path, (r) => {
    imports.push(r.request().postDataJSON());
    return r.fulfill({ json: { id: "one" } });
  });
  await page.route(path + "/one", (r) => {
    if (r.request().method() === "GET") return r.fulfill({ json: state });
    sent.push(r.request().postDataJSON());
    return r.fulfill({ status: 204 });
  });
  const signIn = page.getByRole("button", { name: /^Sign in to Codex on / });
  const signing = page.getByRole("group", { name: /^Sign-in to Codex on / });
  const link = signing.getByLabel("Open this sign-in page in any browser");
  await signIn.click();
  await button("Import auth.json").click();
  const imported = page.getByRole("group", {
    name: "Import sign-in for Codex",
  });
  const auth = '{"tokens":{"access_token":"browser-test-secret"}}';
  await imported.getByLabel("Choose auth.json").setInputFiles({
    name: "auth.json",
    mimeType: "application/json",
    buffer: Buffer.from(auth),
  });
  await page.waitForFunction(() =>
    [...document.querySelectorAll("textarea")].some((el) =>
      el.value.includes("browser-test-secret"),
    ),
  );
  assert.equal(
    await imported
      .getByLabel("Or paste the contents of auth.json")
      .inputValue(),
    auth,
  );
  await page.setViewportSize({ width: 390, height: 820 });
  assert(await imported.evaluate((e) => e.scrollWidth <= e.clientWidth));
  await page.screenshot({ path: "target/sign-in-import-390.png" });
  await button("Import sign-in").click();
  await signing.getByText(/^Checking the sign-in/).waitFor();
  assert.equal(imports.at(-1).credential, auth);
  assert.equal(
    await page
      .locator("textarea")
      .filter({ hasText: "browser-test-secret" })
      .count(),
    0,
  );
  state = { ...state, done: true, problem: "Test import refused." };
  await page.getByText("Test import refused.").waitFor();
  await signIn.click();
  await button("Import auth.json").click();
  assert.equal(
    await imported
      .getByLabel("Or paste the contents of auth.json")
      .inputValue(),
    "",
  );
  await button("Back").click();
  state = { url: null, code: null, done: false, problem: null };
  await page.setViewportSize({ width: 1280, height: 860 });
  await button("Sign in with a browser").click();
  await signing.getByText(/^Opening the sign-in/).waitFor();
  state = { ...state, url: "https://example.com/device", code: "ABCD-1234" };
  await signing.getByText("ABCD-1234", { exact: true }).waitFor();
  assert.equal(await link.inputValue(), state.url);
  // The window of the Mac app opens no other sites, so the link is copied.
  // Without HTTPS the browser has no clipboard, and the older way copies.
  for (const secure of [true, false]) {
    await page.evaluate((secure) => {
      window.copied = undefined;
      const writeText = async (text) => void (window.copied = text);
      const clipboard = secure ? { writeText } : undefined;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: clipboard,
      });
      document.execCommand = (what) => {
        const { value, selectionStart, selectionEnd } = document.activeElement;
        window.copied = what + value.slice(selectionStart, selectionEnd);
        return true;
      };
    }, secure);
    await signing.getByRole("button", { name: /^(Copy link|Copied)$/ }).click();
    await page.waitForFunction(() => window.copied);
    assert.equal(
      await page.evaluate(() => window.copied),
      (secure ? "" : "copy") + state.url,
    );
    await signing.getByRole("button", { name: "Copied" }).waitFor();
  }
  await page.screenshot({ path: "target/sign-in-device.png" });
  await signing.getByRole("button", { name: "Cancel sign-in" }).click();
  await signIn.click();
  await button("Sign in with a browser").click();
  state = { ...state, code: null };
  const paste = signing.getByLabel("Paste the code that it shows");
  await paste.fill("one#two");
  await page.setViewportSize({ width: 390, height: 820 });
  await page.screenshot({ path: "target/sign-in-paste-390.png" });
  assert(await signing.evaluate((e) => e.scrollWidth <= e.clientWidth));
  await page.setViewportSize({ width: 1280, height: 860 });
  // Enter belongs to the code and not to the form around it.
  await paste.press("Enter");
  await signing.getByText(/^Checking the code/).waitFor();
  assert.deepEqual(sent, [{}, { code: "one#two" }]);
  state = { ...state, done: true, problem: "That code was not accepted." };
  await page.getByText("That code was not accepted.").waitFor();
  assert.equal(await signIn.textContent(), "Try again");
  // Claude Code has two kinds of accounts, and nobody gets one unasked.
  const both = JSON.parse(agents).concat({
    id: "claude",
    version: "1",
    signedOut: true,
  });
  api.sql(`UPDATE computers SET agents='${JSON.stringify(both)}'`);
  await page.locator("select[name=provider]").selectOption("claude");
  await page
    .getByRole("button", { name: /^Sign in to Claude Code on / })
    .click();
  await page.screenshot({ path: "target/sign-in-account.png" });
  await button("Use a setup token").click();
  const token = page.getByLabel("Subscription token", { exact: true });
  await token.fill("browser-claude-secret");
  assert.equal(await token.getAttribute("type"), "password");
  state = { url: null, code: null, done: false, problem: null };
  await token.press("Enter");
  await page.getByText(/^Checking the sign-in on/).waitFor();
  assert.equal(imports.at(-1).credential, "browser-claude-secret");
  state = { ...state, done: true, problem: "Token test refused." };
  await page.getByText("Token test refused.").waitFor();
  await page
    .getByRole("button", { name: /^Sign in to Claude Code on / })
    .click();
  await button("Use a setup token").click();
  assert.equal(await token.inputValue(), "");
  await button("Back").click();
  const asked = page.waitForRequest((r) => r.url().endsWith("/sign-in"));
  await button("Anthropic Console").click();
  assert.equal((await asked).postDataJSON().account, "console");
  await page.unroute(path);
  await page.unroute(path + "/one");
  api.sql(`UPDATE computers SET agents='${agents}'`);
  await page.locator("select[name=provider]").selectOption("codex");
  await page.screenshot({ path: "target/agent-signed-out.png" });
  assert.equal(
    await page.locator(".agentEdit").getByText("Default agent (").count(),
    0,
  );
  await page.locator("select[name=effort]").selectOption("high");
  await page.locator("select[name=model]").selectOption("gpt-9-sol");
  assert.equal(await chosen("effort"), "medium");
  assert.deepEqual(
    await page.locator("select[name=effort] option").allTextContents(),
    ["Low", "Medium"],
  );
  await page.getByLabel("Agent name").fill("Builder");
  await page.getByLabel("Expertise").fill("Build");
  await button("Create agent").click();
  // Each part can be changed where it is shown.
  const cell = (part, name = "Builder") =>
    page.getByLabel(part + " of " + name, { exact: true });
  const shows = async (part, text, name) => {
    const own = page.locator(".agentPick").filter({ has: cell(part, name) });
    const words = own.locator("> span").filter({ hasText: text });
    await words.waitFor();
    assert(await words.evaluate((e) => e.scrollWidth <= e.clientWidth));
  };
  await shows("Runtime", "Codex");
  await shows("Model", "GPT-9 Sol");
  await shows("Reasoning", "Medium");
  await cell("Model").selectOption("gpt-9-astra");
  await shows("Model", "GPT-9 Astra");
  await cell("Reasoning").selectOption("high");
  await shows("Reasoning", "High");
  // This model does not know the level, so it gets its usual one.
  await cell("Model").selectOption("gpt-9-sol");
  await shows("Model", "GPT-9 Sol");
  await shows("Reasoning", "Medium");
  await page.screenshot({ path: "target/agents-codex.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({ path: "target/agents-codex-390.png" });
  await page.setViewportSize({ width: 1280, height: 860 });
  // No workflow uses it, so another program is saved at once too.
  await cell("Runtime").selectOption("claude");
  await shows("Runtime", "Claude Code");
  await shows("Model", "Fable");
  await shows("Reasoning", "Low");
  await button("Build").click();
  assert.equal(await page.getByLabel("Expertise").inputValue(), "Build");
  await button("Cancel").click();
  program = start("connect");
  const waits = () =>
    api.sql("SELECT coalesce(agents,'gpt-9') FROM computers").includes("gpt-9");
  for (let i = 0; waits(); i++) {
    assert(i < 100, "The computer says nothing");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // Its page says what is missing there and when it is gone.
  await button("Runtime").click();
  await page.locator("summary", { hasText: "Settings" }).click();
  await button("Open Computers").click();
  const list = page.getByRole("region", { name: "Computers" });
  await list.getByText(/^Claude Code not installed · Codex /).waitFor();
  // A login shell can find a Codex of this computer.
  await list
    .getByText(/^Install claude or codex on this computer\.$|codex-cli/)
    .waitFor();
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
  await button("Runtime").click();
  await page
    .getByText(
      / is offline\. Work waits until MergeYard runs there again\. Start it on that computer\.$/,
    )
    .waitFor();
  program = start("connect");
  await page.getByText(/Work waits until/).waitFor({ state: "detached" });
  assert.equal(api.sql("SELECT slots FROM computers"), "5");
  await button("Runtime").click();
  await page.locator("summary", { hasText: "Settings" }).click();
  await button("Open Computers").click();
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

test("Setup — switching signed-in providers discards the previous credential", async (t) => {
  const { api, page, button, heading } = await open(t);
  const host = await computer(t, api);
  host.check = () => ({
    code: 0,
    out: "{}",
    agents: [
      { id: "claude", version: "2", signedIn: true },
      { id: "codex", version: "1", signedIn: true },
    ],
  });
  host.disconnect();
  const post = async (path, body) => {
    const result = await page.evaluate(
      async ({ path, body }) => {
        const response = await fetch("/api/v1/" + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, text: await response.text() };
      },
      { path, body },
    );
    assert(result.status < 300, JSON.stringify(result));
  };
  await post("projects/setup", { name: "Payments", repo: "acme/payments" });
  await post("projects/computer", { repo: "acme/payments", computer: "desk" });
  await page.goto(api.origin + "/#/setup?project=acme%2Fpayments");
  await page.reload();
  await heading("Choose the default agent").waitFor();
  await page
    .getByRole("button", { name: /^Change sign-in for Claude Code on / })
    .click();
  await button("Use a setup token").click();
  await page
    .getByLabel("Subscription token", { exact: true })
    .fill("provider-switch-secret");
  await page.locator("select[name=provider]").selectOption("codex");
  await page
    .getByRole("button", { name: /^Change sign-in for Codex on / })
    .click();
  await button("Import auth.json").click();
  assert.equal(
    await page
      .getByLabel("Or paste the contents of auth.json", { exact: true })
      .inputValue(),
    "",
  );
  assert.equal(
    await page.getByLabel("Subscription token", { exact: true }).count(),
    0,
  );
  assert.equal(
    host.ops.filter((op) => op.op === "import" || op.op === "signIn").length,
    0,
  );
});
