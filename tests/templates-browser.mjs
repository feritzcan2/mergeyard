// Optional browser exercise for the built-in templates.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { server } from "./fixture.mjs";

const catalog = JSON.parse(readFileSync("src/templates.json", "utf8"));
const find = (kind, name) => catalog[kind].find((x) => x.name === name);

test("Templates — start an agent, a saved step and a workflow, edit them and save", async (t) => {
  const api = await server(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1000 },
  });
  page.setDefaultTimeout(5000);
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const field = (name) => page.getByLabel(name, { exact: true });
  await page.goto(api.origin);
  await page.getByLabel("Pairing code").fill(api.code);
  await button("Connect").click();
  await button("Skip for now").click();
  await button("Agents").waitFor();
  const post = (path, body) =>
    page.evaluate(
      async ([path, body]) =>
        (
          await fetch("/api/v1/" + path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          })
        ).status,
      [path, body],
    );
  const snapshot = () =>
    page.evaluate(async () => (await fetch("/api/v1/snapshot")).json());
  for (const repo of ["team/service", "team/chat"])
    assert.equal(
      await post("projects", { repo, excluded: [], revision: 0 }),
      204,
    );
  // Agents: a template fills the form, and the user edits it.
  await page.goto(api.origin + "/#/agents");
  await button("New agent").click();
  assert.equal(await field("Agent name").inputValue(), "");
  await page.getByLabel(/^Template/).selectOption("Security reviewer");
  assert.equal(
    await page.locator("[name=expertise]").inputValue(),
    find("agents", "Security reviewer").expertise,
  );
  await page.getByLabel(/^Template/).selectOption("Code reviewer");
  await field("Agent name").fill("Our reviewer");
  await page.locator("select[name=model]").selectOption("opus");
  await page.screenshot({ path: "target/templates-agent.png" });
  await button("Create agent").click();
  await page.getByRole("heading", { name: /^Our reviewer/ }).waitFor();

  // Saved steps: a different template replaces the text.
  await button("New saved step").click();
  await page.getByLabel(/^Template/).selectOption("Fix the findings");
  await page.getByLabel(/^Template/).selectOption("Dependency review");
  await field("Step name").fill("Check packages");
  await page.getByLabel("Shared agent").selectOption({ index: 1 });
  assert.equal(
    await page.locator("[name=instructions]").inputValue(),
    find("steps", "Dependency review").instructions,
  );
  await page.locator("[name=criteria]").fill("No surprises.");
  await page.screenshot({ path: "target/templates-step.png" });
  await button("Create saved step").click();
  await page.getByRole("heading", { name: "Check packages · v1" }).waitFor();
  let state = await snapshot();
  assert.equal(JSON.parse(state.profiles[0].body).criteria, "No surprises.");
  // An existing saved step still opens with its own text and a review.
  await page.screenshot({ path: "target/templates-steps.png" });
  await button("Edit saved step").click();
  assert.equal(await page.getByLabel(/^Template/).count(), 0);
  await button("Cancel").click();

  // Workflow: pick, choose an agent, create the missing one, save.
  await page.goto(api.origin + "/#/workflow?project=team%2Fservice");
  await page.getByText("Or start from a template").waitFor();
  assert.equal(await page.getByText("Build Slack requests").count(), 0);
  await page.screenshot({ path: "target/templates-workflows.png" });
  await page.getByRole("button", { name: /^Review and QA/ }).click();
  assert.equal(await button("Save workflow").isDisabled(), true);
  await page.getByLabel("Agent for Code review").selectOption({
    label: "Our reviewer · Claude Code · Opus · Medium reasoning",
  });
  await page
    .getByLabel("Agent for QA check")
    .selectOption({ label: "New agent · QA tester…" });
  assert.equal(await field("Agent name").inputValue(), "QA tester");
  await page.locator("select[name=model]").selectOption("opus");
  await button("Create agent").click();
  await page.getByLabel("Agent for QA check").waitFor();
  await page.screenshot({ path: "target/templates-workflow.png" });
  // A new project runs its workflow as soon as it has one.
  await page.getByText(/^Saving starts automation/).waitFor();
  await button("Save workflow").click();
  await page.getByText("v1 · Watching pull requests").waitFor();
  await page
    .getByText("Or start from a template")
    .waitFor({ state: "detached" });
  state = await snapshot();
  const project = state.projects.find((p) => p.repo === "team/service");
  const flow = JSON.parse(project.graph);
  assert.deepEqual([project.workflow, !!project.enabled], [1, true]);
  assert.deepEqual(
    flow.steps.map((s) => [s.name, s.identity.name, s.yes]),
    [
      ["Code review", "Our reviewer", "qa"],
      ["QA check", "QA tester", null],
    ],
  );
  assert.equal(
    flow.steps[1].instructions,
    find("steps", "QA check").instructions,
  );
  assert.deepEqual(state.runs, []);

  // A Slack path follows the channel's approval .
  execFileSync("sqlite3", [
    "-cmd",
    ".timeout 3000",
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    "INSERT INTO slack_links(repo,team,channel,requesters,approvers,prompt,enabled) VALUES('team/chat','T1','C1','[]','[]','',1)",
  ]);
  await page.goto(api.origin + "/#/workflow?project=team%2Fchat");
  await page.reload();
  await page.getByText("Or start from a template").click();
  await page.screenshot({ path: "target/templates-slack-list.png" });
  await page.getByRole("button", { name: /^Build Slack requests/ }).click();
  const coder = page.getByLabel("Agent for Implement the request");
  await coder.selectOption({ label: "New agent · Software engineer…" });
  await page.locator("select[name=model]").selectOption("opus");
  await button("Create agent").click();
  await page.getByLabel("Agent for Code review").selectOption({
    label: "Our reviewer · Claude Code · Opus · Medium reasoning",
  });
  await page.screenshot({ path: "target/templates-slack.png" });
  await button("Save workflow").click();
  await page
    .getByText("Or start from a template")
    .waitFor({ state: "detached" });
  state = await snapshot();
  const chat = JSON.parse(
    state.projects.find((p) => p.repo === "team/chat").graph,
  );
  const gate = chat.steps.find((s) => s.type === "approval");
  assert.equal(gate.yes, "build");
  assert.equal(
    chat.steps.find((s) => s.id === chat.triggers[0].entry).yes,
    gate.id,
  );
  assert.deepEqual(state.runs, []);

  for (const [on, name] of [
    ["issue", "Implement labeled issues"],
    ["schedule", "Keep documentation current"],
  ]) {
    const repo = "team/" + on;
    assert.equal(await post("projects", { repo }), 204);
    await page.goto(
      api.origin + "/#/workflow?project=" + encodeURIComponent(repo),
    );
    await page.reload();
    await page.getByText(name, { exact: true }).click();
    if (on === "issue")
      await field("Existing GitHub label").fill("ready for work");
    else await field("Time zone").fill("Europe/Berlin");
    for (const select of await page.getByLabel(/^Agent for /).all())
      await select.selectOption({ index: 1 });
    await button("Save workflow").click();
    await page
      .getByText("Or start from a template")
      .waitFor({ state: "detached" });
    const graph = JSON.parse(
      (await snapshot()).projects.find((p) => p.repo === repo).graph,
    );
    assert.equal(graph.triggers[0].on, on);
    assert.equal(graph.triggers[0].entry, graph.steps[0].id);
    assert.equal(
      graph.triggers[0].label ?? graph.triggers[0].zone,
      on === "issue" ? "ready for work" : "Europe/Berlin",
    );
  }

  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(api.origin + "/#/agents");
  await page.reload();
  await button("New saved step").click();
  await page.screenshot({ path: "target/templates-narrow.png" });
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  assert.ok(wide <= 0, "No sideways scrolling");
  assert.deepEqual(issues, []);
});
