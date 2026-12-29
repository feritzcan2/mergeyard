import test from "node:test";
import assert from "node:assert/strict";
import { firstTrial } from "./first-fixture.mjs";
import { assistantServer } from "./assistant-fixture.mjs";

const rule = (field, value, op = "equals", negate = false) => ({
  field,
  value,
  op,
  negate,
});
const prior = (step, value) => ({ ...rule("outcome", value), step });
const check = (id, rules, settings = {}) => ({
  id,
  name: id,
  type: "condition",
  condition: { mode: "all", rules },
  ...settings,
});
const graph = (steps) => ({ entry: steps[0].id, steps });
const held = async (api, name, answer) => {
  const {
    runs: [r],
  } = await api.wait((s) => s.runs[0]?.state === "Trial ready");
  assert.equal(r.step, name);
  assert.equal(r.trialAnswer, answer);
  assert.equal(r.answer, null);
  return r;
};

test("P24B · PR metadata, paginated paths, renames, multiple independent returns and earlier decisions survive a restart", async (t) => {
  const pages = [];
  const api = await firstTrial(t, undefined, {
    count: 101,
    files: (url) => {
      const page = Number(
        new URL(url, "http://fixture").searchParams.get("page"),
      );
      pages.push(page);
      return page === 1
        ? Array.from({ length: 100 }, (_, i) => ({
            filename: "src/" + i + ".ts",
            status: "modified",
          }))
        : [
            {
              filename: "new.ts",
              status: "renamed",
              previous_filename: "billing/old.ts",
            },
          ];
    },
  });
  const { repo, gate, post, heads, accept, restart, calls, posts } = api;
  const a = check(
    "first",
    [
      rule("base", "main"),
      rule("head", "feature/", "startsWith"),
      rule("title", "invoice", "contains"),
      rule("label", "internal", "equals", true),
      rule("author", "DEV"),
      rule("path", "billing/", "startsWith"),
      rule("path", ".sql", "endsWith", true),
    ],
    { yes: "second" },
  );
  const b = check("second", [rule("author", "tom")], {
    retry: { target: "second", limit: 1 },
    no: "third",
  });
  const c = check("third", [prior("first", "no"), rule("label", "finance")], {
    retry: { target: "buffer", limit: 2 },
    no: "join",
  });
  c.condition.mode = "any";
  const buffer = check("buffer", [prior("second", "no")], { yes: "third" });
  const d = check(
    "join",
    [
      prior("first", "yes"),
      prior("second", "no"),
      prior("third", "no"),
      rule("label", "Billing"),
    ],
    { yes: "gate" },
  );
  assert.equal(
    await post("workflows", {
      repo,
      version: 1,
      flow: graph([a, b, c, buffer, d, gate]),
    }),
    204,
  );
  heads.set(1, "sha-condition");
  for (const [step, value] of [
    ["first", 1],
    ["second", 0],
    ["third", 0],
    ["buffer", 1],
    ["join", 1],
  ]) {
    const r = await held(api, step, value);
    if (step === "buffer") await restart();
    assert.equal(await accept(r), 204);
  }
  const { runs } = await api.wait(
    (s) => s.runs[0]?.state === "Awaiting approval",
  );
  assert.deepEqual(
    runs
      .slice()
      .reverse()
      .map((r) => r.step),
    [
      "first",
      "second",
      "second",
      "third",
      "buffer",
      "third",
      "buffer",
      "third",
      "join",
      "gate",
    ],
  );
  assert.equal(
    runs.filter((r) => r.result?.includes("Retry limit reached")).length,
    2,
  );
  assert.deepEqual(pages, [1, 2, 1, 2]);
  assert.deepEqual([calls.length, posts.length], [0, 0]);
});

test("P24B · incomplete path list blocks even a negation and cannot release No", async (t) => {
  const api = await firstTrial(t, undefined, {
    count: 2,
    files: () => [{ filename: "readme.md" }],
  });
  const a = check("paths", [rule("path", "docs/", "startsWith", true)], {
    no: "gate",
    yes: "gate",
  });
  assert.equal(
    await api.post("workflows", {
      repo: api.repo,
      version: 1,
      flow: graph([a, api.gate]),
    }),
    204,
  );
  api.heads.set(1, "sha-condition");
  const { runs } = await api.wait((s) => s.runs[0]?.state === "Blocked");
  assert.equal(runs.length, 1);
  assert.match(runs[0].result, /incomplete/);
  assert.equal(runs[0].answer, null);
  assert.deepEqual([api.posts.length, api.calls.length], [0, 0]);
});

test("P24B · ordinary cycles and missing decisions are rejected, and a review may repeat on a retry path", async (t) => {
  const api = await firstTrial(t);
  const { gate, step, repo, post } = api;
  const a = check("a", [rule("author", "dev")], { yes: "gate" });
  const retry = { target: "a", limit: 1 };
  const gateTo = (yes) => ({ ...gate, yes });
  const b = check("b", [prior("a", "yes")], { yes: "gate" });
  const publish = { ...step, no: null, yes: "gate" };
  for (const flow of [
    graph([a, gateTo("a")]),
    graph([{ ...a, retry: { target: "gate", limit: 1 } }, gate]),
    graph([{ ...a, yes: "b", no: "gate" }, b, { ...gate, yes: "b" }]),
    graph([
      { ...a, yes: "b", no: "gate" },
      b,
      check("gate", [prior("b", "yes")]),
    ]),
    graph([check("a", [prior("missing", "yes")])]),
    graph([check("a", [])]),
    graph([check("a", [rule("path", "")])]),
    graph([check("a", [rule("author", "dev")], { instructions: "arbitrary" })]),
  ]) {
    assert.equal(
      await post("workflows", { repo, version: 1, flow }),
      400,
      JSON.stringify(flow),
    );
  }
  assert.equal((await api.snapshot()).projects[0].workflow, 1);
  // A publishing review can sit on a retry path, also behind a merge.
  const repeated = [
    graph([{ ...a, yes: "policy" }, publish, { ...gate, retry }]),
    {
      entry: "a",
      merged: [{ branch: "main", entry: "gate" }],
      steps: [
        a,
        { ...gate, retry: { target: "later", limit: 2 } },
        {
          ...gate,
          id: "later",
          yes: "gate",
          retry: { target: "policy", limit: 1 },
        },
        { ...publish, yes: "later" },
      ],
    },
  ];
  for (const [i, flow] of repeated.entries())
    assert.equal(
      await post("workflows", { repo, version: i + 1, flow }),
      204,
      JSON.stringify(flow),
    );
});

test("P24B · Assistant resolves named decisions, merges branches and preserves a valid draft on an invalid turn", async (t) => {
  const api = await assistantServer(t),
    repo = "org/billing";
  await api.call("projects", { repo });
  const start = check("a", [rule("base", "main")], {
    name: "Destination",
    yes: "review",
    no: "hold",
  });
  const hold = {
    id: "hold",
    name: "Later",
    type: "wait",
    delayMinutes: 20,
    yes: "review",
  };
  const review = {
    id: "review",
    name: "Release?",
    type: "approval",
    instructions: "Approve?",
  };
  api.suggest("branch", {
    kind: "workflow",
    flow: graph([start, hold, review]),
  });
  let { preview, thread } = await api.ask(repo, "branch");
  const next = (message, status) =>
    api.call(
      "projects/" + repo + "/assistant",
      { message, prior: preview.id, thread },
      status,
    );
  api.suggest("follow", {
    kind: "addStep",
    after: "Release?",
    branch: "yes",
    step: check("route", [prior("Destination", "yes")]),
  });
  ({ preview } = await next("follow", 200));
  assert.equal(preview.change.flow.steps.at(-1).condition.rules[0].step, "a");
  api.suggest("wrong", {
    kind: "step",
    name: "route",
    fields: { condition: { mode: "any", rules: [prior("Later", "yes")] } },
  });
  await next("wrong", 400);
  assert.equal((await api.snapshot()).projects[0].workflow, 0);
  api.suggest("new rule", {
    kind: "step",
    name: "route",
    fields: {
      condition: {
        mode: "any",
        rules: [prior("Release?", "yes"), rule("path", "src/", "startsWith")],
      },
    },
  });
  ({ preview } = await next("new rule", 200));
  assert.equal(
    preview.change.flow.steps.at(-1).condition.rules[0].step,
    "review",
  );
  assert.deepEqual(preview.impact.projects[0].trials, []);
  await api.apply(preview);
  assert.equal((await api.snapshot()).projects[0].workflow, 1);
});

test("P24B · accepting a rule uses current labels even when the head has not changed", async (t) => {
  const changes = { labels: [{ name: "Billing" }] };
  const api = await firstTrial(t, undefined, changes);
  const release = check("label", [rule("label", "billing")], {
    yes: "ok",
    no: "gate",
  });
  const other = { ...api.gate, id: "ok", name: "Should not happen" };
  assert.equal(
    await api.post("workflows", {
      repo: api.repo,
      version: 1,
      flow: graph([release, other, api.gate]),
    }),
    204,
  );
  api.heads.set(1, "same-head");
  const r = await held(api, "label", 1);
  changes.labels = [];
  assert.equal(await api.accept(r), 204);
  const { runs } = await api.wait(
    (s) => s.runs[0]?.state === "Awaiting approval",
  );
  assert.deepEqual(
    runs.map((r) => [r.step, r.answer]),
    [
      ["gate", null],
      ["label", 0],
    ],
  );
  assert.equal(runs[1].id, r.id);
  assert.equal(runs[1].sha, r.sha);
  assert.equal(api.calls.length, 0);
});

test("P24B · two returns sharing an entry keep independent budgets and continue after restart", async (t) => {
  const api = await firstTrial(t);
  const first = check("shared", [rule("author", "dev")], { yes: "inner" });
  const inner = check("inner", [rule("title", "other")], {
    retry: { target: "shared", limit: 1 },
    no: "outer",
  });
  const outer = check("outer", [rule("base", "other")], {
    retry: { target: "shared", limit: 2 },
    no: "gate",
  });
  assert.equal(
    await api.post("workflows", {
      repo: api.repo,
      version: 1,
      flow: graph([first, inner, outer, api.gate]),
    }),
    204,
  );
  api.heads.set(1, "bounded");
  for (const [name, value] of [
    ["shared", 1],
    ["inner", 0],
    ["outer", 0],
  ]) {
    const run = await held(api, name, value);
    if (name === "outer") await api.restart();
    assert.equal(await api.accept(run), 204);
  }
  const { runs } = await api.wait(
    (s) => s.runs[0]?.state === "Awaiting approval",
  );
  assert.deepEqual(
    runs
      .slice()
      .reverse()
      .map((r) => r.step),
    [
      "shared",
      "inner",
      "shared",
      "inner",
      "outer",
      "shared",
      "inner",
      "outer",
      "shared",
      "inner",
      "outer",
      "gate",
    ],
  );
});

test("P24B · the old maximum length remains valid, a costlier nested path is rejected before approval", async (t) => {
  const api = await assistantServer(t),
    repo = "org/long";
  await api.call("projects", { repo });
  const steps = Array.from({ length: 32 }, (_, n) =>
    check(
      "s" + n,
      [rule("author", "dev")],
      n < 31 ? { yes: "s" + (n + 1) } : { retry: { target: "s0", limit: 3 } },
    ),
  );
  api.suggest("maximum", { kind: "workflow", flow: graph(steps) });
  const { preview } = await api.ask(repo, "maximum");
  assert.equal(preview.change.flow.steps.length, 32);
  steps[30].retry = { target: "s0", limit: 3 };
  api.suggest("expensive", { kind: "workflow", flow: graph(steps) });
  assert.match((await api.ask(repo, "expensive", 400)).error, /128/);
  assert.equal((await api.snapshot()).projects[0].workflow, 0);
  await api.apply(preview);
});
