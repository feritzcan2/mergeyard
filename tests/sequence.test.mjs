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

const changes = (plan) => plan.groups[0].items.map((item) => item.change);
const publish = {
  kind: "project",
  operation: { type: "automation", watch: true, publish: true },
};

test("P25 · one approval saves the exact resolved graph, Agent and monitoring", async (t) => {
  const api = await prepare(t, [agent, workflow, add, watch]);
  const { preview } = await api.ask(repo, message);
  assert.equal(preview.target, repo);
  assert.equal(preview.total, 1);
  assert.deepEqual(preview.later, []);
  assert.equal(preview.groups.length, 1);
  assert.equal(preview.groups[0].reason, null);
  const [definition, graph, automation] = changes(preview);
  assert.equal(definition.kind, "agent");
  assert.ok(definition.id);
  assert.equal(graph.kind, "workflow");
  assert.equal(graph.flow.steps[0].actor, definition.id);
  assert.equal(graph.flow.steps[0].identity.name, "Backend");
  assert.equal(graph.flow.steps[0].no, "review");
  assert.equal(graph.flow.steps[1].name, "Owner approval");
  assert.deepEqual(automation, watch);
  assert.match(preview.impact.warnings.join(" "), /Monitoring/);
  assert.deepEqual(await api.pending(), preview);
  assert.ok(!(await api.pending(api.admin2)));
  assert.equal((await api.snapshot()).agents.length, 0);
  assert.equal(api.count(), 0);
  await api.apply(preview, 400, undefined, false);
  await api.apply(preview, 409, api.admin2);
  assert.equal(api.count(), 0);
  await api.apply(preview);
  const state = await api.snapshot();
  assert.equal(state.agents[0].id, definition.id);
  assert.deepEqual(JSON.parse(state.projects[0].graph), graph.flow);
  assert.equal(api.count(), 3);
  assert.equal(api.sql("select count(*) from policies where enabled=1"), "1");
  assert.equal(api.sql("select publish from projects"), "0");
  assert.ok(!(await api.pending()));
  await api.apply(preview, 409);
  assert.equal(api.requests.length, 1);
});

test("P25 · revise before any write, preserve the Agent and later publication, discard everything", async (t) => {
  const api = await prepare(t, [agent, workflow, publish]);
  const { preview: first, thread } = await api.ask(repo, message);
  assert.equal(first.total, 2);
  assert.deepEqual(first.later, ["Enable publication"]);
  assert.match(first.groups[1].reason, /publication/);
  assert.deepEqual(first.groups[1].items[0].change, publish);
  assert.ok(!first.groups[1].id);
  api.suggest("Change the task", {
    kind: "step",
    name: "check",
    fields: { instructions: "Find regressions." },
  });
  const { preview: revised } = await api.call(
    "projects/" + repo + "/assistant",
    { thread, prior: first.id, message: "Change the task" },
    200,
  );
  assert.equal(
    changes(revised)[1].flow.steps[0].instructions,
    "Find regressions.",
  );
  assert.deepEqual(changes(revised)[0], changes(first)[0]);
  assert.deepEqual(revised.groups[1], first.groups[1]);
  await api.apply(first, 409);
  await api.call("changes/discard", { repo, id: revised.id });
  await api.apply(revised, 409);
  assert.ok(!(await api.pending()));
  assert.equal(api.count(), 0);
  assert.equal(api.sql("select count(*) from agents"), "0");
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

test("P25D · a failed model check keeps the complete plan for a fresh single-use approval", async (t) => {
  const api = await prepare(t, [
    agent,
    {
      ...agent,
      name: "Other",
      fields: { ...agent.fields, model: "unavailable" },
    },
    workflow,
    watch,
    publish,
  ]);
  api.models.add("unavailable");
  const { preview } = await api.ask(repo, message);
  api.models.delete("unavailable");
  const failure = await api.apply(preview, 502);
  assert.match(failure.error, /Edit 2 of 4.*Cannot verify the model/);
  assert.deepEqual(await api.pending(), preview);
  assert.equal(api.count(), 0);
  assert.equal((await api.snapshot()).agents.length, 0);
  assert.equal(api.sql("select count(*) from workflows"), "0");
  api.models.add("unavailable");
  await api.apply(preview, 409, api.admin2);
  await api.apply(preview, 400, undefined, false);
  const { next } = await api.apply(preview, 200);
  assert.deepEqual(next.groups, preview.groups.slice(1));
  assert.deepEqual(next.change, publish);
  assert.equal(api.sql("select publish from projects"), "0");
  assert.equal(api.count(), 4);
  await api.apply(preview, 409);
  assert.deepEqual(await api.pending(), next);
  await api.apply(next);
  assert.equal(api.count(), 5);
  assert.equal(api.requests.length, 1);
});

test("P25D · a failed model check cannot bypass a later settings conflict", async (t) => {
  const api = await prepare(t, [agent, workflow]);
  const { preview } = await api.ask(repo, message);
  api.models.delete("fixture");
  await api.apply(preview, 502);
  assert.deepEqual(await api.pending(), preview);
  await api.call("limit", { repo, max: 2 }, 204, api.admin2);
  api.models.add("fixture");
  await api.apply(preview, 409);
  assert.ok(!(await api.pending()));
  assert.equal(api.count(), 0);
  assert.equal((await api.snapshot()).agents.length, 0);
});

test(
  "P25D · changing provider with the same model needs a separate approval that can be retried",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const api = await prepare(t, [
      { ...agent, name: "Other" },
      {
        ...agent,
        mode: "update",
        fields: { provider: "server", model: "fixture" },
      },
      { kind: "project", operation: { type: "runnerLimit", max: 2 } },
    ]);
    await api.call("agents", {
      name: agent.name,
      version: 0,
      agent: {
        ...agent.fields,
        model: "fixture",
        provider: "codex",
        draftPaths: [],
      },
    });
    const { preview } = await api.ask(repo, message);
    assert.deepEqual(
      preview.groups.map((g) => g.items.length),
      [1, 1, 1],
    );
    assert.match(preview.groups[1].reason, /provider/i);
    const { next: change } = await api.apply(preview, 200);
    assert.match(change.impact.warnings.join(" "), /Codex.*Server API/);
    await api.apply(change, 400, undefined, false);
    api.models.delete("fixture");
    await api.apply(change, 502);
    assert.deepEqual(await api.pending(), change);
    assert.equal(api.count(), 1);
    assert.equal(
      api.sql(
        "select json_extract(body,'$.provider') from agents where name='Backend'",
      ),
      "codex",
    );
    api.models.add("fixture");
    const { next: limit } = await api.apply(change, 200);
    assert.equal(
      api.sql("select version from agents where name='Backend'"),
      "2",
    );
    assert.equal(api.sql("select count(*) from limits"), "0");
    await api.apply(change, 409);
    await api.apply(limit);
    assert.equal(api.count(), 3);
  },
);

test("P25D · widening an existing Agent draft path is separate, narrowing it can be grouped", async (t) => {
  const change = (path, max) => [
    { ...agent, mode: "update", fields: { draftPaths: [path] } },
    { kind: "project", operation: { type: "runnerLimit", max } },
  ];
  const api = await prepare(t, change("src/", 2));
  await api.call("agents", {
    name: agent.name,
    version: 0,
    agent: { ...agent.fields, model: "fixture", draftPaths: ["src/core/"] },
  });
  const { preview } = await api.ask(repo, message);
  assert.equal(preview.groups.length, 2);
  assert.match(preview.groups[0].reason, /draft/i);
  assert.match(preview.impact.warnings.join(" "), /expands to src\//);
  await api.apply(preview, 400, undefined, false);
  assert.equal(api.sql("select version from agents"), "1");
  const { next } = await api.apply(preview, 200);
  assert.equal(api.sql("select count(*) from limits"), "0");
  await api.apply(next);
  api.responses.set("Narrow scope", {
    reply: "Review.",
    actions: change("src/core/", 1),
  });
  const { preview: narrower } = await api.ask(repo, "Narrow scope");
  assert.equal(narrower.groups.length, 1);
  assert.equal(narrower.groups[0].reason, null);
  assert.equal(narrower.groups[0].items.length, 2);
  await api.apply(narrower);
  assert.equal(
    api.sql("select json_extract(body,'$.draftPaths[0]') from agents"),
    "src/core/",
  );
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

test("P25 · parallel approval saves once and a stale separate publication cannot proceed", async (t) => {
  const api = await prepare(t, [agent, workflow, publish]);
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
  assert.equal(api.count(), 2);
  assert.equal(next.total, 2);
  assert.notEqual(next.id, preview.id);
  assert.deepEqual(next.groups, preview.groups.slice(1));
  assert.equal(api.sql("select publish from projects"), "0");
  await api.apply(next, 400, undefined, false);
  await api.call(
    "projects",
    { repo, revision: 1, excluded: ["alice"] },
    204,
    api.admin2,
  );
  await api.apply(next, 409);
  assert.equal(api.count(), 2);
  assert.equal(api.sql("select count(*) from workflows"), "1");
  assert.equal(api.sql("select publish from projects"), "0");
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
  const id = first.change.id;
  assert.deepEqual(
    changes(first)[1].flow.steps.map((s) => s.actor),
    [old, id],
  );
  await api.apply(first);
  assert.equal(
    (await api.snapshot()).agents.find((a) => a.name === "Backend").id,
    id,
  );
  assert.deepEqual(
    JSON.parse((await api.snapshot()).projects[0].graph).steps.map(
      (s) => s.actor,
    ),
    [old, id],
  );
});

test("P25 · a saved step and the complete workflow resolve in dependency order", async (t) => {
  const saved = {
    kind: "savedStep",
    mode: "create",
    name: "Reusable",
    fields: {
      agent: "read",
      actor: "Backend",
      instructions: "Check API stability.",
    },
  };
  const flow = {
    kind: "workflow",
    flow: {
      entry: "check",
      steps: [{ id: "check", name: "API changes", saved: "Reusable" }],
    },
  };
  const api = await prepare(t, [watch, flow, saved, agent, add]);
  const { preview } = await api.ask(repo, message);
  assert.equal(preview.total, 1);
  const [definition, profile, graph, monitor] = changes(preview);
  assert.equal(profile.step.actor, definition.id);
  assert.equal(graph.flow.steps[0].actor, definition.id);
  assert.equal(graph.flow.steps[0].origin.name, "Reusable");
  assert.equal(graph.flow.steps[0].instructions, saved.fields.instructions);
  assert.equal(graph.flow.steps[0].no, "review");
  assert.equal(monitor.operation.watch, true);
  await api.apply(preview);
  assert.deepEqual(
    JSON.parse((await api.snapshot()).projects[0].graph),
    graph.flow,
  );
  assert.equal(api.count(), 4);
});

test("P25 · a new linked project changes the approval boundary and rolls back an earlier definition", async (t) => {
  const update = {
    ...agent,
    mode: "update",
    fields: { expertise: "Review APIs and authorization." },
  };
  const api = await prepare(t, [
    { ...agent, name: "Another" },
    update,
    { kind: "step", name: "check", fields: { name: "Authorization review" } },
    watch,
  ]);
  await api.call("agents", {
    version: 0,
    name: "Backend",
    agent: { model: "fixture", expertise: "Read only", draftPaths: [] },
  });
  const actor = (await api.snapshot()).agents[0].id;
  const flow = {
    entry: "check",
    steps: [{ ...workflow.flow.steps[0], actor }],
  };
  await api.call("workflows", { repo, version: 0, flow });
  const other = "team/storage";
  await api.call("projects", { repo: other });
  const { preview } = await api.ask(repo, message);
  assert.equal(preview.total, 1);
  assert.equal(changes(preview)[2].version, 2);
  assert.deepEqual(
    preview.impact.projects.map((p) => [p.repo, p.version]),
    [[repo, 3]],
  );
  await api.call(
    "workflows",
    { repo: other, version: 0, flow },
    204,
    api.admin2,
  );
  const stale = await api.apply(preview, 409);
  assert.match(stale.error, /affected projects/);
  assert.equal(api.sql("select name,version from agents"), "Backend|1");
  assert.equal(api.sql("select count(*) from library_previous"), "0");
  assert.equal(api.count(), 0);
  assert.equal(api.sql("select max(version) from workflows"), "1");
  await api.apply(preview, 409);

  const { preview: fresh, thread } = await api.ask(repo, message);
  assert.equal(fresh.total, 3);
  assert.equal(fresh.groups[0].items.length, 1);
  assert.match(fresh.groups[1].reason, /other projects/);
  assert.deepEqual(
    fresh.groups[1].items[0].impact.projects.map((p) => p.repo),
    [repo, other],
  );
  assert.equal(fresh.groups[2].items[0].change.version, 2);
  api.suggest("Change that name", {
    kind: "step",
    name: "@selected",
    fields: { name: "API access" },
  });
  const edit = { thread, prior: fresh.id, message: "Change that name" };
  const path = "projects/" + repo + "/assistant";
  await api.call(path, { ...edit, focus: { step: "check", version: 1 } }, 409);
  const { preview: revised } = await api.call(
    path,
    { ...edit, focus: { step: "check", version: 2 } },
    200,
  );
  assert.deepEqual(revised.groups.slice(0, 2), fresh.groups.slice(0, 2));
  await api.apply(fresh, 409);
  const { next: shared } = await api.apply(revised, 200);
  await api.apply(shared, 400, undefined, false);
  assert.equal(api.sql("select max(version) from workflows"), "1");
  const { next: local } = await api.apply(shared, 200);
  assert.equal(api.sql("select count(*) from workflows where version=2"), "2");
  assert.equal(local.change.flow.steps[0].name, "API access");
  await api.apply(local);
  assert.equal(
    api.sql("select max(version) from workflows where repo='team/storage'"),
    "2",
  );
  assert.equal(
    api.sql("select max(version) from workflows where repo='team/invoices'"),
    "3",
  );
  assert.equal(api.count(), 4);
});

test("P25 · a revision that adds publishing separates the workflow before any approval", async (t) => {
  const api = await prepare(t, [agent, workflow, watch]);
  const { thread, preview } = await api.ask(repo, message);
  const edit = async (plan, publish) => {
    api.suggest("Change publication", {
      kind: "step",
      name: "check",
      fields: { publish },
    });
    return (
      await api.call(
        "projects/" + repo + "/assistant",
        { thread, prior: plan.id, message: "Change publication" },
        200,
      )
    ).preview;
  };
  const sensitive = await edit(preview, true);
  assert.deepEqual(
    sensitive.groups.map((g) => g.items.map((i) => i.change.kind)),
    [["agent"], ["workflow"], ["project"]],
  );
  assert.match(sensitive.groups[1].reason, /publish/);
  assert.equal(sensitive.groups[1].items[0].change.flow.steps[0].publish, true);
  const safe = await edit(sensitive, false);
  assert.equal(safe.total, 1);
  assert.equal(changes(safe)[1].flow.steps[0].publish, false);
  await api.apply(sensitive, 409);
  await api.apply(preview, 409);
  await api.apply(safe);
  assert.equal(api.count(), 3);
});

test("P25 · a job has no authority in a setup approval and cannot target a speculative run", async (t) => {
  const job = {
    kind: "project",
    operation: {
      type: "assignment",
      number: 3,
      question: "Which APIs changed?",
    },
  };
  const api = await prepare(t, [job, agent, workflow, watch]);
  api.responses.set("Guess a run", {
    reply: "Review.",
    actions: [
      job,
      { kind: "project", operation: { type: "cancelRun", id: 1 } },
    ],
  });
  await api.ask(repo, "Guess a run", 409);
  assert.equal(api.sql("select count(*) from runs"), "0");
  const { preview } = await api.ask(repo, message);
  assert.deepEqual(
    changes(preview).map((c) => c.kind),
    ["agent", "workflow", "project"],
  );
  assert.deepEqual(preview.later, ["Read-only task · PR #3"]);
  assert.ok(preview.groups[1].reason);
  assert.ok(!preview.groups[1].id);
  await api.call(
    "changes/apply",
    { repo, id: preview.id, acknowledge: true, groups: preview.groups },
    422,
  );
  const { next } = await api.apply(preview, 200);
  assert.equal(api.count(), 3);
  assert.deepEqual(next.change, job);
  await api.apply(next, 400, undefined, false);
  await api.call("changes/discard", { repo, id: next.id });
  await api.apply(next, 409);
  assert.equal(api.sql("select count(*) from runs"), "0");
  assert.equal(api.sql("select count(*) from effects"), "0");
});

test("P25 · a shared command, linked command step, job and publication require separate approvals", async (t) => {
  const saved = {
    kind: "savedStep",
    mode: "create",
    name: "Build",
    fields: { agent: "command", instructions: "true" },
  };
  const graph = {
    kind: "workflow",
    flow: { entry: "build", steps: [{ id: "build", saved: "Build" }] },
  };
  const job = { kind: "project", operation: { type: "setupRunner" } };
  const api = await prepare(t, [publish, graph, job, saved, agent]);
  const { preview } = await api.ask(repo, message);
  assert.equal(preview.total, 5);
  assert.deepEqual(
    preview.groups.map((g) => g.items[0].change.kind),
    ["agent", "savedStep", "workflow", "project", "project"],
  );
  for (const g of preview.groups.slice(1)) {
    assert.ok(g.reason);
    assert.ok(g.items[0].impact.warnings.length);
    assert.equal(g.items.length, 1);
  }
  assert.equal(
    preview.groups[2].items[0].change.flow.steps[0].instructions,
    "true",
  );
  await api.call("changes/discard", { repo, id: preview.id });
  assert.equal(api.sql("select count(*) from commands"), "0");
  assert.equal(api.count(), 0);
});

test("P25 · only the second approval enables publication and it cannot be replayed", async (t) => {
  const api = await prepare(t, [agent, workflow, publish]);
  const { preview } = await api.ask(repo, message);
  const { next } = await api.apply(preview, 200);
  assert.deepEqual(next.groups, preview.groups.slice(1));
  assert.deepEqual(next.change, publish);
  assert.equal(api.sql("select publish from projects"), "0");
  assert.equal(api.sql("select count(*) from policies"), "0");
  await api.apply(preview, 409);
  await api.apply(next, 400, undefined, false);
  await api.apply(next, 409, api.admin2);
  assert.equal(api.count(), 2);
  await api.apply(next);
  await api.apply(next, 409);
  assert.equal(api.count(), 3);
  assert.equal(
    api.sql("select enabled,publish from policies join projects using(repo)"),
    "1|1",
  );
  assert.equal(api.sql("select count(*) from effects"), "0");
});
