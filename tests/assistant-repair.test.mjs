import test from "node:test";
import assert from "node:assert/strict";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const repo = "org/repo";
const flow = {
  entry: "review",
  steps: [
    {
      id: "review",
      name: "PR review",
      agent: "read",
      instructions: "Review the PR",
      no: "fix",
    },
    {
      id: "fix",
      name: "Fix findings",
      agent: "write",
      instructions: "Fix the findings",
      inputs: ["review"],
      yes: "test",
    },
    {
      id: "test",
      name: "Test",
      agent: "command",
      instructions: "npm test || exit 10",
      yes: "push",
      retry: { target: "fix", limit: 2 },
    },
    { id: "push", name: "Push", agent: "proposal", pushToBranch: true },
  ],
};
const check = {
  id: "check",
  name: "Review the fix",
  agent: "read",
  actor: "@only",
  instructions: "Are all findings fixed?",
};
const add = (after, step) => ({ kind: "addStep", after, branch: "yes", step });

async function fixture(t) {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  await api.call("projects/drafts", {
    repo,
    version: 0,
    all: true,
    paths: [],
    branchPush: "ask",
  });
  await api.call("agents", {
    version: 0,
    name: "Developer",
    agent: {
      model: "fixture",
      expertise: "Engineer",
      draftPaths: [],
      fullRepository: true,
    },
  });
  const [{ id }] = (await api.snapshot()).agents;
  const steps = flow.steps.map((s) =>
    ["read", "write"].includes(s.agent) ? { ...s, actor: id } : s,
  );
  await api.call("workflows", { repo, version: 0, flow: { ...flow, steps } });
  return api;
}
/** Answers in turn. The last one is repeated. */
function answers(api, message, ...plans) {
  let turn = 0;
  api.responses.set(message, () => ({
    reply: "Here is the plan.",
    actions: plans[Math.min(turn++, plans.length - 1)],
  }));
}

test("Assistant · a plan that breaks a rule goes back to the model, and the next one is proposed", async (t) => {
  const api = await fixture(t);
  const message = "After the test return to the review";
  answers(
    api,
    message,
    // A review cannot stand between the test and the push.
    [add("Test", check)],
    [
      add("Fix findings", {
        ...check,
        retry: { target: "Fix findings", limit: 2 },
      }),
    ],
  );
  const { preview, reply } = await api.ask(repo, message);
  assert.match(reply, /Review the proposed change/);
  assert.equal(api.requests.length, 2);
  const { rejected } = assistantData(api.requests[1]);
  assert.match(rejected.reason, /“Push” publishes a tested change/);
  assert.match(rejected.response, /"after":"Test"/);
  const [{ change }] = preview.groups[0].items;
  assert.deepEqual(
    change.flow.steps.map((s) => [s.id, s.yes ?? null, s.retry?.target]),
    [
      ["review", null, undefined],
      ["fix", "check", undefined],
      ["check", "test", "fix"],
      ["test", "push", "fix"],
      ["push", null, undefined],
    ],
  );
  await api.apply({ repo, id: preview.id });
  const [project] = (await api.snapshot()).projects;
  assert.equal(JSON.parse(project.graph).steps.length, 5);
});

test("Assistant · a plan that stays wrong is reported after two more chances and changes nothing", async (t) => {
  const api = await fixture(t);
  answers(api, "Break it", [add("Test", check)]);
  const { error } = await api.ask(repo, "Break it", 400);
  assert.match(error, /“Push” publishes a tested change/);
  assert.equal(api.requests.length, 3);
  // A refused plan is no suggestion and no part of the conversation.
  assert.equal(api.sql("SELECT count(*) FROM assistant_messages"), "0");
  assert.equal(api.sql("SELECT max(version) FROM workflows"), "1");

  // The model may also explain why it does not work.
  let turn = 0;
  api.responses.set("Explain it", () =>
    turn++
      ? { reply: "The push needs a test directly before it." }
      : { reply: "Plan", actions: [add("Test", check)] },
  );
  const { reply, preview } = await api.ask(repo, "Explain it");
  assert.match(reply, /needs a test directly before it/);
  assert.equal(preview, undefined);
});

test("Assistant · an inserted step can bring its own No route", async (t) => {
  const api = await fixture(t);
  answers(api, "Ask first", [
    add("Fix findings", {
      id: "ask",
      name: "Looks right?",
      agent: "approval",
      instructions: "Test this fix?",
      no: "Tell us",
    }),
    {
      kind: "newStep",
      step: {
        id: "tell",
        name: "Tell us",
        agent: "read",
        actor: "@only",
        instructions: "Summarize why the fix was refused.",
      },
    },
    { kind: "step", name: "ask", fields: { no: "tell" } },
  ]);
  const { preview } = await api.ask(repo, "Ask first");
  assert.equal(api.requests.length, 1);
  const { steps } = preview.groups[0].items[0].change.flow;
  const ask = steps.find((s) => s.id === "ask");
  assert.deepEqual([ask.yes, ask.no], ["test", "tell"]);
});
