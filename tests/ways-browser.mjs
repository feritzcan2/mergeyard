import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { server } from "./fixture.mjs";

const ways = [
  {
    id: "folder",
    name: "Local folder",
    title: "Directly on the computer",
    about: "Jobs run with the account of this computer's user.",
    agents: false,
    fields: [],
  },
  {
    id: "container",
    name: "Container",
    title: "Containers",
    recommended: true,
    about: "Each job runs in a container of its own.",
    agents: true,
    sign: "docker",
    fields: [
      {
        id: "image",
        name: "Image",
        about: "Based on Debian or Ubuntu, with the tools of this project.",
        kind: "text",
        example: "ubuntu:24.04",
      },
      {
        id: "memory",
        name: "Memory in GB",
        about: "For each job.",
        kind: "text",
        example: "No limit",
      },
      {
        id: "keep",
        name: "Keep build output",
        about: "The next job goes on with it.",
        kind: "switch",
        example: "",
        clear: "Delete kept files",
      },
      {
        id: "branches",
        name: "Base branches",
        about: "Empty means every branch.",
        kind: "text",
        example: "All branches",
        when: "keep",
      },
      {
        id: "docker",
        name: "Jobs can use Docker",
        about: "Each job gets a Docker of its own in its container.",
        kind: "switch",
        example: "",
      },
      {
        id: "clean-up",
        name: "Clean up by itself",
        about: "What no job uses any more goes.",
        kind: "switch",
        example: "",
        on: true,
      },
    ],
  },
];

test("browser — a project's jobs move into containers on the page alone", async (t) => {
  const api = await server(t, {}, true);
  const { computer } = api;
  computer.check = () => ({
    code: 0,
    out: "{}",
    agents: [{ id: "claude", version: "1" }],
    ways,
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  await api.post(
    "/api/v1/projects/setup",
    { name: "Ledger", repo: "org/ledger" },
    cookie,
  );
  computer.disconnect();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1100 },
  });
  const [name, value] = cookie.split("=");
  await context.addCookies([
    { url: api.origin, name, value, httpOnly: true, sameSite: "Strict" },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const main = page.locator(".projectSettings");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const shot = (name) =>
    process.env.SHOTS &&
    page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
  // Until the computer has said what it can do, its cards are there and load.
  await page.route("**/api/v1/snapshot", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const c of json.computers) c.way = c.ways = null;
    await route.fulfill({ response, json });
  });
  await page.goto(api.origin + "/#/runtime?project=org%2Fledger");
  await page.getByLabel("Loading how Desk can run jobs").waitFor();
  await shot("waiting");
  await page.unroute("**/api/v1/snapshot");
  await page.reload();
  const way = page.getByRole("radiogroup", {
    name: "Way to run jobs of org/ledger",
  });
  await way.waitFor();
  assert(
    await way
      .getByRole("radio", { name: /^Directly on the computer/ })
      .isChecked(),
  );
  assert.equal(await way.getByText("Recommended").count(), 1);
  await shot("ways");
  const save = page.getByRole("button", { name: "Save and test" });
  assert.equal(await save.count(), 0);

  await way.getByRole("radio", { name: /^Containers Recommended/ }).check();
  // Assistant is the first choice as long as nothing was set up, and the
  // fields are one press away.
  const next = main.locator('[aria-current="step"]');
  const primary = main.locator("button.primary");
  const settings = main.locator("summary", { hasText: "Settings" });
  await next.getByText("Find out what Ledger needs").waitFor();
  assert.equal(await page.getByLabel("Image").isVisible(), false);
  assert.equal(await save.count(), 0);
  assert.equal(await primary.count(), 1);
  await shot("assistant");
  let asked;
  const chat = "**/api/v1/projects/org/ledger/assistant";
  let answer;
  await page.route(chat, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    asked = route.request().postDataJSON();
    await new Promise((r) => (answer = r));
    return route.fulfill({ json: { reply: "It needs Node 22.", thread: "t" } });
  });
  const begin = page.getByRole("button", { name: "Start with Assistant" });
  await begin.click();
  // The page says so as well, and nobody can start it twice.
  await page.getByText("Assistant is working").waitFor();
  assert.equal(await begin.count(), 0);
  await page.getByRole("button", { name: "Close assistant" }).click();
  await shot("working");
  await page.getByRole("button", { name: "Show conversation" }).click();
  answer();
  const talk = page.getByRole("region", { name: "Assistant for org/ledger" });
  await talk.getByText("It needs Node 22.").waitFor();
  await begin.waitFor();
  assert.match(
    asked.message,
    /^Set up how the jobs.*“Containers” \(container\)/,
  );
  await page.unroute(chat);
  await page.getByRole("button", { name: "Close assistant" }).click();
  await settings.click();
  await page.getByLabel("Image").fill("example.com/sdk:10");
  // Closing it loses nothing, and the page says what is left to do.
  await settings.click();
  await next.getByText("Your settings are not saved yet.").waitFor();
  await save.waitFor();
  assert.equal(await primary.count(), 1);
  await settings.click();
  assert.equal(
    await page.getByLabel("Image").inputValue(),
    "example.com/sdk:10",
  );
  await page.getByLabel("Jobs can use Docker").check();
  // This one starts on.
  const tidy = page.getByLabel("Clean up by itself");
  assert(await tidy.isChecked());
  await tidy.uncheck();
  // What belongs to a switch shows with it and keeps its text.
  const kept = page.getByLabel("Keep build output");
  const branches = page.getByLabel("Base branches");
  const clear = page.getByRole("button", { name: "Delete kept files" });
  assert.equal(await branches.count(), 0);
  await kept.check();
  await branches.fill("main, release/*");
  await kept.uncheck();
  await branches.waitFor({ state: "detached" });
  await kept.check();
  assert.equal(await branches.inputValue(), "main, release/*");
  // Nothing was kept before the switch is saved.
  assert.equal(await clear.count(), 0);
  await shot("draft");
  let finish;
  computer.try = async (input, line) => {
    line("Looking for the image");
    line("Building the image, step 3 of 10");
    line("\tGet:1 packages");
    await new Promise((r) => (finish = r));
    line("\tGet:2 packages");
    await new Promise((r) => (finish = r));
    const agents = [{ id: "claude", version: "2", signedOut: true }];
    return { code: 0, out: "git version 2.43.0", agents };
  };
  await save.click();
  await page.getByText("Testing: Building the image, step 3 of 10…").waitFor();
  assert.equal(await save.count(), 0);
  // Every step is there, and the output of the one that still runs.
  const steps = page.locator(".testSteps");
  await steps.getByText("The settings changed.").waitFor();
  await steps.getByText("Looking for the image").waitFor();
  await steps.getByText(/^Running · /).waitFor();
  await page.waitForTimeout(1100);
  finish();
  await steps.getByText("Get:2 packages").waitFor();
  await shot("testing");
  finish();
  // It passed, but the agent of the project cannot work there yet.
  await next.getByText("Sign in to Claude Code").waitFor();
  assert.equal(await main.getByText("Ready.").count(), 0);
  assert.equal(await primary.count(), 1);
  // It asks before it deletes, and says what the computer did.
  let agree = false;
  page.on("dialog", (d) => (agree ? d.accept() : d.dismiss()));
  const cleared = () => computer.ops.filter((o) => o.op === "clear");
  await clear.click();
  assert.equal(cleared().length, 0);
  agree = true;
  await clear.click();
  await main.getByText("Deleted 2 folders.").waitFor();
  assert.partialDeepStrictEqual(cleared(), [
    { repo: "org/ledger", way: "container", field: "keep" },
  ]);
  await shot("cleared");
  await steps.getByText(/^Running · /).waitFor({ state: "detached" });
  await steps.locator("summary", { hasText: "Details of the last" }).click();
  await steps.getByText("git version 2.43.0").waitFor();
  await steps.getByText("Building the image, step 3 of 10").click();
  await steps.getByText("Get:1 packages").waitFor();
  const tried = computer.ops.findLast((o) => o.op === "try");
  assert.deepEqual(tried.choice, {
    way: "container",
    settings: {
      image: "example.com/sdk:10",
      "clean-up": "off",
      docker: "on",
      keep: "on",
      branches: "main, release/*",
    },
  });
  // The sign-in goes to where the jobs run.
  await page.getByRole("button", { name: /^Sign in to Claude Code/ }).click();
  await shot("passed");
  // It tries the way again by itself once somebody is signed in.
  computer.try = () => ({
    code: 0,
    out: "Signed in now",
    agents: [{ id: "claude", version: "2", signedIn: true }],
  });
  await page.getByRole("button", { name: "Claude subscription" }).click();
  for (let i = 0; !computer.ops.some((o) => o.op === "signIn"); i++) {
    assert(i < 100, "No sign-in");
    await page.waitForTimeout(50);
  }
  const signIn = computer.ops.find((o) => o.op === "signIn");
  assert.equal(signIn.choice.way, "container");
  // Nothing is left to do, and Assistant stays within reach.
  await main.getByText("Ready.").waitFor();
  await main.getByRole("button", { name: "Let Assistant check it" }).waitFor();
  assert.equal(await next.count(), 0);
  assert.equal(await primary.count(), 0);
  // It stays as the person left it.
  await steps.getByText("Signed in now").waitFor();
  await steps.getByText("An agent was signed in.").waitFor();
  assert.equal(await page.getByText("is not signed in").count(), 0);
  await kept.uncheck();
  assert.equal(await clear.count(), 0);
  await kept.check();
  await settings.click();
  await shot("ready");

  await page.getByLabel("Name of the variable").fill("FEED_TOKEN");
  await page.getByLabel("Value of the variable").fill("very-secret");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Remove FEED_TOKEN" }).waitFor();
  assert.doesNotMatch(await page.content(), /very-secret/);
  computer.try = () => ({ code: 3, out: "Cannot build the image." });
  await page.getByRole("button", { name: "Test again" }).click();
  await page.getByText("The test failed. Cannot build the image.").waitFor();
  await page.route(chat, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    asked = route.request().postDataJSON();
    return route.fulfill({ json: { reply: "Take :11.", thread: "t" } });
  });
  await page.getByRole("button", { name: "Let Assistant solve it" }).click();
  await talk.getByText("Take :11.").waitFor();
  assert.match(asked.message, /^The settings for how the jobs of this project/);
  await page.unroute(chat);
  await page.getByRole("button", { name: "Close assistant" }).click();
  await shot("failed");

  // Settings that Assistant suggested failed. One press has it find the cause.
  await page.route("**/api/v1/projects/org/ledger/assistant", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ json: { reply: "The name was wrong.", thread: "t" } })
      : route.continue(),
  );
  execFileSync("sqlite3", [
    "-cmd",
    ".timeout 3000",
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    `UPDATE project_ways SET tried='${JSON.stringify({
      state: "failed",
      detail: "There is no such image.",
      id: "x",
      suggested: { way: "container", settings: { image: "wrong" } },
    })}'`,
  ]);
  await page.reload();
  const message =
    "The suggested settings failed their test, so the earlier ones stay. There is no such image.";
  const dock = page.getByRole("region", { name: "Assistant for org/ledger" });
  await main.getByText(message).waitFor();
  // The page says it at its step, so the line below does not repeat it.
  const solve = dock.getByRole("button", { name: "Let Assistant solve it" });
  assert.equal(await solve.count(), 0);
  await shot("suggested");
  await main.getByRole("button", { name: "Let Assistant solve it" }).click();
  await dock.getByText("The name was wrong.").waitFor();
  assert.equal(await solve.count(), 0);
  await shot("solved");
  await page.keyboard.press("Escape");
  // What is missing on the computer stands under the choice.
  const problem = "Docker is not installed. Install it there.";
  const sick = [ways[0], { ...ways[1], problem, fields: [] }];
  const sql = (text) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      text,
    ]);
  sql(
    `UPDATE computers SET ways='${JSON.stringify(sick).replaceAll("'", "''")}'`,
  );
  await page.reload();
  await page.getByText(problem + " Work waits until then.").waitFor();
  await shot("missing");
  // Assistant can do something about it, once that is turned on.
  const remedy = "Assistant starts Docker and changes nothing else.";
  const able = [
    { ...ways[0], outside: true },
    { ...ways[1], problem, remedy, fields: [] },
  ];
  const usual = computer.check;
  computer.check = () => ({ ...usual(), ways: able });
  sql(
    `UPDATE computers SET ways='${JSON.stringify(able).replaceAll("'", "''")}'`,
  );
  await page.reload();
  const allow = page.getByLabel("Assistant may ask to work outside");
  await settings.click();
  await page.getByText(remedy).first().waitFor();
  assert(await allow.isChecked());
  await allow.click();
  await page.getByText(remedy).first().waitFor({ state: "detached" });
  await allow.click();
  await main.getByText(remedy).waitFor();
  await main.getByRole("button", { name: "Allow once" }).waitFor();
  await shot("remedy");
  const work = (state, report) =>
    sql(
      `INSERT INTO outside_work(repo,computer,approved,plan,state,report) VALUES('org/ledger','desk','Me','x','${state}','${report}');
       INSERT INTO project_way_steps(repo,kind,title) VALUES('org/ledger','repair','x'),('org/ledger','command','open -a Docker')`,
    );
  work("running", "");
  await main.getByText("open -a Docker").waitFor();
  await next.getByRole("button", { name: "Stop Assistant" }).waitFor();
  await shot("remedy-running");
  sql("UPDATE outside_work SET state='failed',report='No rights.'");
  await main.getByText("Last time: No rights.").waitFor();
  await page.getByRole("button", { name: "Conversation" }).click();
  await talk.getByRole("button", { name: "Allow once" }).waitFor();
  await shot("remedy-talk");
  // The same for settings that failed their test because of the computer.
  const fix = "Assistant installs Buildx and changes nothing else.";
  const failed = {
    state: "failed",
    detail: "Docker there has no Buildx.",
    id: "test-buildx",
    suggested: { way: "container", settings: { image: "debian:13" } },
    remedy: fix,
  };
  const fit = [{ ...ways[0], outside: true }, ways[1]];
  computer.check = () => ({ ...usual(), ways: fit });
  const before = sql("SELECT quote(choice) FROM project_ways").toString();
  sql(
    `DELETE FROM outside_work;
     UPDATE computers SET ways='${JSON.stringify(fit).replaceAll("'", "''")}';
     UPDATE project_ways SET choice=NULL,tried='${JSON.stringify(failed)}'`,
  );
  await page.reload();
  await main.getByText(fix).waitFor();
  await main.getByRole("button", { name: "Allow once" }).waitFor();
  assert.equal(
    await main.getByRole("button", { name: "Let Assistant solve it" }).count(),
    0,
  );
  await shot("test-remedy");
  const permit = (allow) =>
    api.post("/api/v1/projects/outside", { repo: "org/ledger", allow }, cookie);
  await permit(false);
  await main.getByRole("button", { name: "Let Assistant solve it" }).waitFor();
  assert.equal(await page.getByText(fix).count(), 0);
  await permit(true);
  await main.getByText(fix).waitFor();
  sql(`UPDATE project_ways SET choice=${before},tried=NULL`);
  // It saves by itself, so it stays next to settings that are not saved yet.
  await page.reload();
  await settings.click();
  const memory = main.getByLabel("Memory in GB");
  await memory.fill("7");
  await main.getByRole("button", { name: "Save and test" }).waitFor();
  assert(await allow.isChecked());
  for (const checked of [false, true]) {
    await allow.click();
    // The page shows what the server has saved.
    await main
      .getByRole("checkbox", {
        name: "Assistant may ask to work outside",
        checked,
      })
      .waitFor();
    assert.equal(await memory.inputValue(), "7");
  }
  await main.getByRole("radio", { name: /^Directly on the/ }).check();
  await allow.waitFor({ state: "detached" });
  await page.reload();
  await page.getByRole("button", { name: "Conversation" }).click();
  computer.check = usual;
  await page.getByRole("button", { name: "Close assistant" }).click();
  sql(
    `UPDATE computers SET ways='${JSON.stringify(ways).replaceAll("'", "''")}'`,
  );
  await page.reload();
  await page.setViewportSize({ width: 390, height: 1200 });
  await shot("narrow");

  // The steps with a job show the sign of the way, the others do not.
  await page.setViewportSize({ width: 1280, height: 1100 });
  const step = (id, type, yes) => ({
    id,
    name: id,
    type,
    instructions: "true",
    yes,
  });
  const both = [step("Check", "command", "Ask"), step("Ask", "approval")];
  const flow = { entry: "Check", steps: both };
  const saved = await api.post(
    "/api/v1/workflows",
    { repo: "org/ledger", version: 0, flow },
    cookie,
  );
  assert.equal(saved.status, 204, await saved.text());
  await page.goto(api.origin + "/#/workflow?project=org%2Fledger");
  const signs = page.getByRole("img", { name: /^Runs on .*Container/ });
  await signs.waitFor();
  const card = page.locator(".line-card", { has: signs });
  assert.match(await card.textContent(), /^Check/);
  await shot("workflow");

  // The owner of another computer allows only containers there.
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto(api.origin + "/#/computers");
  await page.getByRole("button", { name: "Connect computer" }).click();
  await page.getByLabel("Only containers").check();
  await page.getByLabel(/^Also privileged ones/).check();
  await page.getByRole("button", { name: "Create command" }).click();
  const command = page.getByLabel("Run this command in its terminal");
  await command.waitFor();
  assert.match(
    await command.inputValue(),
    /^mergeyard connect --only-containers --allow-docker http\S+ \w+ org\/ledger$/,
  );
  await shot("connect");
  assert.deepEqual(errors, []);
});
