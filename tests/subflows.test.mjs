import test from "node:test";
import assert from "node:assert/strict";
import { assistantServer } from "./assistant-fixture.mjs";

const app = "team/app";
const billing = "team/billing";
const name = "Release check";

function definition(mode, branch, gate = "gate") {
  return {
    kind: "subflow",
    mode,
    name,
    flow: {
      entry: "settle",
      steps: [
        {
          id: "settle",
          name: "Settle",
          type: "wait",
          delayMinutes: 2,
          yes: gate,
        },
        {
          id: gate,
          name: "Release branch?",
          type: "condition",
          condition: {
            mode: "all",
            rules: [{ field: "base", op: "equals", value: branch }],
          },
        },
      ],
    },
  };
}

function workflow(id, consume = false) {
  const approval = (id) => ({
    id,
    name: id,
    type: "approval",
    instructions: "Proceed?",
  });
  return {
    kind: "workflow",
    flow: {
      entry: id,
      steps: [
        { id, subflow: name, yes: "accept", no: "decline" },
        consume
          ? {
              id: "accept",
              name: "Confirm result",
              type: "condition",
              condition: {
                mode: "all",
                rules: [
                  {
                    field: "outcome",
                    step: id + "__gate",
                    op: "equals",
                    value: "yes",
                  },
                ],
              },
            }
          : approval("accept"),
        approval("decline"),
      ],
    },
  };
}

const records = (api) =>
  api.sql(
    "SELECT name, version, body FROM subflows ORDER BY name; " +
      "SELECT repo, version, body FROM workflows ORDER BY repo, version; " +
      "SELECT count(*) FROM assistant_changes;",
  );

async function linked(t) {
  const api = await assistantServer(t);
  await api.call("projects", { repo: app });
  const message = "Save Release check and use it in the app.";
  api.responses.set(message, {
    reply: "Review both changes.",
    actions: [workflow("check"), definition("create", "main")],
  });
  const { preview } = await api.ask(app, message);
  assert.equal(preview.groups.length, 1);
  const items = preview.groups[0].items.map((i) => i.change);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["subflow", "workflow"],
  );
  assert.equal(records(api), "0");
  await api.apply(preview);
  const [project] = (await api.snapshot()).projects;
  assert.deepEqual(JSON.parse(project.graph), items[1].flow);
  return api;
}

function checkCall(flow, version, branch, yes = "accept", no = "decline") {
  const {
    entry: instance,
    steps: [start, gate],
  } = flow;
  const shared = { name, version, instance };
  assert.equal(start.id, instance);
  assert.deepEqual(start.subflow, { ...shared, source: "settle", yes, no });
  assert.equal(start.yes, instance + "__gate");
  assert.equal(gate.id, start.yes);
  assert.deepEqual(gate.subflow, { ...shared, source: "gate" });
  assert.equal(gate.condition.rules[0].value, branch);
  assert.equal(gate.yes, yes);
  assert.equal(gate.no, no);
}

test("P25 · shared subflow approval updates both projects atomically and preserves each old workflow", async (t) => {
  const api = await linked(t);
  await api.call("projects", { repo: billing });
  api.suggest("Reuse Release check", workflow("billing", true));
  const { preview: reuse } = await api.ask(billing, "Reuse Release check");
  checkCall(reuse.change.flow, 1, "main");
  await api.apply(reuse);
  const first = (await api.snapshot()).projects;
  assert.deepEqual(
    first.map((p) => p.repo),
    [app, billing],
  );
  for (const project of first) {
    assert.equal(project.workflow, 1);
    checkCall(JSON.parse(project.graph), 1, "main");
  }

  const before = records(api);
  api.suggest("Check release instead", definition("update", "release"));
  const { preview } = await api.ask(app, "Check release instead");
  assert.match(preview.groups[0].items[0].impact.reason, /other projects/);
  assert.deepEqual(
    preview.impact.projects.map((p) => [p.repo, p.version]),
    [
      [app, 2],
      [billing, 2],
    ],
  );
  assert.equal(records(api), before);
  await api.apply(preview, 400, undefined, false);
  assert.equal(records(api), before);
  await api.apply(preview);
  assert.equal(api.sql("SELECT version FROM subflows"), "2");
  const second = (await api.snapshot()).projects;
  assert.equal(second.length, 2);
  for (const project of second) {
    assert.equal(project.workflow, 2);
    checkCall(JSON.parse(project.graph), 2, "release");
  }
  assert.equal(
    api.sql("SELECT body FROM workflows WHERE version=1 ORDER BY repo"),
    first.map((project) => project.graph).join("\n"),
  );

  const approved = records(api);
  // Even with a current workflow version, a client cannot resubmit a stale call.
  const stale = await api.call(
    "workflows",
    { repo: app, version: 2, flow: JSON.parse(first[0].graph) },
    409,
  );
  assert.match(stale.error, /Reload this workflow to use version 2/);
  assert.equal(records(api), approved);

  // This is a valid standalone definition. Only billing consumes the old gate ID.
  api.suggest("Rename the gate", definition("update", "release", "renamed"));
  const rename = await api.ask(app, "Rename the gate", 409);
  assert.match(rename.error, /team\/billing.*invalid/);
  assert.equal(records(api), approved);
  api.suggest("Remove Release check", {
    kind: "subflow",
    mode: "remove",
    name,
  });
  const remove = await api.ask(app, "Remove Release check", 409);
  assert.match(remove.error, /Detach every linked call/);
  assert.equal(records(api), approved);
  assert.deepEqual(api.other, []);
});

test("P25 · verify subflow IDs and metadata, reroute a call and detach all its members", async (t) => {
  const api = await linked(t);
  const before = records(api);
  const collision = workflow("check");
  collision.flow.steps[1].id = "check__gate";
  api.suggest("Duplicate the gate", collision);
  assert.match(
    (await api.ask(app, "Duplicate the gate", 400)).error,
    /already in use: check__gate/,
  );

  const graph = JSON.parse((await api.snapshot()).projects[0].graph);
  api.suggest("Supply link metadata", { kind: "workflow", flow: graph });
  assert.match(
    (await api.ask(app, "Supply link metadata", 400)).error,
    /shared subflow name/,
  );
  api.suggest("Edit only the gate", {
    kind: "step",
    name: "check__gate",
    fields: { name: "Changed" },
  });
  assert.match(
    (await api.ask(app, "Edit only the gate", 400)).error,
    /belongs to subflow/,
  );

  graph.steps[0].subflow.source = "invented";
  const forged = await api.call(
    "workflows",
    { repo: app, version: 1, flow: graph },
    400,
  );
  assert.match(forged.error, /does not match shared subflow/);
  assert.equal(records(api), before);

  api.suggest("Swap exits", {
    kind: "step",
    name: "check",
    fields: { yes: "decline", no: "accept" },
  });
  const { preview: swap } = await api.ask(app, "Swap exits");
  checkCall(swap.change.flow, 1, "main", "decline", "accept");
  await api.apply(swap);
  api.suggest("Detach by the gate", { kind: "detach", name: "check__gate" });
  const { preview: detach } = await api.ask(app, "Detach by the gate");
  const local = structuredClone(swap.change.flow);
  for (const step of local.steps) delete step.subflow;
  assert.deepEqual(detach.change.flow, local);
  await api.apply(detach);

  api.suggest("Remove Release check", {
    kind: "subflow",
    mode: "remove",
    name,
  });
  const { preview: remove } = await api.ask(app, "Remove Release check");
  assert.deepEqual(remove.impact.projects, []);
  await api.apply(remove);
  assert.equal(
    api.sql("SELECT count(*) FROM subflows WHERE body IS NOT NULL"),
    "0",
  );
  const [project] = (await api.snapshot()).projects;
  assert.equal(project.workflow, 3);
  assert.deepEqual(JSON.parse(project.graph), local);
  assert.deepEqual(api.other, []);
});
