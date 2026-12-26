import test from "node:test";
import assert from "node:assert/strict";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "team/invoices";
const message = "Bir Agent oluştur, onunla PR denetimi yap ve izlemeyi aç.";
const agent = {
  kind: "agent",
  mode: "create",
  name: "Backend",
  fields: { expertise: "Review API boundaries." },
};
const workflow = {
  kind: "workflow",
  flow: {
    entry: "check",
    steps: [
      {
        id: "check",
        name: "API changes",
        agent: "read",
        actor: "Backend",
        instructions: "Check compatibility.",
      },
    ],
  },
};
const add = {
  kind: "addStep",
  after: "API changes",
  branch: "no",
  step: {
    id: "review",
    name: "Owner approval",
    agent: "approval",
    instructions: "Approved?",
  },
};
const watch = {
  kind: "project",
  operation: { type: "automation", watch: true, publish: false },
};
async function prepare(t, actions) {
  const api = await assistantServer(t, (_, res) => res.end("[]"));
  await api.call("projects", { repo });
  api.responses.set(message, { reply: "Please review each change.", actions });
  const pending = async (cookie = api.cookie) =>
    (
      await (
        await fetch(api.origin + "/api/v1/projects/" + repo + "/assistant", {
          headers: { cookie },
        })
      ).json()
    ).preview;
  const count = () => Number(api.sql("select count(*) from assistant_changes"));
  return { ...api, pending, count };
}

test("P24C · a single interpretation creates an Agent, a connected draft and monitoring only after three separate approvals", async (t) => {
  const api = await prepare(t, [agent, workflow, add, watch]);
  const { preview: first } = await api.ask(repo, message);
  assert.deepEqual(first.later, ["Workflow", "Start monitoring"]);
  assert.equal(first.change.kind, "agent");
  assert.doesNotMatch(
    JSON.stringify(first),
    /Check compatibility|Owner approval/,
  );
  assert.equal((await api.snapshot()).agents.length, 0);
  assert.equal(api.count(), 0);
  await api.apply(first, 400, undefined, false);
  await api.apply(first, 409, api.admin2);
  assert.equal(api.count(), 0);
  const { next: second } = await api.apply(first, 200);
  assert.equal(api.count(), 1);
  assert.deepEqual(second.later, ["Start monitoring"]);
  assert.equal(second.change.kind, "workflow");
  assert.equal(
    second.change.flow.steps[0].actor,
    (await api.snapshot()).agents[0].id,
  );
  assert.equal(second.change.flow.steps[0].no, "review");
  assert.equal((await api.snapshot()).projects[0].workflow, 0);
  assert.equal((await api.pending()).id, second.id);
  assert.ok(!(await api.pending(api.admin2)));
  await api.apply(first, 409);
  const { next: third } = await api.apply(second, 200);
  assert.equal(api.count(), 2);
  assert.equal((await api.snapshot()).projects[0].workflow, 1);
  assert.deepEqual(third.later, []);
  assert.equal(third.change.operation.watch, true);
  assert.equal(api.sql("select count(*) from policies where enabled=1"), "0");
  await api.apply(third, 400, undefined, false);
  await api.apply(third);
  assert.equal(api.count(), 3);
  assert.equal(api.sql("select count(*) from policies where enabled=1"), "1");
  assert.equal(api.sql("select publish from projects"), "0");
  assert.ok(!(await api.pending()));
  await api.apply(third, 409);
  assert.equal(api.requests.length, 1);
  assert.equal(api.requests[0].messages[0].content, message);
});

test("P24C · revising the next draft keeps the later operations, discard never starts monitoring", async (t) => {
  const api = await prepare(t, [agent, workflow, watch]);
  const { preview: first, thread } = await api.ask(repo, message);
  const { next } = await api.apply(first, 200);
  api.suggest("Change the task", {
    kind: "step",
    name: "check",
    fields: { instructions: "Find regressions." },
  });
  const { preview: revised } = await api.call(
    "projects/" + repo + "/assistant",
    { thread, prior: next.id, message: "Change the task" },
    200,
  );
  assert.equal(revised.change.flow.steps[0].instructions, "Find regressions.");
  assert.deepEqual(revised.later, next.later);
  await api.apply(next, 409);
  await api.call("changes/discard", { repo, id: revised.id });
  await api.apply(revised, 409);
  assert.ok(!(await api.pending()));
  assert.equal(api.count(), 1);
  assert.equal(api.sql("select count(*) from workflows"), "0");
  assert.equal(api.sql("select count(*) from policies where enabled=1"), "0");
});

test("P24C · a missing workflow step is caught before creating even the prerequisite Agent", async (t) => {
  const api = await prepare(t, [
    agent,
    { kind: "step", name: "missing", fields: { name: "Other" } },
    watch,
  ]);
  const result = await api.ask(repo, message, 400);
  assert.match(result.error, /Edit 2 of 3.*Describe a new workflow/);
  assert.equal(api.count(), 0);
  assert.ok(!(await api.pending()));
  assert.equal((await api.snapshot()).agents.length, 0);
  assert.equal(api.sql("select count(*) from workflows"), "0");
});

test("P24C · later model verification can fail without undoing an approved action or starting dependent actions", async (t) => {
  const api = await prepare(t, [
    agent,
    {
      ...agent,
      name: "Other",
      fields: { ...agent.fields, model: "unavailable" },
    },
    workflow,
    watch,
  ]);
  api.models.add("unavailable");
  const { preview } = await api.ask(repo, message);
  api.models.delete("unavailable");
  const response = await api.apply(preview, 200);
  assert.match(
    response.notice,
    /Change saved.*Other.*Workflow, Start monitoring.*Cannot verify the model/,
  );
  assert.ok(!response.next);
  assert.ok(!(await api.pending()));
  assert.equal(api.count(), 1);
  assert.equal((await api.snapshot()).agents[0].name, "Backend");
  await api.apply(preview, 409);
  assert.equal(api.sql("select count(*) from workflows"), "0");
});

test("P24C · no partial plan when a hidden, unsafe or out-of-scope operation follows", async (t) => {
  const api = await prepare(t, []);
  for (const bad of [
    { kind: "inspect", view: "workflow" },
    { ...workflow, repo: "other/repo" },
    {
      kind: "step",
      name: "check",
      fields: { instructions: "private-github-key" },
    },
    { kind: "step", name: "check", fields: { identity: {} } },
    { kind: "project", operation: { type: "approve", id: 12 } },
  ]) {
    api.responses.set(message, { reply: "propose", actions: [agent, bad] });
    await api.ask(repo, message, 400);
    assert.ok(!(await api.pending()));
    assert.equal(api.count(), 0);
  }
});

test("P24C · parallel acceptance commits once, changed settings stop a dependent approval", async (t) => {
  const api = await prepare(t, [agent, workflow, watch]);
  const { preview } = await api.ask(repo, message);
  const results = await Promise.all(
    [0, 1].map(() =>
      api.post(
        "/api/v1/changes/apply",
        { repo, id: preview.id, acknowledge: true },
        api.cookie,
      ),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const { next } = await results.find((r) => r.ok).json();
  assert.equal(api.count(), 1);
  await api.call(
    "projects",
    { repo, revision: 1, excluded: ["alice"] },
    204,
    api.admin2,
  );
  await api.apply(next, 409);
  assert.equal(api.count(), 1);
  assert.equal(api.sql("select count(*) from workflows"), "0");
  assert.ok(!(await api.pending()));
});

test("P24C · preserve the selected step across a new Agent and do not replace a sequence with an unrelated turn", async (t) => {
  const api = await prepare(t, [
    { kind: "step", name: "@selected", fields: { actor: "Backend" } },
    agent,
  ]);
  await api.call("agents", {
    version: 0,
    name: "Original",
    agent: { model: "fixture", expertise: "Look closely.", draftPaths: [] },
  });
  const old = (await api.snapshot()).agents[0].id;
  await api.call("workflows", {
    repo,
    version: 0,
    flow: {
      entry: "one",
      steps: [
        {
          agent: "read",
          id: "one",
          name: "One",
          actor: old,
          instructions: "First review",
          yes: "two",
        },
        {
          agent: "read",
          id: "two",
          name: "Two",
          actor: old,
          instructions: "Second review",
        },
      ],
    },
  });
  const path = "projects/" + repo + "/assistant";
  const { preview: first, thread } = await api.call(
    path,
    { message, focus: { step: "two", version: 1 } },
    200,
  );
  assert.equal(first.change.name, "Backend");
  api.suggest("change something", watch);
  await api.ask(repo, "change something", 409);
  await api.ask(repo, "change something", 409, thread);
  await api.call(
    path,
    { message: "change something", prior: first.id, thread },
    400,
  );
  assert.equal((await api.pending()).id, first.id);
  const { next } = await api.apply(first, 200);
  const agents = (await api.snapshot()).agents;
  const id = agents.find((a) => a.name === "Backend").id;
  assert.deepEqual(
    next.change.flow.steps.map((s) => s.actor),
    [old, id],
  );
  await api.ask(repo, "change something", 409);
  assert.equal((await api.pending()).id, next.id);
  await api.apply(next);
  assert.deepEqual(
    JSON.parse((await api.snapshot()).projects[0].graph).steps.map(
      (s) => s.actor,
    ),
    [old, id],
  );
});

test("P24C · definitions precede all workflow edits, then automation, regardless of provider order", async (t) => {
  const api = await prepare(t, [watch, workflow, agent, add]);
  const { preview: first } = await api.ask(repo, message);
  assert.equal(first.change.kind, "agent");
  assert.deepEqual(first.later, ["Workflow", "Start monitoring"]);
  const { next: second } = await api.apply(first, 200);
  assert.equal(second.change.flow.steps.length, 2);
  assert.equal(second.change.flow.steps[0].no, "review");
  const { next: third } = await api.apply(second, 200);
  assert.equal(third.change.operation.watch, true);
  assert.equal((await api.snapshot()).projects[0].workflow, 1);
  await api.call("changes/discard", { repo, id: third.id });
  assert.equal(api.count(), 2);
});
