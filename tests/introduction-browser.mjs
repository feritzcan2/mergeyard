// Optional browser exercise for the first start: the setup, the conversation
// that the agent begins, and the app that opens around the first workflow.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/payments";
const opening = readFileSync("src/assistant/opening.txt", "utf8").trimEnd();
const pull = (number, title) => ({
  number,
  title,
  state: "open",
  draft: false,
  labels: [],
  user: { login: "alice", id: 1 },
  head: { ref: "f" + number, sha: "a".repeat(40), repo: { full_name: repo } },
  base: { ref: "main", sha: "b".repeat(40), repo: { full_name: repo } },
});
const review = (more = []) => ({
  kind: "workflow",
  flow: {
    entry: "review",
    steps: [
      {
        id: "review",
        name: "Code review",
        type: "read",
        actor: "Code reviewer",
        instructions: "Review the change.",
        publish: true,
        yes: more[0]?.id ?? null,
        no: null,
      },
      ...more,
    ],
  },
});

async function open(t, size = { width: 1280, height: 860 }) {
  const api = await assistantServer(t);
  await api.call("agents", {
    version: 0,
    name: "Code reviewer",
    agent: { model: "default", expertise: "Review carefully" },
  });
  api.pulls.push(pull(12, "Round prices up"), pull(14, "Retry payments"));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: size });
  const [name, value] = api.cookie.split("=");
  await context.addCookies([
    { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  t.after(() => assert.deepEqual(issues, []));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const heading = (name) => page.getByRole("heading", { name, exact: true });
  const menu = page.getByRole("navigation", { name: "Server" });
  const shot = (name) => page.screenshot({ path: `target/first-${name}.png` });
  /** The wizard up to the point where the agent takes over. */
  const setUp = async () => {
    await page.goto(api.origin);
    await heading("Set up your first project").waitFor();
    assert.equal(await menu.count(), 0);
    await shot("wizard-" + size.width);
    await page.getByLabel("Project name").fill("Payments");
    await page.getByLabel("Git repository").fill(repo);
    await button("Create project").click();
    // The only computer is connected, so there is nothing to choose there.
    await heading("Choose the default agent").waitFor();
    assert.equal(await menu.count(), 0);
    await button("Save agent").click();
  };
  const wide = () =>
    page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  return { ...api, page, button, heading, menu, shot, setUp, wide };
}

test("First start — the agent begins, builds a workflow with the person, and the app opens", async (t) => {
  const api = await open(t);
  const { page, button, heading, menu, shot } = api;
  let answer;
  const held = new Promise((done) => (answer = done));
  api.responses.set(opening, () => held);
  api.computer.events = () => [
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "gh pr list --limit 20" },
          },
        ],
      },
    },
  ];
  await api.setUp();
  await heading("Getting to know Payments").waitFor();
  assert.match(page.url(), /projects\/org%2Fpayments\/workflow$/);
  await page.getByText("gh pr list --limit 20").waitFor();
  assert.equal(await menu.count(), 0);
  assert.equal(await page.getByLabel("Message", { exact: true }).count(), 0);
  await shot("begins");
  answer({
    reply:
      "Payments is a Rust service with a React page. Two pull requests are open. CI runs the tests, but **nobody reviews `main`** today.\n\nI would start with a review of every pull request. Does that fit?",
    offer: ["Yes, review every pull request", "Only pull requests to main"],
  });
  await page.getByText("Does that fit?").waitFor();
  assert.equal(await page.locator(".paLine strong code").innerText(), "main");
  // Nobody has to take one of the suggested answers.
  await button("Write my own answer").click();
  const own = page.getByPlaceholder("Write your own answer…");
  assert(await own.evaluate((e) => document.activeElement === e));
  await shot("question");
  // A long conversation scrolls at the edge of the window, above a field that
  // lines up with its text.
  await page.setViewportSize({ width: 1280, height: 420 });
  const [bar, text, input] = await page.evaluate(() => {
    const box = (s) => document.querySelector(s).getBoundingClientRect();
    return [box(".paLog").right, box(".paLine"), box(".paBox")];
  });
  assert.equal(bar, 1280);
  assert(Math.abs(text.left - input.left) < 1, `${text.left} ${input.left}`);
  assert(Math.abs(text.right - input.right) < 1);
  await shot("scrolls");
  await page.setViewportSize({ width: 1280, height: 860 });

  // The answer is one press. The plan then fills the canvas.
  api.suggest(
    "Yes, review every pull request",
    review(),
    "With the next pull request, an agent reads the change and posts its review.",
  );
  const planned = api.responses.get("Yes, review every pull request");
  planned.offer = ["Add a security review"];
  await button("Yes, review every pull request").click();
  const draft = page.getByRole("region", {
    name: "Workflow draft for " + repo,
  });
  await draft.waitFor();
  await page.getByText(/posts its review\.$/).waitFor();
  assert.equal(await menu.count(), 0);
  await page.waitForTimeout(400);
  await page.getByText("You can change it first:").waitFor();
  await shot("plan");

  // It can still be changed in words.
  api.responses.set("Ask me at the end", {
    reply: "Now it asks you once the review is done.",
    actions: [
      {
        kind: "addStep",
        after: "review",
        branch: "yes",
        step: {
          id: "gate",
          name: "Merge it?",
          type: "approval",
          instructions: "May this be merged?",
        },
      },
    ],
  });
  const field = page.getByLabel("Message", { exact: true });
  await field.fill("Ask me at the end");
  await field.press("Enter");
  await draft.getByText("Merge it?").first().waitFor();

  // Reloading continues here.
  await page.goto("about:blank");
  await page.goto(api.origin);
  await draft.waitFor();
  assert.equal(await menu.count(), 0);
  await page.getByText("Does that fit?").waitFor();
  assert.equal(api.requests.length, 3);

  await page.getByText(/^Automation starts with this first/).waitFor();
  await button("Save workflow").click();

  // The whole app opens around the workflow, and offers a look at a result.
  await menu.waitFor();
  const sample = page.getByRole("group", { name: "Try the workflow" });
  await sample.waitFor();
  await shot("saved");
  await sample.getByRole("button", { name: "Choose a pull request" }).click();
  const test = page.getByRole("dialog", { name: "Test Code review" });
  await test.getByRole("button", { name: /#12 Round prices up/ }).click();
  await shot("test");
  await test.getByRole("button", { name: "Start test" }).click();
  // It is followed on the map, where its card shines.
  await sample.getByText("Your first agent is at work").waitFor();
  await page.locator(".line-card.shines").waitFor();
  await page.evaluate(() => {
    for (const a of document.querySelector(".shines").getAnimations()) {
      a.pause();
      a.currentTime = 1200;
    }
  });
  await shot("shines");
  // This one cannot finish here. That is said, and not celebrated.
  await sample.getByText("The test stopped without a result").waitFor();
  assert.equal(await page.locator(".shines, .shone").count(), 0);
  await sample.getByRole("button", { name: "See what happened" }).click();
  await page.waitForURL(/#\/runs\/local\/\d+/);
  const [run] = (await api.snapshot()).runs;
  assert.deepEqual([run.number, run.step, run.automatic], [12, "review", 0]);
  await menu.waitFor();
  await shot("run");
  // The map shows the test on its step, but not as a change that went through.
  await button("Workflow").click();
  const tested = page.getByRole("button", { name: /^Test · PR #12 · / });
  await tested.waitFor();
  await page.getByText("0 changes").waitFor();
  await shot("tested");
  await tested.click();
  await page.waitForURL(/#\/runs\/local\/\d+/);
});

test("First start — it can be stopped, begun again and left", async (t) => {
  const api = await open(t);
  const { page, button, heading, menu, shot } = api;
  api.responses.set(opening, () => new Promise(() => {}));
  await api.setUp();
  await heading("Getting to know Payments").waitFor();
  await button("Stop").click();
  await button("Let the agent begin").waitFor();
  await page.getByLabel("Message", { exact: true }).waitFor();
  await shot("stopped");
  // There is a way out only when the agent cannot work.
  assert.equal(await button("Continue without the agent").count(), 0);
  api.responses.set(opening, 503);
  await button("Let the agent begin").click();
  await page.getByRole("alert").waitFor();
  await button("Continue without the agent").waitFor();
  await shot("failed");
  api.responses.set(opening, { reply: "Shall I begin with a review?" });
  await button("Let the agent begin").click();
  await page.getByText("Shall I begin with a review?").waitFor();
  assert.equal(await button("Let the agent begin").count(), 0);

  assert.equal(await button("Continue without the agent").count(), 0);
  api.responses.set("Yes", 503);
  await page.getByLabel("Message", { exact: true }).fill("Yes");
  await button("Send").click();
  await button("Continue without the agent").click();
  await menu.waitFor();
  await heading("No workflow yet").waitFor();
  await page.getByText("Or start from a template").waitFor();
  await shot("left");
  // It stays that way.
  await page.goto("about:blank");
  await page.goto(api.origin);
  await menu.waitFor();
  assert.equal((await api.snapshot()).projects[0].introducing, 0);
});

test("First start — the setup can be skipped before there is a project", async (t) => {
  const api = await open(t);
  const { page, button, heading, menu } = api;
  await page.goto(api.origin);
  await heading("Set up your first project").waitFor();
  await button("Skip for now").click();
  await menu.waitFor();
  await heading("Set up your first project").waitFor();
  await page.getByLabel("Project name").fill("Payments");
  await page.getByLabel("Git repository").fill(repo);
  let answer;
  const held = new Promise((done) => (answer = done));
  api.responses.set(opening, () => held);
  await button("Create project").click();
  await button("Save agent").click();
  // The menu does not go away again. The agent still begins, beside the page,
  // and goes on while the person looks at another one.
  await heading("No workflow yet").waitFor();
  await button("Stop").waitFor();
  await button("Runs").click();
  await heading("Payments / Runs").waitFor();
  answer({ reply: "Shall I begin with a review?" });
  await page.getByText("Shall I begin with a review?").waitFor();
  await button("Workflow").click();
  await heading("No workflow yet").waitFor();
  assert.equal(api.requests.length, 1);
  assert.equal(await menu.count(), 1);
});

test("First start — on a phone the conversation and the map take turns", async (t) => {
  const api = await open(t, { width: 390, height: 780 });
  const { page, button, menu, shot, wide } = api;
  api.responses.set(opening, {
    reply: "Shall I review every pull request?",
    offer: ["Yes"],
  });
  api.suggest("Yes", review(), "An agent reviews each pull request.");
  await api.setUp();
  await page.getByText("Shall I review every pull request?").waitFor();
  assert((await wide()) <= 0);
  await shot("phone-question");
  api.responses.set("Only on Mondays", {
    reply: "Then daily?",
    offer: ["Yes"],
  });
  const own = page.getByPlaceholder("Write your own answer…");
  await own.fill("Only on Mondays");
  await own.press("Enter");
  await page.getByText("Then daily?").waitFor();
  await button("Yes").click();
  await page.getByText("An agent reviews each pull request.").waitFor();
  await shot("phone-plan");
  await button("View draft").click();
  await page.getByRole("region", { name: /^Workflow draft/ }).waitFor();
  assert((await wide()) <= 0);
  await page.waitForTimeout(400);
  await shot("phone-map");
  await button("Save workflow").click();
  await page.getByRole("group", { name: "Try the workflow" }).waitFor();
  await shot("phone-saved");
  await button("Menu").click();
  await menu.waitFor();
});

test("First start — the setup says whether the agent is signed in, and signs it in", async (t) => {
  const { origin, page, button, heading, computer } = await open(t);
  let account = {};
  const box = {
    id: "container",
    name: "Container",
    about: "Apart",
    agents: true,
    fields: [],
  };
  const reply = (more) => ({
    code: 0,
    out: "{}",
    place: { way: "Local folder", folder: "~/work" },
    ...more,
  });
  const program = () => [{ id: "claude", version: "1", ...account }];
  computer.check = () => reply({ agents: program() });
  const says = (text) => page.getByRole("status").getByText(text).waitFor();
  const signIn = page.getByRole("button", { name: /^Sign in to Claude Code/ });
  computer.disconnect();
  await page.goto(origin);
  await page.getByLabel("Project name").fill("Payments");
  await page.getByLabel("Git repository").fill(repo);
  await button("Create project").click();
  await heading("Choose the default agent").waitFor();
  // An earlier program does not say it.
  await says(/^MergeYard does not know yet whether Claude Code is signed in/);
  assert.equal(await signIn.count(), 1);
  account = { signedOut: true };
  await says("Claude Code is not signed in on Desk, so its work fails there.");
  await page.screenshot({ path: "target/setup-signed-out.png" });
  // The computer is asked again as soon as the sign-in worked.
  await signIn.click();
  account = { signedIn: true };
  await button("Claude subscription").click();
  await says("Claude Code is signed in on Desk.");
  assert.equal(await signIn.count(), 0);
  await page.screenshot({ path: "target/setup-signed-in.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({ path: "target/setup-signed-in-390.png" });
  // The other program is missing there.
  await page.locator("select[name=provider]").selectOption("codex");
  await says(/^Codex was not found on Desk\./);
  await page.locator("select[name=provider]").selectOption("claude");
  // Containers have a sign-in of their own, which only a test looks at.
  computer.check = () => reply({ agents: [], ways: [box] });
  computer.try = () => ({ code: 0, out: "Works", agents: program() });
  computer.disconnect();
  await says(/^MergeYard does not know yet .* on Desk \(container\)\.$/);
  await signIn.click();
  await button("Claude subscription").click();
  await says("Claude Code is signed in on Desk (container).");
});

test("First start — a missing agent is installed and signed in, and then begins", async (t) => {
  const api = await open(t);
  const { page, button, heading, computer } = api;
  let agents = [];
  computer.check = () => ({
    code: 0,
    out: "{}",
    place: { way: "Local folder", folder: "~/work" },
    agents,
  });
  computer.disconnect();
  api.responses.set(opening, { reply: "Shall I begin with a review?" });
  await page.goto(api.origin);
  await page.getByLabel("Project name").fill("Payments");
  await page.getByLabel("Git repository").fill(repo);
  await button("Create project").click();
  await page.getByText(/^Claude Code was not found on Desk\./).waitFor();
  await page.screenshot({ path: "target/setup-install.png" });
  await button("Save agent").click();
  await heading("One more step before the agent can begin").waitFor();
  await button("Continue without the agent").waitFor();
  assert.equal(await page.getByLabel("Message", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.screenshot({ path: "target/first-install.png" });
  await page.setViewportSize({ width: 390, height: 820 });
  assert((await api.wide()) <= 0);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page
    .getByRole("button", { name: "Install Claude Code on Desk" })
    .click();
  agents = [{ id: "claude", version: "1", signedOut: true }];
  const signIn = page.getByRole("button", { name: /^Sign in to Claude Code/ });
  await signIn.waitFor();
  assert(computer.ops.some((o) => o.op === "install" && o.agent === "claude"));
  await page.screenshot({ path: "target/first-sign-in.png" });
  await signIn.click();
  agents = [{ id: "claude", version: "1", signedIn: true }];
  await button("Claude subscription").click();
  // Nobody has to ask for it.
  await page.getByText("Shall I begin with a review?").waitFor();
  await page.getByLabel("Message", { exact: true }).waitFor();
});

test("First start — GitHub CLI is offered only where jobs of a GitHub project lack it", async (t) => {
  const api = await open(t);
  const { page, button, heading, computer } = api;
  const folder = { id: "folder", name: "Local folder", about: "", fields: [] };
  const box = { ...folder, id: "container", name: "Container", agents: true };
  let ways = [{ ...folder, agents: false, lacksGh: true }, box];
  computer.check = () => ({
    code: 0,
    out: "{}",
    place: { way: "Local folder", folder: "~/work" },
    agents: [{ id: "claude", version: "1", signedIn: true }],
    ways,
  });
  computer.disconnect();
  api.responses.set(opening, { reply: "Shall I begin with a review?" });
  await page.goto(api.origin);
  await page.getByLabel("Project name").fill("Payments");
  await page.getByLabel("Git repository").fill(repo);
  await button("Create project").click();
  const hint = page.getByRole("group", {
    name: "GitHub CLI on Desk",
    exact: true,
  });
  await hint.waitFor();
  // It is optional, so the way on stays the main one.
  assert(await button("Save agent").isEnabled());
  assert.equal(await page.locator("button.primary").count(), 1);
  await page.screenshot({ path: "target/setup-gh.png" });

  // A project that is not on GitHub has no use for it, and neither has one
  // whose jobs run in containers.
  const change = async (project) => {
    await page.unroute("**/api/v1/snapshot");
    await page.route("**/api/v1/snapshot", async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      Object.assign(json.projects[0], project);
      await route.fulfill({ response, json });
    });
    await page.reload();
    await heading("Choose the default agent").waitFor();
  };
  const source = { url: "https://git.example/a.git", username: null };
  const choice = JSON.stringify({ way: "container", settings: {} });
  for (const project of [{ source, computer: "desk" }, { choice }]) {
    await change(project);
    assert.equal(await hint.count(), 0);
  }
  await change({});
  await hint.waitFor();

  await button("Save agent").click();
  await page.getByText("Shall I begin with a review?").waitFor();
  await page.goto(api.origin + "/#/computers");
  await page.reload();
  await hint.waitFor();
  await page.screenshot({ path: "target/computers-gh.png" });
  ways = [{ ...folder, agents: false }, box];
  await hint
    .getByRole("button", { name: "Install GitHub CLI on Desk" })
    .click();
  await hint.waitFor({ state: "detached" });
  assert(computer.ops.some((o) => o.op === "install" && o.agent === "gh"));
});
