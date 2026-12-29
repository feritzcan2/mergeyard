// The steps on a project's Runtime page, until its jobs can run.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

const repo = "org/ledger";
const field = (id, name, more) => ({
  id,
  name,
  about: "",
  kind: "text",
  example: "",
  ...more,
});
const folder = {
  id: "folder",
  name: "Local folder",
  title: "Directly on the computer",
  about: "Jobs run with the account of this computer's user.",
  agents: false,
  outside: true,
  fields: [],
};
const box = {
  id: "box",
  name: "Container",
  title: "Containers",
  recommended: true,
  about: "Each job runs in a container of its own. It is thrown away.",
  agents: true,
  fields: [
    field("image", "Image", { example: "ubuntu:24.04" }),
    field("setup", "Setup script", { kind: "lines" }),
    field("docker", "Jobs can use Docker", { kind: "switch", on: true }),
  ],
};
const claude = (more) => ({ id: "claude", version: "2", ...more });
const signedIn = claude({ signedIn: true });
const signedOut = claude({ signedOut: true });

async function open(t, { choice, tried, ways = [folder, box], agents } = {}) {
  const api = await server(t, {}, true);
  const { computer } = api;
  const state = { ways, agents: agents ?? [signedIn] };
  computer.check = () => ({ code: 0, out: "{}", ...state });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const call = async (path, body) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    assert(res.ok, `${path}: ${await res.text()}`);
  };
  await call("projects/setup", { name: "Ledger", repo });
  // Assistant does not begin by itself.
  await call("projects/leave-introduction", { repo });
  const sql = (text) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      text,
    ]);
  const text = (value) =>
    value ? `'${JSON.stringify(value).replaceAll("'", "''")}'` : "NULL";
  const set = ({ choice, tried }) =>
    sql(
      `INSERT OR REPLACE INTO project_ways(repo,choice,tried) VALUES('${repo}',${text(choice)},${text(tried)})`,
    );
  if (choice || tried) set({ choice, tried });
  computer.disconnect();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
  });
  const [name, value] = cookie.split("=");
  await context.addCookies([
    { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(
    `${api.origin}/#/runtime?project=${encodeURIComponent(repo)}`,
  );
  const main = page.locator(".projectSettings");
  await main.getByRole("radiogroup", { name: /^Way to run/ }).waitFor();
  return {
    api,
    call,
    computer,
    main,
    page,
    set,
    sql,
    state,
    now: main.locator('[aria-current="step"]'),
    button: (name) => main.getByRole("button", { name, exact: true }),
    talk: page.getByRole("region", { name: "Assistant for " + repo }),
    primary: () => main.locator("button.primary").count(),
    shot: (name) =>
      process.env.SHOTS &&
      page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }),
  };
}
const inBox = (settings = {}) => ({ way: "box", settings });
const passed = (more) => ({
  state: "passed",
  detail: "git version 2.43.0",
  id: "test-1",
  agents: [signedIn],
  ...more,
});

test("browser — the Runtime page stops Assistant and starts it only once", async (t) => {
  const { page, now, button, talk, primary, shot } = await open(t, {
    ways: [box],
    tried: passed(),
  });
  // A test alone does not say what the project needs.
  await now.getByText("Find out what Ledger needs").waitFor();
  assert.equal(await primary(), 1);
  await shot("first-state");
  const chat = `**/api/v1/projects/${repo}/assistant`;
  const asked = [];
  const stopped = [];
  await page.route(chat, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    asked.push(route.request().postDataJSON());
    // It never answers.
  });
  page.on("request", (r) => {
    if (r.url().endsWith("/assistant/stop")) stopped.push(r.postDataJSON());
  });
  await button("Start with Assistant").click();
  await page.getByRole("button", { name: "Close assistant" }).click();
  await now.getByText("Assistant is working").waitFor();
  await now.getByText("This can take a while.").waitFor();
  // The sidebar says so on every page, and leads to the conversation.
  const entry = page
    .getByRole("navigation", { name: "Project" })
    .getByRole("button", { name: /^Assistant\s*Working/ });
  await entry.click();
  await page.getByRole("button", { name: "Close assistant" }).click();
  await now.getByText("Find out what Ledger needs").waitFor();
  await button("Show conversation").waitFor();
  assert.equal(await button("Start with Assistant").count(), 0);
  assert.equal(await primary(), 0);
  await shot("assistant-working");
  await button("Stop").click();
  await button("Start with Assistant").waitFor();
  assert.equal(asked.length, 1);
  assert.match(asked[0].message, /^Set up how the jobs/);
  // The same as in the conversation: the server hears of it, and the message
  // comes back.
  assert.deepEqual(stopped, [{ turn: asked[0].turn }]);
  await talk.getByText("Stopped.").waitFor({ state: "attached" });
  assert.equal(await talk.getByRole("textbox").inputValue(), asked[0].message);
});

test("browser — the page is not ready while Assistant goes on after the test", async (t) => {
  const { page, main, now, button, talk, shot } = await open(t, {
    choice: inBox({ image: "debian:13" }),
    tried: passed(),
  });
  await main.getByText("Ready.").waitFor();
  assert.equal(await now.count(), 0);
  await shot("all-done");
  await page.route(`**/api/v1/projects/${repo}/assistant`, (route) =>
    route.request().method() === "POST" ? undefined : route.continue(),
  );
  await talk.getByRole("textbox").fill("Build it");
  await talk.getByRole("textbox").press("Enter");
  await page.getByRole("button", { name: "Close assistant" }).click();
  await now.getByText("Assistant works for Ledger").waitFor();
  assert.equal(await main.getByText("Ready.").count(), 0);
  assert.equal(await button("Let Assistant check it").count(), 0);
  await shot("assistant-goes-on");
  await button("Stop").click();
  await main.getByText("Ready.").waitFor();
  assert(await button("Test again").isEnabled());
});

test("browser — a failed test counts no more once the computer lost its problem", async (t) => {
  const problem = "Docker does not run. Start it there.";
  const it = await open(t, {
    choice: inBox({ image: "debian:13" }),
    ways: [folder, { ...box, problem }],
  });
  const { computer, main, now, button, primary, state, shot } = it;
  await now.getByText(problem).waitFor();
  assert.equal(await button("Test again").count(), 0);
  await shot("way-has-a-problem");
  computer.try = () => ({ code: 1, out: "Docker does not run." });
  await it.call("projects/way/test", { repo });
  await main.getByText("Details of the last test").waitFor();
  await now.getByText(problem).waitFor();
  // The computer says by itself that it works now.
  state.ways = [folder, box];
  computer.disconnect();
  await now.getByText(/^The last test failed because of a problem/).waitFor();
  assert.equal(await button("Let Assistant solve it").count(), 0);
  assert.equal(await primary(), 1);
  await shot("problem-solved");
  computer.try = () => ({ code: 0, out: "Fine", agents: [signedOut] });
  await main.locator("button.primary", { hasText: "Test again" }).click();
  await now.getByText("Sign in to Claude Code").waitFor();
  assert.equal(await main.getByText("Ready.").count(), 0);
  await shot("needs-sign-in");
  // This one is about the settings, so Assistant is the way on.
  computer.try = () => ({ code: 1, out: "There is no such image." });
  await it.call("projects/way/test", { repo });
  await now.getByText("The test failed. There is no such image.").waitFor();
  await button("Let Assistant solve it").waitFor();
  await shot("failed-test");
});

test("browser — an agent that the project does not use is no step", async (t) => {
  const codex = { id: "codex", version: "1", signedOut: true };
  const { main, page, now, shot } = await open(t, {
    choice: inBox({ image: "debian:13" }),
    tried: passed({ agents: [signedIn, codex] }),
  });
  await main.getByText("Ready.").waitFor();
  assert.equal(await main.getByText(/^Codex is not/).isVisible(), false);
  await main.locator("summary", { hasText: "Settings" }).click();
  await main.getByText(/^Codex is not signed in there/).waitFor();
  await main.getByRole("button", { name: /^Sign in to Codex/ }).waitFor();
  assert.equal(await now.count(), 0);
  await shot("settings-open");
  await page.setViewportSize({ width: 390, height: 900 });
  await shot("narrow-settings");
});

test("browser — jobs in a folder need few steps, also in a narrow window", async (t) => {
  const { computer, main, page, now, state, button, shot } = await open(t, {
    agents: [signedOut],
  });
  await now.getByText("Sign in to Claude Code").waitFor();
  assert.equal(await main.locator(".waySteps > li").count(), 2);
  await shot("local-needs-sign-in");
  await page.setViewportSize({ width: 390, height: 860 });
  await shot("narrow-steps");
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth <= innerWidth,
  );
  assert(wide);
  await page.setViewportSize({ width: 1280, height: 860 });
  state.agents = [signedIn];
  computer.disconnect();
  await main.getByText("Ready.").waitFor();
  await shot("local-ready");
  // Another way is only looked at. The keyboard reaches the next step.
  await main.getByRole("radio", { name: /^Containers/ }).check();
  await button("Start with Assistant").focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement.textContent),
    "Settings",
  );
});

test("browser — a sign-in that is missing in a container is offered in the conversation", async (t) => {
  const it = await open(t, {
    choice: inBox({ image: "debian:13" }),
    tried: passed(),
  });
  const { computer, now, page, talk, main, shot } = it;
  await main.getByText("Ready.").waitFor();
  computer.signedOut = true;
  computer.advice = "Sign in under Runtime of this project.";
  await talk.getByRole("textbox").fill("Build it");
  await talk.getByRole("textbox").press("Enter");
  // Text and advice are two sentences, and the place is the container.
  await talk
    .getByText(
      "Claude Code could not finish on Desk (container). Not logged in · Please run /login. Sign in under Runtime of this project.",
    )
    // It looks for the code first, which this computer does not have.
    .waitFor({ timeout: 30000 });
  await talk
    .getByRole("button", {
      name: "Sign in to Claude Code on Desk (container)",
    })
    .waitFor();
  await shot("sign-in-in-conversation");
  await page.getByRole("button", { name: "Close assistant" }).click();
  await now.getByText("Sign in to Claude Code").waitFor();
});

test("browser — a sign-in goes to the container also while its settings are edited", async (t) => {
  const { computer, main, now, page } = await open(t, {
    choice: inBox({ image: "debian:13" }),
    tried: passed({ agents: [signedOut] }),
  });
  await now.getByText("Sign in to Claude Code").waitFor();
  await main.locator("summary", { hasText: "Settings" }).click();
  await main.getByLabel("Image", { exact: true }).fill("debian:12");
  await now.locator("button.primary").click();
  await page.getByRole("button", { name: "Claude subscription" }).click();
  for (let i = 0; !computer.ops.some((o) => o.op === "signIn"); i++) {
    assert(i < 100, "No sign-in");
    await page.waitForTimeout(50);
  }
  assert.equal(computer.ops.find((o) => o.op === "signIn").choice?.way, "box");
});

test("browser — only a step that runs an agent needs its sign-in", async (t) => {
  const codex = { id: "codex", version: "1", signedIn: true };
  const { main, now, page, sql } = await open(t, {
    agents: [signedOut, codex],
  });
  const steps = (...types) => {
    const steps = types.map((type, i) => ({ id: "s" + i, type }));
    sql(
      `INSERT INTO workflows(repo,version,body) SELECT '${repo}',coalesce(max(version),0)+1,'${JSON.stringify({ steps })}' FROM workflows WHERE repo='${repo}'`,
    );
  };
  sql(`INSERT INTO assistant_agent VALUES(1,'{"provider":"codex"}')`);
  steps("command");
  await page.reload();
  await main.getByText("Ready.").waitFor();
  steps("define", "command");
  await page.reload();
  await now.getByText("Sign in to Claude Code").waitFor();
});

test("browser — an already signed-in container can import a replacement login", async (t) => {
  const { computer, main, page } = await open(t, {
    choice: inBox({ image: "debian:13" }),
    tried: passed(),
  });
  await main.locator("summary", { hasText: "Settings" }).click();
  await main
    .getByRole("button", {
      name: "Change sign-in for Claude Code on Desk (container)",
    })
    .click();
  await page.getByRole("button", { name: "Use a setup token" }).click();
  await page
    .getByLabel("Subscription token", { exact: true })
    .fill("runtime-test-token");
  await page
    .getByRole("button", { name: "Import sign-in", exact: true })
    .click();
  for (let i = 0; !computer.ops.some((o) => o.op === "import"); i++) {
    assert(i < 100, "No import");
    await page.waitForTimeout(50);
  }
  const operation = computer.ops.find((o) => o.op === "import");
  assert.equal(operation.choice?.way, "box");
  assert.equal(operation.credential, "runtime-test-token");
});

test("browser — a borrowed computer account is ready without another sign-in", async (t) => {
  const { main, computer } = await open(t, {
    choice: inBox(),
    tried: passed({
      agents: [claude({ signedIn: true, computerAccount: true })],
    }),
  });
  await main.getByText("Ready.").waitFor();
  assert.equal(
    await main.getByRole("button", { name: /^Sign in to Claude/ }).count(),
    0,
  );
  assert.equal(computer.ops.filter((op) => op.op === "signIn").length, 0);
  await main.locator("summary", { hasText: "Settings" }).click();
  await main
    .getByText("Claude Code uses this computer’s account.", { exact: true })
    .waitFor();
  await main
    .getByRole("button", { name: /^Change sign-in for Claude/ })
    .waitFor();
});
