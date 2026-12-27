import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/releases";
const decide = (id) => ({
  id,
  name: id,
  type: "approval",
  instructions: "Continue?",
});
const merge = (branch, entry) => ({ branch, entry });
const entered = (branch, number) => ({
  number,
  state: "closed",
  merged: true,
  draft: false,
  title: "Release " + number,
  user: { login: "dev" },
  merged_at: new Date().toISOString().slice(0, 19) + "Z",
  head: { sha: "9".repeat(40), repo: { full_name: repo } },
  base: { sha: "f".repeat(40), ref: branch },
  merge_commit_sha: number.toString(16).padStart(40, "0"),
});
const branches = [
  merge("development", "staging"),
  merge("release/live", "production"),
];

test("P24B · one unavailable merge branch cannot stall its siblings, consume its own cursor or cancel open work", async (t) => {
  const merged = [],
    open = [];
  const polls = new Map();
  let fail = "";
  const api = await assistantServer(t, (req, res) => {
    const { pathname, searchParams: q } = new URL(req.url, "http://local");
    assert.equal(req.method, "GET");
    if (pathname === "/repos/" + repo) return res.writeHead(404).end();
    assert.equal(pathname, "/repos/" + repo + "/pulls");
    const which = q.get("base") ?? "open";
    polls.set(which, (polls.get(which) ?? 0) + 1);
    if (fail === which) return res.writeHead(503).end();
    // An incorrect upstream filter must not start another branch.
    res.end(JSON.stringify(which === "open" ? open : merged));
  });
  const { ask, suggest, apply, call, sql, snapshot } = api;
  const wait = async (where) => {
    let s;
    for (let i = 0; i < 150; i++) {
      s = await snapshot();
      if (where(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify(s.runs));
  };
  await call("projects", { repo });
  const flow = {
    entry: "review",
    merged: branches,
    steps: ["review", "staging", "production"].map(decide),
  };
  suggest("independent branches", { kind: "workflow", flow });
  const { preview } = await ask(repo, "independent branches");
  await apply(preview);
  await call("policy", { repo, watch: true, publish: true });
  await wait((s) => s.projects[0].seeded);
  assert.equal(sql("select count(*) from merge_watch"), "2");
  const older = sql("select since from merge_watch where branch='development'");
  fail = "development";
  merged.push(
    entered("development", 1),
    entered("release/live", 2),
    entered("other", 3),
  );
  open.push({ ...entered("main", 4), state: "open", merged: false });
  const first = await wait((s) => s.projects[0].error && s.runs.length === 2);
  assert.deepEqual(first.runs.map((r) => r.step).sort(), [
    "production",
    "review",
  ]);
  assert.equal(
    sql("select since from merge_watch where branch='development'"),
    older,
  );
  fail = "open";
  const recovered = await wait((s) => s.runs.length === 3);
  assert.deepEqual(
    recovered.runs.map((r) => [r.number, r.step, r.merged, r.state]).sort(),
    [
      [1, "staging", "development", "Awaiting approval"],
      [2, "production", "release/live", "Awaiting approval"],
      [4, "review", null, "Awaiting approval"],
    ],
  );
  fail = "";
  await wait((s) => !s.projects[0].error);
  assert.equal(sql("select count(*) from merge_seen"), "2");
  const api2 = await api.restart();
  const before = polls.get("release/live");
  for (let i = 0; i < 70 && polls.get("release/live") === before; i++)
    await delay(60);
  assert(polls.get("release/live") > before);
  const restarted = await (
    await fetch(api2.origin + "/api/v1/snapshot", {
      headers: { cookie: api.cookie },
    })
  ).json();
  assert.equal(restarted.runs.length, 3);
  assert(restarted.runs.every((r) => r.state === "Awaiting approval"));
  assert(restarted.runs.filter((r) => r.merged).every((r) => !r.canPublish));
  assert.deepEqual(api.other, []);
});

test("P24B · append and remove a single merge trigger, keep the old branch, reject duplicate, unreachable and cross-branch inputs", async (t) => {
  const { ask, suggest, apply, call, snapshot } = await assistantServer(t);
  await call("projects", { repo });
  const step = decide("yes");
  const flow = { entry: "", merged: merge("main", "yes"), steps: [step] };
  await call("workflows", { repo, version: 0, flow });
  suggest("adds", {
    kind: "trigger",
    entry: "yes",
    branch: "release",
  });
  const { preview } = await ask(repo, "adds");
  assert.deepEqual(preview.change.flow.merged, [
    flow.merged,
    merge("release", "yes"),
  ]);
  assert.match(preview.impact.warnings.join(" "), /release/);
  await apply(preview);
  await ask(repo, "adds", 400);
  suggest("disable", { kind: "trigger", entry: "", branch: "release" });
  const result = await ask(repo, "disable");
  assert.deepEqual(result.preview.change.flow.merged, flow.merged);
  assert.match(
    result.preview.impact.warnings.join(" "),
    /Remove merge trigger for release/,
  );
  await apply(result.preview);
  const outcome = {
    id: "decide",
    name: "result",
    type: "condition",
    condition: {
      mode: "any",
      rules: [{ field: "outcome", step: "yes", op: "equals", value: "yes" }],
    },
  };
  for (const invalid of [
    { ...flow, merged: [flow.merged, flow.merged] },
    { ...flow, merged: [flow.merged, merge("beta", "unknown")] },
    {
      ...flow,
      merged: Array.from({ length: 9 }, (_, i) => merge("release/" + i, "yes")),
    },
    {
      ...flow,
      merged: [flow.merged, merge("beta", "decide")],
      steps: [{ ...step, yes: "decide" }, outcome],
    },
  ])
    await call("workflows", { repo, version: 3, flow: invalid }, 400);
  const afterMerge = (last) => ({
    ...flow,
    merged: [flow.merged, merge("beta", last.id)],
    steps: [step, last],
  });
  // The merged pull request is closed, so a fix cannot be pushed to it.
  const refused = await call(
    "workflows",
    {
      repo,
      version: 3,
      flow: afterMerge({
        type: "write",
        id: "fix",
        name: "Fix",
        actor: "missing",
        instructions: "Fix it",
        pushToBranch: true,
      }),
    },
    400,
  );
  assert.match(refused.error, /“Fix” runs after the merge/);
  const saved = (await snapshot()).projects[0];
  assert.equal(saved.workflow, 3);
  assert.deepEqual(JSON.parse(saved.graph).merged, flow.merged);
  // Its author can still be told what happened.
  const message = { type: "notify", id: "dm", name: "Message" };
  await call("workflows", {
    repo,
    version: 3,
    flow: afterMerge({ ...message, instructions: "Ready" }),
  });
  assert.equal((await snapshot()).projects[0].workflow, 4);
});

test("P24B · adding a second trigger keeps the first cursor, removing it leaves an existing chain on its original version", async (t) => {
  const item = entered("main", 12);
  let active = false;
  const api = await assistantServer(t, (req, res) => {
    const u = new URL(req.url, "http://local");
    if (u.pathname.endsWith("/12")) return res.end(JSON.stringify(item));
    if (u.pathname === "/repos/" + repo) return res.writeHead(404).end();
    assert.equal(u.pathname, "/repos/" + repo + "/pulls");
    res.end(
      JSON.stringify(
        active && u.searchParams.get("base") === "main" ? [item] : [],
      ),
    );
  });
  const { call, sql, ask, suggest, apply, snapshot } = api;
  await call("projects", { repo });
  const flow = {
    entry: "",
    merged: merge("main", "start"),
    steps: [{ ...decide("start"), yes: "final" }, decide("final")],
  };
  await call("workflows", { repo, version: 0, flow });
  await call("policy", { repo, watch: true, publish: false });
  const since = () => sql("select since from merge_watch where branch='main'");
  const cursor = since();
  assert.match(cursor, /^\d+$/);
  await delay(1100);
  suggest("add", { kind: "trigger", entry: "start", branch: "dev" });
  await apply((await ask(repo, "add")).preview);
  assert.equal(since(), cursor);
  assert(
    Number(sql("select since from merge_watch where branch='dev'")) >
      Number(cursor),
  );
  item.merged_at = new Date().toISOString().slice(0, 19) + "Z";
  active = true;
  for (let i = 0; i < 80 && !(await snapshot()).runs.length; i++)
    await delay(60);
  const [held] = (await snapshot()).runs;
  assert.equal(held.version, 2);
  suggest("remove", { kind: "trigger", entry: "", branch: "main" });
  await apply((await ask(repo, "remove")).preview);
  assert.equal(since(), "");
  await call("runs/" + held.id + "/answer", { sha: held.sha, yes: true });
  const state = await snapshot();
  assert.equal(state.projects[0].workflow, 3);
  assert.deepEqual(
    state.runs.map((r) => [r.step, r.version, r.merged]),
    [
      ["final", 2, "main"],
      ["start", 2, "main"],
    ],
  );
});
