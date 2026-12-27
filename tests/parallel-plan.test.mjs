import { commit } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "team/payments";
const message =
  "Denetçi Agent’ını oluştur. Güvenlik, performans ve kaliteyi paralel inceleyen, üç sonucu birleştirip sayısal risk üreten bir alt akış kaydet. PR akışına bağla, risk en az 7 ise insan onayı iste.";
const agent = {
  kind: "agent",
  mode: "create",
  name: "Denetçi",
  fields: { expertise: "Review pull requests." },
};
const branches = ["security", "performance", "quality"];
const read = (id) => ({
  id,
  name: id,
  agent: "read",
  actor: agent.name,
  instructions: "Review " + id,
});
const rule = {
  field: "output",
  step: "summary",
  key: "risk",
  op: "gte",
  value: 7,
};
const subflow = {
  kind: "subflow",
  mode: "create",
  name: "Risk assessment",
  flow: {
    entry: "fork",
    steps: [
      {
        id: "fork",
        name: "Reviews",
        agent: "parallel",
        branches,
        join: "summary",
      },
      ...branches.map(read),
      {
        ...read("summary"),
        inputs: branches,
        outputs: { risk: "number" },
        yes: "high",
        no: "high",
      },
      {
        id: "high",
        name: "High risk?",
        agent: "condition",
        condition: { mode: "all", rules: [rule] },
      },
    ],
  },
};
const workflow = {
  kind: "workflow",
  flow: {
    entry: "check",
    steps: [
      { id: "check", subflow: subflow.name, yes: "human" },
      {
        id: "human",
        name: "Owner",
        agent: "approval",
        instructions: "Continue?",
      },
    ],
  },
};

function unchanged(api) {
  const tables = [
    "agents",
    "subflows",
    "workflows",
    "reviewed_flows",
    "assistant_changes",
    "policies",
    "runs",
    "effects",
  ];
  const present = tables.map(
    (table) => `SELECT '${table}' WHERE EXISTS (SELECT 1 FROM ${table})`,
  );
  assert.equal(api.sql(present.join(" UNION ALL ")), "");
  assert.equal(api.sql("SELECT publish FROM projects"), "0");
}

async function propose(api, definition = subflow, status = 200) {
  await api.call("projects", { repo });
  // Consumers deliberately precede their dependencies in the model response.
  api.responses.set(message, {
    reply: "Review the proposed setup.",
    actions: [workflow, definition, agent],
  });
  return api.ask(repo, message, status);
}

test("P25 · one Assistant message resolves a shared parallel risk check and its Agent in one approval", async (t) => {
  const api = await assistantServer(t);
  const { preview } = await propose(api);
  unchanged(api);
  assert.equal(preview.target, repo);
  assert.equal(preview.total, 1);
  assert.equal(preview.groups.length, 1);
  assert.deepEqual(preview.later, []);
  const items = preview.groups[0].items.map((item) => item.change);
  assert.deepEqual(
    items.map((c) => [c.kind, c.version]),
    [
      ["agent", 0],
      ["subflow", 0],
      ["workflow", 0],
    ],
  );
  assert.match(
    preview.impact.warnings.join(" "),
    /High risk\? .*Model output can take the No path and skip human approval at “Owner”/,
  );
  const [actor, shared, project] = items;
  assert.ok(actor.id);
  assert.equal(actor.name, agent.name);
  assert.deepEqual(actor.agent, {
    ...agent.fields,
    provider: "claude",
    model: "default",
    draftPaths: [],
  });
  assert.equal(shared.name, subflow.name);
  assert.deepEqual(
    preview.impact.projects.map((p) => [p.repo, p.version]),
    [[repo, 1]],
  );
  await api.apply(preview, 400, undefined, false);
  await api.apply(preview, 409, api.admin2);
  unchanged(api);

  await api.apply(preview);
  await api.apply(preview, 409);
  const state = await api.snapshot();
  assert.deepEqual(
    api.requests.map((r) => r.messages[0].content),
    [message],
  );
  assert.deepEqual(api.other, []);
  assert.deepEqual(state.runs, []);
  assert.equal(state.projects[0].publish, 0);
  assert.ok(!state.projects[0].enabled);
  assert.deepEqual(JSON.parse(state.agents[0].body), actor.agent);
  assert.equal(state.projects[0].workflow, 1);
  assert.deepEqual(
    state.agents.map((a) => [a.id, a.name, a.version]),
    [[actor.id, agent.name, 1]],
  );
  assert.equal(api.sql("SELECT repo,version FROM reviewed_flows"), repo + "|1");
  assert.equal(
    api.sql("SELECT kind,version FROM assistant_changes ORDER BY rowid"),
    "agent|1\nsubflow|1\nworkflow|1",
  );
  assert.equal(
    api.sql("SELECT name,version FROM subflows"),
    subflow.name + "|1",
  );
  const saved = JSON.parse(api.sql("SELECT body FROM subflows"));
  const flow = JSON.parse(state.projects[0].graph);
  assert.deepEqual(flow, project.flow);
  // The shared preview contains references. Storage also pins the resolved identity.
  assert.deepEqual(
    { ...saved, steps: saved.steps.map(({ identity, ...step }) => step) },
    shared.flow,
  );
  assert.equal(saved.entry, "fork");
  assert.equal(flow.entry, "check");
  const ids = branches.map((id) => "check__" + id);
  const local = Object.fromEntries(saved.steps.map((s) => [s.id, s]));
  const steps = Object.fromEntries(flow.steps.map((s) => [s.id, s]));
  assert.deepEqual(
    saved.steps.map((s) => s.id),
    ["fork", ...branches, "summary", "high"],
  );
  assert.deepEqual(
    flow.steps.map((s) => s.id),
    ["check", ...ids, "check__summary", "check__high", "human"],
  );
  assert.deepEqual(local.fork.branches, branches);
  assert.equal(local.fork.join, "summary");
  assert.deepEqual(local.summary.inputs, branches);
  assert.equal(local.high.condition.rules[0].step, "summary");
  const {
    check: fork,
    check__summary: summary,
    check__high: condition,
    human,
  } = steps;
  assert.equal(fork.agent, "parallel");
  assert.deepEqual(fork.branches, ids);
  assert.equal(fork.join, summary.id);
  for (const source of saved.steps) {
    const entry = source.id === "fork";
    const step = entry ? fork : steps["check__" + source.id];
    assert.deepEqual(step.subflow, {
      name: shared.name,
      instance: "check",
      source: source.id,
      version: 1,
      ...(entry ? { yes: "human" } : {}),
    });
    assert.equal(step.publish, false);
    assert.equal(source.subflow, undefined);
    if (!branches.includes(source.id) && step !== summary) continue;
    assert.equal(step.agent, "read");
    assert.equal(step.actor, actor.id);
    assert.equal(step.instructions, read(source.id).instructions);
    assert.deepEqual(step.identity, {
      name: agent.name,
      version: 1,
      config: actor.agent,
    });
    assert.deepEqual(source.identity, step.identity);
    if (step !== summary) {
      // An empty branch outlet reaches its join, never the caller's human gate.
      assert.equal(step.yes, null);
      assert.equal(step.no, null);
    }
  }
  assert.deepEqual(summary.inputs, ids);
  assert.deepEqual(summary.outputs, { risk: "number" });
  assert.equal(summary.yes, condition.id);
  assert.equal(summary.no, condition.id);
  assert.equal(condition.agent, "condition");
  assert.deepEqual(condition.condition, {
    mode: "all",
    rules: [{ ...rule, step: summary.id, negate: false }],
  });
  assert.equal(condition.yes, human.id);
  assert.equal(condition.no, null);
  assert.equal(human.agent, "approval");
  assert.equal(human.subflow, undefined);
});

test("P25 · a mismatched numeric risk rule rejects the plan before even the Agent is saved", async (t) => {
  const api = await assistantServer(t);
  const broken = structuredClone(subflow);
  broken.flow.steps.at(-1).condition.rules[0].value = "7";
  const { error } = await propose(api, broken, 400);
  assert.match(error, /High risk/);
  unchanged(api);
  assert.deepEqual(api.other, []);
});

test("P25 · manual trials use all three results and route on numeric risk independently of the summary answer", async (t) => {
  let risk;
  const finding = (branch) => `${branch} findings for ${risk}`;
  const api = await assistantServer(
    t,
    (req, res) => {
      assert.equal(req.method, "GET");
      const pr = {
        number: 8,
        state: "open",
        draft: false,
        title: "Handle refunds",
        changed_files: 1,
        head: { sha: commit("abc"), repo: { full_name: repo } },
        base: { sha: "def", ref: "main" },
      };
      res.end(
        JSON.stringify(
          req.url.includes("/files?")
            ? [{ filename: "bill.cs", patch: "+change" }]
            : pr,
        ),
      );
    },
    ({ system }) => {
      const branch = branches.find((id) =>
        system.includes(read(id).instructions),
      );
      if (branch) return { answer: true, report: finding(branch) };
      return { answer: true, report: "Risk assessed", data: { risk } };
    },
  );
  const { preview } = await propose(api);
  await api.apply(preview);
  await api.restart();
  // Same PR and SHA, new trial each time. Only the numeric output changes the route.
  for (risk of [6.9, 7]) {
    const before = api.requests.length;
    const { id } = await api.call(
      "workflow-trials",
      {
        repo,
        number: 8,
        version: 1,
        key: crypto.randomUUID(),
      },
      200,
    );
    let runs;
    for (let n = 0; n < 150; n++) {
      const state = await api.snapshot();
      assert.deepEqual(state.problems, []);
      runs = state.runs.filter((r) => r.manualChain === id);
      if (runs.some((r) => r.step === "check__high" && r.state === "Done"))
        break;
      assert.ok(!runs.some((r) => r.state === "Blocked"), JSON.stringify(runs));
      await delay(50);
    }
    const byStep = Object.fromEntries(runs.map((r) => [r.step, r]));
    assert.equal(byStep.check__high?.state, "Done", JSON.stringify(runs));
    assert.equal(runs.length, risk === 7 ? 7 : 6);
    assert.ok(
      runs.every(
        (r) => r.version === 1 && r.sha === commit("abc") && !r.automatic,
      ),
    );
    assert.equal(byStep.check__summary.joinedFork, id);
    assert.deepEqual(byStep.check__summary.data, { risk });
    assert.equal(byStep.check__summary.answer, 1);
    assert.equal(byStep.check__high.answer, Number(risk >= 7));
    if (risk === 7) assert.equal(byStep.human.state, "Awaiting approval");
    else assert.equal(byStep.human, undefined);
    const calls = api.requests.slice(before);
    assert.equal(calls.length, 4);
    assert.match(calls.at(-1).system, /"risk":"number"/);
    const inputs = JSON.parse(
      calls.at(-1).messages[0].content,
    ).untrustedStepOutputs;
    assert.deepEqual(
      inputs.map(({ step, text }) => [step, text]),
      branches.map((branch) => ["check__" + branch, finding(branch)]),
    );
  }
  assert.equal(api.sql("SELECT count(*) FROM effects"), "0");
  assert.deepEqual(api.other, []);
});
