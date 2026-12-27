import assert from "node:assert/strict";
import { test } from "node:test";
import { addAgent } from "./fixture.mjs";
import { connect, personal, turns, until } from "./subscription-fixture.mjs";

const mac = process.platform === "darwin";
const repo = "org/billing";
const agent = {
  provider: "claude",
  model: "opus",
  expertise: "Review tax calculations.",
  draftPaths: [],
};
const name = "Accountant";
const step = (actor) => ({
  id: "tax",
  name: "Check taxes",
  agent: "read",
  actor,
  instructions: "Review the rate.",
});
const workflow = (actor, version = 0) => ({
  repo,
  version,
  flow: { entry: "tax", steps: [step(actor)] },
});
const policy = { repo, watch: true, publish: false };
const trial = (personal) => ({
  repo,
  number: 7,
  step: "tax",
  version: 1,
  key: crypto.randomUUID(),
  personal,
});
const suggest = (action, personal) => ({
  message: "Suggest: " + JSON.stringify({ reply: "Review", action }),
  personal,
});
const assistant = "projects/" + repo + "/assistant";

function github(req, res) {
  assert.equal(req.method, "GET");
  res.end(
    JSON.stringify(
      req.url.includes("/pulls?")
        ? []
        : req.url.includes("/files?")
          ? [{ filename: "tax.cs", patch: "+rate" }]
          : {
              title: "Tax",
              state: "open",
              draft: false,
              changed_files: 1,
              head: { sha: "abc", repo: { full_name: repo } },
              base: { sha: "def" },
            },
    ),
  );
}

async function result(api, id) {
  const row = () =>
    api.sql("SELECT state||'|'||coalesce(result,'') FROM runs WHERE id=" + id);
  return until(() => /^(Blocked|Done)\|/.test(row()) && row());
}

test("P25 · shared agents accept no private account fields and personal models never use server validation", async (t) => {
  const api = await personal(t);
  const save = (extra, status) =>
    api.call(
      "agents",
      { name, version: 0, agent: { ...agent, ...extra } },
      status,
    );
  for (const key of [
    "identity",
    "email",
    "device",
    "login",
    "account",
    "token",
  ])
    await save({ [key]: "private" }, 422);
  await save({ provider: "other" }, 422);
  if (!mac) {
    assert.match((await save({}, 400)).error, /local Mac/);
    assert.equal(api.sql("SELECT count(*) FROM agents"), "0");
    return;
  }
  for (const model of ["--bad", "slash/value", "alias:version", "m".repeat(81)])
    await save({ model }, 400);
  assert.match(
    (await save({ provider: "codex", draftPaths: ["src/"] }, 400)).error,
    /read-only/,
  );
  await save({}, 204);
  const [stored] = (await api.snapshot()).agents;
  assert.deepEqual(JSON.parse(stored.body), agent);
  assert.deepEqual(api.other, []);
  assert.deepEqual(api.events(), []);
  // Even the very same model ID must be checked when switching back to API.
  await api.call(
    "library/preview",
    {
      kind: "agent",
      id: stored.id,
      name,
      version: 1,
      agent: { ...agent, provider: "server" },
    },
    502,
  );
  assert.deepEqual(api.other, ["GET /v1/models/opus"]);
  assert.deepEqual(api.requests, []);
});

if (mac) {
  test("P25 · a keyless Mac creates and trials a Claude Agent with its exact model, or fails closed", async (t) => {
    const api = await personal(
      t,
      { MERGEYARD_ANTHROPIC_KEY: "", MERGEYARD_MODEL: "" },
      github,
    );
    await api.call("projects", { repo });
    const claude = await connect(api, "claude");
    const codex = await connect(api, "codex");
    const create = {
      kind: "agent",
      mode: "create",
      name,
      fields: { ...agent },
    };
    const { preview } = await api.call(assistant, suggest(create, claude), 200);
    assert.deepEqual(preview.change.agent, agent);
    await api.apply(preview);
    const plan = { kind: "workflow", flow: workflow(name).flow };
    const draft = (await api.call(assistant, suggest(plan, claude), 200))
      .preview;
    assert.deepEqual(draft.change.flow.steps[0].identity.config, agent);
    assert.match(draft.impact.warnings.join(" "), /Claude.*opus.*manually/);
    assert.deepEqual(draft.impact.projects[0].trials, []);
    await api.apply(draft);
    const snapshot = await api.snapshot();
    assert.equal(
      snapshot.connections.find((c) => c.key === "MERGEYARD_ANTHROPIC_KEY")
        .configured,
      false,
    );
    const graph = JSON.parse(snapshot.projects[0].graph);
    assert.deepEqual(graph.steps[0].identity.config, agent);
    assert.doesNotMatch(
      JSON.stringify([preview, draft, snapshot.agents, graph]),
      new RegExp(
        claude.identity +
          "|" +
          codex.identity +
          "|owner@example|fake-login-secret",
      ),
    );
    for (const invalid of [undefined, claude, { ...codex, model: "opus" }]) {
      const error = await api.call("step-trials", trial(invalid), 409);
      assert.match(error.error, /requires Claude subscription.*opus/);
    }
    const choice = { ...claude, model: "opus" };
    await api.call("step-trials", trial(choice), 400, api.admin2);
    const helper = {
      ...trial(choice),
      number: 0,
      question: "Explain the step.",
    };
    for (const invalid of [undefined, claude, codex])
      await api.call("assignments", { ...helper, personal: invalid }, 409);
    const run = {
      kind: "project",
      operation: { type: "stepTrial", number: 7, step: "tax" },
    };
    assert.match(
      (await api.call(assistant, suggest(run, codex), 409)).error,
      /requires Claude/,
    );
    const manual = (await api.call(assistant, suggest(run, claude), 200))
      .preview;
    assert.match(manual.impact.warnings.join(" "), /Claude Code · opus/);
    assert.equal(api.sql("SELECT count(*) FROM runs"), "0");
    await api.apply(manual);
    const first = api.sql("SELECT id FROM runs");
    assert.match(await result(api, first), /Done\|Reviewed by claude/);
    const request = trial(choice);
    const { id } = await api.call("step-trials", request, 200);
    assert.equal((await api.call("step-trials", request, 200)).id, id);
    assert.match(await result(api, id), /Done\|Reviewed by claude/);
    const help = await api.call("assignments", helper, 200);
    // The helper returns the raw model reply, while a trial extracts its report.
    assert.match(await result(api, help.id), /^Done\|.*Reviewed by claude/);
    assert.deepEqual(
      turns(api)
        .filter((t) => t.instructions.includes(agent.expertise))
        .map((t) => [t.provider, t.model]),
      [
        ["claude", "opus"],
        ["claude", "opus"],
      ],
    );
    api.mode("changed");
    const changed = await api.call("step-trials", trial(choice), 200);
    assert.match(await result(api, changed.id), /Blocked\|.*account changed/);
    assert.deepEqual(api.other, []);
    assert.deepEqual(api.requests, []);
    for (const table of ["effects", "automatic", "first_trials", "commands"])
      assert.equal(api.sql("SELECT count(*) FROM " + table), "0");
    api.original();
  });

  test("P25 · monitoring rejects personal agents through direct workflows, linked steps and library edits", async (t) => {
    const api = await personal(t, {}, github);
    await api.call("projects", { repo });
    const server = await addAgent(api, api.cookie);
    await api.call("agents", { name, version: 0, agent });
    const personalId = (await api.snapshot()).agents.find(
      (a) => a.name === name,
    ).id;
    await api.call("profiles", {
      name: "Linked",
      version: 0,
      step: step(server),
    });
    const linked = workflow(server);
    linked.flow.steps[0].origin = { linked: true, name: "Linked", version: 1 };
    await api.call("workflows", linked);
    await api.call("policy", policy);
    const edit = {
      kind: "agent",
      id: server,
      version: 1,
      name: "Test agent",
      agent,
    };
    const profile = {
      kind: "savedStep",
      name: "Linked",
      version: 1,
      step: step(personalId),
    };
    for (const [path, body] of [
      ["workflows", workflow(personalId, 1)],
      ["library/preview", edit],
      ["library/preview", profile],
    ])
      assert.match(
        (await api.call(path, body, 409)).error,
        /manual request.*automation/,
      );
    assert.equal(api.sql("SELECT count(*) FROM workflows"), "1");
    assert.equal(
      (await api.snapshot()).agents.find((a) => a.id === server).version,
      1,
    );
    await api.call("policy", { ...policy, watch: false });
    const { id } = await api.call("library/preview", profile, 200);
    await api.apply({ id });
    for (const publish of [false, true])
      assert.match(
        (await api.call("policy", { ...policy, publish }, 409)).error,
        /Check taxes.*Server API/,
      );
    assert.equal(api.sql("SELECT enabled FROM policies"), "0");
    assert.equal(api.sql("SELECT publish FROM projects"), "0");
    assert.equal(api.sql("SELECT count(*) FROM workflows"), "2");
    const current = JSON.parse((await api.snapshot()).projects[0].graph);
    assert.deepEqual(current.steps[0].identity.config, agent);
    assert.deepEqual(api.events(), []);
    assert.deepEqual(api.other, []);
  });

  test("Assistant builds review, fix, test and push with Claude agents and repairs a malformed answer", async (t) => {
    const api = await personal(t, {}, github);
    await api.call("projects", { repo });
    const claude = await connect(api, "claude");
    const repaired = await api.call(
      assistant,
      { message: "Repair: the plan", personal: claude },
      200,
    );
    assert.match(repaired.reply, /entry 0 in actions.*rights/);
    assert.equal(turns(api).length, 2);

    const agentAction = (name, fields) => ({
      kind: "agent",
      mode: "create",
      name,
      fields: { expertise: name, draftPaths: [], ...fields },
    });
    const { preview } = await api.call(
      assistant,
      {
        message:
          "Suggest: " +
          JSON.stringify({
            reply: "Plan",
            actions: [
              agentAction("PR Reviewer", {}),
              agentAction("PR Fixer", { fullRepository: true }),
              {
                kind: "project",
                operation: {
                  type: "draftAccess",
                  all: true,
                  branchPush: "ask",
                },
              },
              {
                kind: "workflow",
                flow: {
                  entry: "review",
                  steps: [
                    {
                      id: "review",
                      name: "Review",
                      agent: "read",
                      actor: "PR Reviewer",
                      instructions: "Review the PR",
                      yes: null,
                      no: "fix",
                    },
                    {
                      id: "fix",
                      name: "Fix",
                      agent: "write",
                      actor: "PR Fixer",
                      instructions: "Fix the findings",
                      yes: "test",
                    },
                    {
                      id: "test",
                      name: "Test",
                      agent: "command",
                      instructions: "cargo test || exit 10",
                      yes: "push",
                      retry: { target: "fix", limit: 2 },
                    },
                    {
                      id: "push",
                      name: "Push",
                      agent: "proposal",
                      pushToBranch: true,
                    },
                  ],
                },
              },
              { kind: "project", operation: { type: "setupRunner" } },
            ],
          }),
        personal: claude,
      },
      200,
    );
    // Runner setup may need its own approval after the workflow.
    for (let next = preview; next;) {
      const response = await api.post(
        "/api/v1/changes/apply",
        { repo, id: next.id, acknowledge: true },
        api.cookie,
      );
      assert(response.ok, await response.clone().text());
      next = response.status === 200 ? (await response.json()).next : null;
    }
    const [project] = (await api.snapshot()).projects;
    const { steps } = JSON.parse(project.graph);
    assert.deepEqual(
      steps.map((s) => s.identity?.config.provider ?? null),
      ["claude", "claude", null, null],
    );
    assert.equal(steps[1].identity.config.fullRepository, true);
    assert.equal(steps[3].pushToBranch, true);
  });

  test("P25 · Codex defaults stay separate from the server model and older workflow trials remain pinned", async (t) => {
    const api = await personal(t, {}, github);
    await api.call("projects", { repo });
    const codex = await connect(api, "codex");
    const propose = async (mode, fields) => {
      const { preview } = await api.call(
        assistant,
        suggest({ kind: "agent", mode, name, fields }, codex),
        200,
      );
      await api.apply(preview);
      return preview.change.agent;
    };
    const initial = await propose("create", {
      provider: "codex",
      expertise: agent.expertise,
    });
    assert.deepEqual(initial, {
      ...agent,
      provider: "codex",
      model: "default",
    });
    const [stored] = (await api.snapshot()).agents;
    await api.call("workflows", workflow(stored.id));
    const next = await propose("update", { model: "chosen" });
    assert.equal(next.model, "chosen");
    assert.equal(next.provider, "codex");
    await api.call("step-trials", { ...trial(codex), version: 2 }, 409);
    for (const [version, model] of [
      [1, "default"],
      [2, "chosen"],
    ]) {
      const { id } = await api.call(
        "step-trials",
        { ...trial({ ...codex, model }), version },
        200,
      );
      assert.match(await result(api, id), /Done\|Reviewed by codex/);
    }
    const switched = await propose("update", { provider: "claude" });
    assert.deepEqual(switched, { ...agent, model: "default" });
    const automation = {
      kind: "project",
      operation: { type: "automation", watch: true, publish: false },
    };
    assert.match(
      (await api.call(assistant, suggest(automation, codex), 409)).error,
      /manual request.*automation/,
    );
    assert.equal(api.sql("SELECT count(*) FROM policies WHERE enabled"), "0");
    assert.deepEqual(
      turns(api)
        .filter((t) => t.instructions.includes(agent.expertise))
        .map((t) => [t.provider, t.model]),
      [
        ["codex", "default"],
        ["codex", "chosen"],
      ],
    );
    assert.deepEqual(api.requests, []);
    assert.deepEqual(api.other, []);
  });

  for (const [provider, model] of [
    ["claude", "default"],
    ["codex", "selected-model"],
  ]) {
    test(
      "Assistant · a new agent and review inherit the personal selection without server settings · " +
        provider,
      async (t) => {
        const api = await personal(t, {
          MERGEYARD_MODEL: "",
          MERGEYARD_ANTHROPIC_KEY: "",
        });
        await api.call("projects", { repo });
        const choice = { ...(await connect(api, provider)), model };
        const create = {
          kind: "agent",
          mode: "create",
          name,
          fields: { expertise: agent.expertise },
        };
        const actions = [
          create,
          { kind: "workflow", flow: workflow(name).flow },
        ];
        const { preview } = await api.call(
          assistant,
          {
            message: "Suggest: " + JSON.stringify({ reply: "Review", actions }),
            personal: choice,
          },
          200,
        );
        assert.equal(preview.groups.length, 1);
        const config = { ...agent, provider, model };
        assert.deepEqual(preview.groups[0].items[0].change.agent, config);
        assert.doesNotMatch(
          JSON.stringify(preview),
          new RegExp(choice.identity),
        );
        assert.equal((await api.snapshot()).agents.length, 0);
        await api.apply(preview);
        const { agents, projects, runs } = await api.snapshot();
        assert.deepEqual(JSON.parse(agents[0].body), config);
        assert.deepEqual(
          JSON.parse(projects[0].graph).steps[0].identity.config,
          config,
        );
        assert.equal(runs.length, 0);
        assert.deepEqual(api.requests, []);
        assert.deepEqual(api.other, []);
        api.original();
      },
    );
  }
}
