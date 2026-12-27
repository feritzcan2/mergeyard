import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/billing";

test("P25 · an agent is Claude Code with one model name and no account of its own", async (t) => {
  const api = await assistantServer(t);
  const agent = { expertise: "Review tax calculations.", draftPaths: [] };
  const save = (extra, status, name = "Accountant") =>
    api.call(
      "agents",
      { name, version: 0, agent: { ...agent, ...extra } },
      status,
    );
  for (const key of ["identity", "email", "device", "account", "token"])
    await save({ [key]: "private" }, 422);
  await save({ provider: "other" }, 422);
  assert.match(
    (await save({ provider: "codex", model: "x" }, 400)).error,
    /Codex agents cannot run yet/,
  );
  for (const model of ["--bad", "a b", "m".repeat(200)])
    await save({ provider: "claude", model }, 400);
  await save({ provider: "claude", model: "opus" });
  // An agent of the earlier server model goes on as Claude Code.
  await save({ provider: "server", model: "claude-opus-5" }, 204, "Old");
  assert.deepEqual(
    (await api.snapshot()).agents.map((a) => {
      const { provider, model } = JSON.parse(a.body);
      return [a.name, provider, model];
    }),
    [
      ["Accountant", "claude", "opus"],
      ["Old", "claude", "claude-opus-5"],
    ],
  );
  assert.deepEqual(api.other, []);
});

test("Assistant builds review, fix, test and push after correcting a refused plan", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const agent = (name, fields) => ({
    kind: "agent",
    mode: "create",
    name,
    fields: { expertise: name, draftPaths: [], ...fields },
  });
  const plan = (reviewer) => ({
    reply: "Plan",
    actions: [
      agent("PR Reviewer", reviewer),
      agent("PR Fixer", { fullRepository: true }),
      {
        kind: "project",
        operation: { type: "draftAccess", all: true, branchPush: "ask" },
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
      { kind: "project", operation: { type: "prepareEnvironment" } },
    ],
  });
  const answers = [plan({ rights: "all" }), plan({})];
  api.responses.set("Build it", () => answers.shift());
  const { preview } = await api.ask(repo, "Build it");
  assert.equal(api.requests.length, 2);
  assert.match(api.requests[1].messages[1].content, /Edit 1 of 5.*rights/);
  let last = preview;
  while (last) {
    const response = await api.post(
      "/api/v1/changes/apply",
      { repo, id: last.id, acknowledge: true },
      api.cookie,
    );
    assert(response.ok, await response.clone().text());
    last = response.status === 200 ? (await response.json()).next : null;
  }
  const [project] = (await api.snapshot()).projects;
  const { steps } = JSON.parse(project.graph);
  assert.deepEqual(
    steps.map((s) => s.identity?.config.provider ?? null),
    ["claude", "claude", null, null],
  );
  assert.equal(steps[1].identity.config.fullRepository, true);
  assert.equal(steps[3].pushToBranch, true);
  assert.equal(api.sql("SELECT count(*) FROM preparations"), "1");
});

test("The default agent fills in what an agent and Assistant do not choose", async (t) => {
  const api = await assistantServer(t);
  const choose = (body, status = 204) =>
    api.call("agents/default", body, status);
  assert.deepEqual((await api.snapshot()).defaultAgent, []);
  for (const model of ["", "--bad", "a b"]) await choose({ model }, 400);
  await choose({ model: "opus", effort: "huge" }, 422);
  await choose({ model: "opus", token: "x" }, 422);
  await choose({ model: "opus", effort: "high" });
  assert.deepEqual((await api.snapshot()).defaultAgent, [
    { model: "opus", effort: "high" },
  ]);
  await api.call("projects", { repo });
  const turn = async (message) => {
    api.responses.set(message, { reply: "Hello", actions: [] });
    await api.ask(repo, message);
    const { model, effort } = api.computer.ops
      .filter((o) => o.op === "claude")
      .at(-1).turn;
    return { model, effort };
  };
  assert.deepEqual(await turn("One"), { model: "opus", effort: "high" });
  // The next conversation uses a new choice.
  await choose({ model: "default" });
  assert.deepEqual(await turn("Two"), { model: "default", effort: undefined });
});
