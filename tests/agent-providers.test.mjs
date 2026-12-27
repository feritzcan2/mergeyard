import assert from "node:assert/strict";
import { test } from "node:test";
import { describeAgentModel, usedModel } from "../ui/model.ts";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/billing";

test("P25 · an agent is one program with one model name and no account of its own", async (t) => {
  const api = await assistantServer(t);
  const agent = { expertise: "Review tax calculations." };
  const save = (extra, status, name = "Accountant") =>
    api.call(
      "agents",
      { name, version: 0, agent: { ...agent, ...extra } },
      status,
    );
  for (const key of ["identity", "email", "device", "account", "token"])
    await save({ [key]: "private" }, 422);
  await save({ provider: "other" }, 422);
  for (const model of ["--bad", "a b", "m".repeat(200)])
    await save({ provider: "claude", model }, 400);
  await save({ provider: "claude", model: "opus" });
  await save({ provider: "codex", model: "gpt-6-luna" }, 204, "Builder");
  // An agent of the earlier server model goes on as Claude Code.
  await save({ provider: "server", model: "claude-opus-5" }, 204, "Old");
  assert.deepEqual(
    (await api.snapshot()).agents.map((a) => {
      const { provider, model } = JSON.parse(a.body);
      return [a.name, provider, model];
    }),
    [
      ["Accountant", "claude", "opus"],
      ["Builder", "codex", "gpt-6-luna"],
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
    fields: { expertise: name, ...fields },
  });
  const plan = (reviewer) => ({
    reply: "Plan",
    actions: [
      agent("PR Reviewer", reviewer),
      agent("PR Fixer"),
      {
        kind: "workflow",
        flow: {
          entry: "review",
          steps: [
            {
              id: "review",
              name: "Review",
              type: "read",
              actor: "PR Reviewer",
              instructions: "Review the PR",
              yes: null,
              no: "fix",
            },
            {
              id: "fix",
              name: "Fix",
              type: "write",
              actor: "PR Fixer",
              instructions: "Fix the findings",
              pushToBranch: true,
              yes: "test",
            },
            {
              id: "test",
              name: "Test",
              type: "command",
              instructions: "cargo test || exit 10",
              retry: { target: "fix", limit: 2 },
            },
          ],
        },
      },
    ],
  });
  const answers = [plan({ rights: "all" }), plan({})];
  api.responses.set("Build it", () => answers.shift());
  const { preview } = await api.ask(repo, "Build it");
  assert.equal(api.requests.length, 2);
  assert.match(api.requests[1].messages[1].content, /Edit 1 of 3.*rights/);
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
    ["claude", "claude", null],
  );
  assert.equal(steps[1].pushToBranch, true);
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
    { provider: "claude", model: "opus", effort: "high" },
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
  // It never stays open what runs.
  await choose({ model: "default" });
  assert.deepEqual(await turn("Two"), { model: "opus", effort: "medium" });
  // This computer has an earlier program. It is not asked for what it cannot
  // do, and its connection stays.
  await choose({ provider: "codex", model: "default" });
  api.responses.set("Three", { reply: "Hello", actions: [] });
  await assert.rejects(api.ask(repo, "Three"), /too old to run Codex/);
  assert(api.computer.ops.every((o) => o.op !== "agent"));
});

test("P25 · an agent always names its model, also after Assistant changes its program", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const saved = async () =>
    Object.fromEntries(
      (await api.snapshot()).agents.map((a) => {
        const { provider, model, effort } = JSON.parse(a.body);
        return [a.name, [provider, model, effort]];
      }),
    );
  const create = (name, agent) =>
    api.call("agents", {
      version: 0,
      name,
      agent: { expertise: "Review", ...agent },
    });
  await api.call("agents/default", { model: "opus", effort: "high" });
  await create("Reviewer", { model: "sonnet", effort: "low" });
  await create("Follower", { model: "default" });
  // Nobody knows yet what Codex offers.
  await create("Early", { provider: "codex", model: "default" });
  assert.deepEqual((await saved()).Early, ["codex", "default", undefined]);
  const model = (id, usual, effort) => ({ id, usual, effort, efforts: [] });
  const models = [model("gpt-a", false, "low"), model("gpt-b", true, "medium")];
  const agents = JSON.stringify([{ id: "codex", version: "1", models }]);
  api.sql(`UPDATE computers SET agents='${agents}'`);

  api.responses.set("Use Codex", {
    reply: "Plan",
    actions: [
      {
        kind: "agent",
        mode: "update",
        name: "Reviewer",
        fields: { provider: "codex" },
      },
    ],
  });
  const { preview } = await api.ask(repo, "Use Codex");
  // The review says it before anyone accepts.
  assert.match(JSON.stringify(preview), /Model changes from sonnet to gpt-b/);
  const response = await api.post(
    "/api/v1/changes/apply",
    { repo, id: preview.id, acknowledge: true },
    api.cookie,
  );
  assert(response.ok, await response.clone().text());
  const now = await saved();
  assert.deepEqual(now.Reviewer, ["codex", "gpt-b", "medium"]);
  assert.deepEqual(now.Follower, ["claude", "default", undefined]);

  // Who followed the default agent keeps its model when that changes its
  // program. What was open before a computer told its models is named too.
  await api.call("agents/default", { provider: "codex", model: "gpt-a" });
  assert.deepEqual((await api.snapshot()).defaultAgent, [
    { provider: "codex", model: "gpt-a", effort: "low" },
  ]);
  assert.deepEqual((await saved()).Follower, ["claude", "opus", "high"]);
  await api.call("agents/default", { model: "opus" });
  assert.deepEqual((await saved()).Early, ["codex", "gpt-a", "low"]);
});

test("Assistant can run with its own model, and follows the default agent again", async (t) => {
  const api = await assistantServer(t);
  const own = (body, status = 204) =>
    api.call("agents/assistant", body, status);
  await api.call("projects", { repo });
  await api.call("agents/default", { model: "opus", effort: "high" });
  const turn = async (message) => {
    api.responses.set(message, { reply: "Hello", actions: [] });
    await api.ask(repo, message);
    const { model, effort } = api.computer.ops
      .filter((o) => o.op === "claude")
      .at(-1).turn;
    return { model, effort };
  };
  assert.deepEqual((await api.snapshot()).assistantAgent, []);
  await own({ model: "--bad" }, 400);
  await own({ model: "opus", token: "x" }, 422);
  await own({ model: "haiku" });
  const saved = await api.snapshot();
  assert.deepEqual(saved.assistantAgent, [
    { provider: "claude", model: "haiku", effort: null },
  ]);
  assert.equal(saved.defaultAgent[0].model, "opus");
  assert.deepEqual(await turn("One"), { model: "haiku", effort: "high" });
  await own({ model: "default", effort: "low" });
  assert.deepEqual(await turn("Two"), { model: "opus", effort: "low" });
  // A new default program does not change what Assistant runs with.
  await api.call("agents/default", { provider: "codex", model: "gpt" });
  assert.deepEqual(await turn("Kept"), { model: "opus", effort: "low" });
  await api.call("agents/default", { model: "opus", effort: "high" });
  await own({ provider: "codex", model: "gpt" });
  api.responses.set("Three", { reply: "Hello", actions: [] });
  await assert.rejects(api.ask(repo, "Three"), /too old to run Codex/);
  await own(null);
  assert.deepEqual((await api.snapshot()).assistantAgent, []);
  assert.deepEqual(await turn("Four"), { model: "opus", effort: "high" });
});

test("P25 · agents that an earlier version saved are shown as Claude Code", () => {
  const shown = (provider) =>
    describeAgentModel(usedModel({ provider, model: "opus", effort: "high" }));
  const expected = shown("claude");
  assert.match(expected, /^Claude Code · /);
  for (const earlier of ["server", null, undefined])
    assert.equal(shown(earlier), expected);
});
