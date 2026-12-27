import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addAgent } from "./fixture.mjs";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const catalog = JSON.parse(readFileSync("src/templates.json", "utf8"));
const step = (name) => catalog.steps.find((s) => s.name === name);
const repo = "team/service";

test("templates — a new installation saves nothing, and the assistant copies a template by name", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo, excluded: [], revision: 0 });
  const first = await api.snapshot();
  assert.deepEqual([first.agents, first.profiles], [[], []]);
  assert.equal(first.projects[0].workflow, 0);

  const message = "Review pull requests with the template";
  const answers = [
    {
      reads: [
        { view: "templates" },
        { view: "template", name: "Review pull requests" },
        { view: "template", name: "Unknown" },
      ],
    },
    {
      reply: "Here is the plan.",
      actions: [
        {
          kind: "agent",
          mode: "create",
          name: "Reviewer",
          fields: { template: "Code reviewer" },
        },
        {
          kind: "savedStep",
          mode: "create",
          name: "Shared QA",
          fields: { template: "QA check", actor: "Reviewer", criteria: "Mine" },
        },
        {
          kind: "workflow",
          flow: {
            entry: "review",
            steps: [
              {
                id: "review",
                name: "Code review",
                template: "Code review",
                actor: "Reviewer",
              },
            ],
          },
        },
      ],
    },
  ];
  api.responses.set(message, () => answers.shift());
  const { preview } = await api.ask(repo, message);
  assert.equal(answers.length, 0);
  const [names, one, none] = assistantData(api.requests.at(-1)).results.map(
    (r) => r.data,
  );
  for (const kind of ["agents", "steps", "workflows"])
    assert.deepEqual(
      names[kind].map((x) => x.name),
      // Slack is not connected here, so nothing can start its template.
      catalog[kind].filter((x) => x.trigger !== "slack").map((x) => x.name),
    );
  assert.equal(names.steps[0].role, "Code reviewer");
  assert.equal(names.steps[0].instructions, undefined);
  assert.equal(one.steps[0].template, "Code review");
  assert.equal(none, null);

  // Nothing exists until the operator approves the plan.
  assert.deepEqual((await api.snapshot()).agents, []);
  await api.apply(preview);
  const saved = await api.snapshot();
  const agent = JSON.parse(saved.agents[0].body);
  assert.equal(agent.expertise, catalog.agents[0].expertise);
  const qa = JSON.parse(saved.profiles[0].body);
  assert.equal(qa.instructions, step("QA check").instructions);
  assert.equal(qa.criteria, "Mine");
  const project = saved.projects[0];
  const [review] = JSON.parse(project.graph).steps;
  assert.equal(review.instructions, step("Code review").instructions);
  assert.equal(review.template, undefined);
  assert.equal(review.publish, false);
  // The first workflow starts automation. Its scan finds no pull request.
  assert.equal(!!project.enabled, true);
  assert.deepEqual(saved.runs, []);
});

test("templates — any agent can take a coding template, but not an agent's own", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo, excluded: [], revision: 0 });
  await addAgent(api, api.cookie);
  const flow = (template) => ({
    kind: "workflow",
    flow: {
      entry: "a",
      steps: [{ id: "a", name: "A", template, actor: "@only" }],
    },
  });
  api.suggest("Fix it", flow("Fix the findings"));
  const { preview } = await api.ask(repo, "Fix it");
  assert.equal(preview.change.flow.steps[0].type, "write");
  api.suggest("Wrong name", flow("Code reviewer"));
  await api.ask(repo, "Wrong name", 400);
  assert.equal((await api.snapshot()).projects[0].workflow, 0);
});
