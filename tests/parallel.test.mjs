import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assistantServer } from "./assistant-fixture.mjs";
import { addAgent, commit } from "./fixture.mjs";
import { firstTrial } from "./first-fixture.mjs";

const fork = (id, branches, join) => ({
  id,
  agent: "parallel",
  name: id,
  branches,
  join,
});
const human = (id, fields = {}) => ({
  id,
  agent: "approval",
  name: id,
  instructions: "Proceed?",
  ...fields,
});
const graph = (...steps) => ({ entry: steps[0].id, steps });
const save = (api, flow, version = 1) =>
  api.post("workflows", { repo: api.repo, version, flow });
const answer = (api, run, yes) =>
  api.post("runs/" + run.id + "/answer", { sha: run.sha, yes });
const byStep = (s, id) => s.runs.find((r) => r.step === id);
const branches = ["security", "performance", "quality"];
const task = (call) => /review:(\w+)/.exec(call.system)[1];
const read = (actor, id, fields = {}) => ({
  id,
  name: id,
  agent: "read",
  actor,
  instructions: "review:" + id,
  ...fields,
});
const reviews = (actor) =>
  graph(
    fork("reviews", branches, "summary"),
    read(actor, "security", { no: "summary" }),
    read(actor, "performance", { yes: "summary" }),
    read(actor, "quality"),
    read(actor, "summary", { inputs: branches, yes: "risk" }),
    {
      id: "risk",
      name: "Escalate risk",
      agent: "condition",
      condition: {
        mode: "all",
        rules: [
          { field: "outcome", step: "security", op: "equals", value: "no" },
          { field: "outcome", step: "summary", op: "equals", value: "yes" },
        ],
      },
      yes: "human",
    },
    human("human"),
  );
const decision = (_, call) => ({
  answer: task(call) !== "security",
  report: task(call) === "summary" ? "High risk" : task(call) + " findings",
});

// Only promote first-result previews. An explicit human step always needs
// its own operator decision and is never answered by this helper.
async function until(api, predicate) {
  for (;;) {
    const snapshot = await api.wait(
      (s) => predicate(s) || s.runs.some((r) => r.state === "Trial ready"),
    );
    if (predicate(snapshot)) return snapshot;
    const previews = snapshot.runs.filter((r) => r.state === "Trial ready");
    const replies = await Promise.all(previews.map((r) => api.accept(r)));
    assert.ok(replies.every((code) => code === 204));
  }
}

test("P25 · three in-flight reviews join once with pinned results before a high-risk human decision", async (t) => {
  const release = new Map();
  const api = await firstTrial(
    t,
    (n) => {
      const id = task(api.calls[n - 1]);
      if (branches.includes(id))
        return new Promise((resolve) => release.set(id, resolve));
    },
    { decision },
  );
  t.after(() => release.forEach((resolve) => resolve()));
  const flow = reviews(api.actor);
  assert.equal(await save(api, flow), 204);
  api.heads.set(7, "pinned");
  // No response is released until all three HTTP requests are in the server.
  const active = await api.wait(() => release.size === 3);
  const group = byStep(active, "reviews");
  assert.equal(group.state, "Waiting");
  assert.equal(group.trialKey, null);
  assert.equal(group.answer, null);
  for (const id of branches) {
    const branch = byStep(active, id);
    assert.equal(branch.state, "Preparing");
    assert.equal(branch.parent, group.id);
    assert.equal(branch.branchRoot, id);
  }
  assert.equal(await save(api, graph(human("replacement")), 2), 204);
  release.get("quality")();
  release.get("performance")();
  const waiting = await until(
    api,
    (s) => s.runs.filter((r) => r.state === "Done").length === 2,
  );
  assert.equal(byStep(waiting, "reviews").state, "Waiting");
  assert.equal(byStep(waiting, "summary"), undefined);
  assert.equal(api.calls.length, 3);
  release.get("security")();
  const joined = await until(
    api,
    (s) => byStep(s, "human")?.state === "Awaiting approval",
  );
  assert.equal(byStep(joined, "reviews").state, "Done");
  assert.equal(byStep(joined, "summary").parent, group.id);
  assert.equal(byStep(joined, "summary").joinedFork, group.id);
  assert.equal(byStep(joined, "summary").result, "High risk");
  assert.equal(byStep(joined, "risk").answer, 1);
  assert.equal(joined.runs.length, 7);
  assert.ok(
    joined.runs.every(
      (r) => r.version === 2 && r.number === 7 && r.sha === commit("pinned"),
    ),
  );
  assert.equal(api.calls.length, 4);
  const inputs = JSON.parse(
    api.calls[3].messages[0].content,
  ).untrustedStepOutputs;
  assert.deepEqual(
    inputs.map(({ step, answer, text }) => [step, answer, text]),
    [
      ["security", false, "security findings"],
      ["performance", true, "performance findings"],
      ["quality", true, "quality findings"],
    ],
  );
  const gate = byStep(joined, "human");
  assert.equal(await answer(api, gate, false), 204);
  assert.equal(await answer(api, gate, true), 409);
  assert.equal(byStep(await api.snapshot(), "human").answer, 0);
  assert.deepEqual(api.posts, []);
});

test("P25 · closing a PR without a push invalidates the entire in-flight group", async (t) => {
  const release = [];
  const changes = { decision };
  const api = await firstTrial(
    t,
    () => new Promise((resolve) => release.push(resolve)),
    changes,
  );
  t.after(() => release.forEach((resolve) => resolve()));
  assert.equal(await save(api, reviews(api.actor)), 204);
  api.heads.set(5, "unchanged");
  await api.wait(() => release.length === 3);
  // The list endpoint still includes this PR. Only the fresh PR detail
  // obtained after the model call tells the worker about the closure.
  changes.state = "closed";
  release[0]();
  const stopped = await api.wait(
    (s) => byStep(s, "reviews")?.state === "Superseded",
  );
  assert.ok(
    stopped.runs.every((r) => r.state === "Superseded" && r.answer === null),
  );
  assert.equal(byStep(stopped, "summary"), undefined);
  assert.equal(api.calls.length, 3);
  assert.deepEqual(api.posts, []);
});

test("P25 · an invalid decision blocks its branch until a successful retry after restart", async (t) => {
  let broken = true;
  const api = await firstTrial(t, undefined, {
    decision(n, call) {
      if (broken && task(call) === "security") return { answer: null };
      return decision(n, call);
    },
  });
  assert.equal(await save(api, reviews(api.actor)), 204);
  api.heads.set(1, "retry");
  const blocked = await until(
    api,
    (s) =>
      byStep(s, "security")?.state === "Blocked" &&
      s.runs.filter((r) => r.state === "Done").length === 2,
  );
  const run = byStep(blocked, "security");
  assert.equal(run.answer, null);
  assert.ok(blocked.problems.some((p) => p.run === run.id));
  assert.equal(byStep(blocked, "summary"), undefined);
  await api.restart();
  broken = false;
  assert.equal(
    await api.post("runs/" + run.id + "/decision", { decision: "resume" }),
    204,
  );
  const result = await until(
    api,
    (s) => byStep(s, "human")?.state === "Awaiting approval",
  );
  assert.equal(byStep(result, "security").id, run.id);
  assert.equal(result.runs.filter((r) => r.step === "summary").length, 1);
  assert.equal(api.calls.filter((c) => task(c) === "security").length, 5);
  assert.equal(api.calls.length, 8);
  assert.deepEqual(result.problems, []);
});

test("P25 · a blocked tip can instead cancel its whole nested group", async (t) => {
  const api = await firstTrial(t, undefined, {
    decision: () => ({ answer: null }),
  });
  const flow = graph(
    fork("outer", ["inner", "sibling"], "final"),
    fork("inner", ["gate", "timer"], "inside"),
    human("gate", { yes: "broken" }),
    read(api.actor, "broken"),
    { id: "timer", name: "Timer", agent: "wait", delayMinutes: 5 },
    human("inside"),
    human("sibling"),
    human("final"),
  );
  assert.equal(await save(api, flow), 204);
  api.heads.set(3, "broken");
  const before = await api.wait(
    (s) => byStep(s, "gate")?.state === "Awaiting approval",
  );
  assert.equal(await answer(api, byStep(before, "gate"), true), 204);
  const blocked = await api.wait(
    (s) => byStep(s, "broken")?.state === "Blocked",
  );
  assert.equal(byStep(blocked, "outer").state, "Waiting");
  assert.equal(byStep(blocked, "inner").state, "Waiting");
  const tip = byStep(blocked, "broken");
  assert.equal(await api.post("runs/" + tip.id + "/cancel", {}), 204);
  const stopped = await api.snapshot();
  assert.equal(stopped.runs.length, 6);
  for (const r of stopped.runs)
    assert.equal(r.state, r.step === "gate" ? "Done" : "Cancelled");
  assert.deepEqual(stopped.problems, []);
  assert.equal(
    await api.post("runs/" + tip.id + "/decision", { decision: "resume" }),
    409,
  );
  assert.equal(await answer(api, byStep(before, "sibling"), true), 409);
});

for (const action of [
  "cancel fork",
  "disable monitoring",
  "change publishing",
  "replace commit",
]) {
  test(
    "P25 · " +
      action +
      " retires nested waiting and queued work at the 32-step limit",
    async (t) => {
      const release = [];
      const api = await firstTrial(
        t,
        () => new Promise((resolve) => release.push(resolve)),
      );
      t.after(() => release.forEach((resolve) => resolve()));
      const reads = Array.from({ length: 26 }, (_, i) =>
        read(api.actor, "check" + i),
      );
      const flow = graph(
        fork("outer", ["inner", "gate"], "final"),
        fork("inner", ["timer", ...reads.map((s) => s.id)], "inside"),
        ...reads,
        { id: "timer", name: "Timer", agent: "wait", delayMinutes: 5 },
        human("inside"),
        human("gate"),
        human("final"),
      );
      assert.equal(flow.steps.length, 32);
      assert.equal(await save(api, flow), 204);
      api.sql("UPDATE computers SET slots=3");
      api.heads.set(1, "original");
      const before = await api.wait(
        (s) =>
          release.length === 3 &&
          s.runs.filter((r) => r.state === "Preparing").length === 3,
      );
      assert.equal(before.runs.length, 30);
      assert.equal(before.runs.filter((r) => r.state === "Queued").length, 23);
      assert.equal(before.runs.filter((r) => r.state === "Waiting").length, 3);
      const gate = byStep(before, "gate");
      if (action === "cancel fork") {
        assert.equal(
          await api.post("runs/" + byStep(before, "inner").id + "/cancel", {}),
          204,
        );
      } else if (action === "replace commit") {
        api.heads.set(1, "updated");
        assert.equal(await answer(api, gate, true), 409);
      } else {
        assert.equal(
          await api.post("policy", {
            repo: api.repo,
            watch: action === "change publishing",
            publish: false,
          }),
          204,
        );
      }
      // Fill all three workers again. This ensures the old requests have
      // finished or been abandoned before verifying the persisted states.
      if (action !== "replace commit") {
        for (const { id } of reads.slice(0, 3))
          assert.equal(
            await api.post("step-trials", {
              repo: api.repo,
              number: 1,
              version: 2,
              key: "verify-" + id,
              step: id,
              approve: true,
            }),
            200,
          );
      }
      release.slice(0, 3).forEach((resolve) => resolve());
      const after = await api.wait(() => release.length === 6);
      assert.equal(byStep(after, "inside"), undefined);
      assert.equal(byStep(after, "final"), undefined);
      const stopped = after.runs.filter((r) =>
        before.runs.some((old) => old.id === r.id),
      );
      assert.equal(stopped.length, 30);
      for (const r of stopped) {
        assert.equal(
          r.state,
          action === "cancel fork" ? "Cancelled" : "Superseded",
          r.step,
        );
        assert.equal(r.answer, null);
      }
      assert.equal(await answer(api, gate, true), 409);
      assert.deepEqual(api.posts, []);
    },
  );
}

for (const conflict of [false, true]) {
  test(
    conflict
      ? "P25 · a permanent nested draft failure closes the enclosing fork and its siblings"
      : "P25 · one branch may continue a pre-fork edit without duplicating it",
    async (t) => {
      const repo = "org/payments",
        sha = commit("draft-target");
      const pr = {
        number: 1,
        title: "Draft",
        state: "open",
        draft: false,
        head: { sha, repo: { full_name: repo } },
        base: { sha: "base", ref: "main" },
      };
      let open = [];
      const api = await assistantServer(t, (req, res) => {
        assert.equal(req.method, "GET");
        res.end(JSON.stringify(req.url.includes("/pulls?") ? open : pr));
      });
      api.sql("DELETE FROM computers");
      api.computer.disconnect();
      await api.call("projects", { repo });
      const actor = await addAgent(api, api.cookie, ["src/"]);
      await api.call("projects/drafts", {
        repo,
        version: 0,
        all: false,
        paths: ["src/"],
      });
      const write = (id, path) => read(actor, id, { agent: "write", path });
      const flow = (path) =>
        graph(
          { ...write("prefix", "src/a.rs"), yes: "outer" },
          fork("outer", ["inner", "side"], "final"),
          fork("inner", ["left", "right"], "inside"),
          write("left", "src/a.rs"),
          write("right", path),
          human("inside"),
          human("side"),
          human("final"),
        );
      await api.call(
        "workflows",
        { repo, version: 0, flow: flow("src/A.rs") },
        400,
      );
      await api.call("workflows", { repo, version: 0, flow: flow("src/b.rs") });
      await api.call("policy", { repo, watch: true, publish: false });
      const wait = async (ready) => {
        for (let i = 0; i < 100; i++) {
          if (ready(await api.snapshot())) return;
          await delay(80);
        }
        assert.fail("Timed out waiting for the draft workflow");
      };
      await wait((s) => s.projects[0].seeded);
      open = [pr];
      await wait((s) => byStep(s, "prefix"));
      // Without a computer the edit waits. Inject an already prepared draft.
      // Promote it via the normal HTTP route, including the live permission checks.
      const drafts = (id) =>
        JSON.parse(api.sql("SELECT body FROM drafts WHERE run=" + id) || "[]");
      const promote = async (step, path, before, after) => {
        const { id, state } = byStep(await api.snapshot(), step);
        assert.equal(state, "Queued");
        const edits = [
          ...drafts(id),
          ...(conflict && step !== "prefix"
            ? [
                {
                  actor,
                  path: "src/shared.rs",
                  mode: "100644",
                  base: null,
                  content: btoa(after),
                },
              ]
            : [{ actor, path, before, after, source: "hash" }]),
        ];
        api.sql(`BEGIN;
        INSERT OR REPLACE INTO drafts(run,body) VALUES(${id},'${JSON.stringify(edits)}');
        UPDATE first_trials SET answer=1 WHERE run=${id};
        DELETE FROM problems WHERE run=${id};
        UPDATE runs SET state='Trial ready' WHERE id=${id};
        COMMIT;`);
        await api.call("runs/" + id + "/accept-trial", { sha });
      };
      await promote("prefix", "src/a.rs", "old", "middle");
      await promote("right", "src/b.rs", "other", "change");
      await promote("left", "src/a.rs", "middle", "new");
      const result = await api.snapshot();
      const inner = byStep(result, "inner");
      if (conflict) {
        assert.equal(inner.state, "Blocked");
        assert.ok(result.problems.some((p) => p.run === inner.id));
        assert.equal(byStep(result, "inside"), undefined);
        assert.equal(byStep(result, "outer").state, "Superseded");
        assert.equal(byStep(result, "side").state, "Superseded");
        await api.call(
          "runs/" + inner.id + "/decision",
          { decision: "resume" },
          409,
        );
      } else {
        assert.equal(inner.state, "Done");
        const respond = async (step) =>
          api.call("runs/" + byStep(result, step).id + "/answer", {
            sha,
            yes: true,
          });
        await respond("inside");
        await respond("side");
        const joined = byStep(await api.snapshot(), "final");
        assert.deepEqual(
          drafts(joined.id).map((e) => [e.path, e.before, e.after]),
          [
            ["src/a.rs", "old", "middle"],
            ["src/a.rs", "middle", "new"],
            ["src/b.rs", "other", "change"],
          ],
        );
      }
      assert.deepEqual(api.other, []);
    },
  );
}

test("P25 · restarting with one active review recovers only that tip and keeps the accepted siblings", async (t) => {
  let release;
  const api = await firstTrial(
    t,
    (n) => {
      if (!release && task(api.calls[n - 1]) === "security")
        return new Promise((resolve) => (release = resolve));
    },
    { decision },
  );
  t.after(() => release?.());
  assert.equal(await save(api, reviews(api.actor)), 204);
  api.heads.set(5, "crash");
  const before = await until(
    api,
    (s) => release && s.runs.filter((r) => r.state === "Done").length === 2,
  );
  assert.equal(byStep(before, "security").state, "Preparing");
  await api.restart();
  release();
  const after = await until(
    api,
    (s) => byStep(s, "human")?.state === "Awaiting approval",
  );
  for (const id of branches)
    assert.equal(byStep(after, id).id, byStep(before, id).id);
  assert.deepEqual(api.calls.map(task).sort(), [
    "performance",
    "quality",
    "security",
    "security",
    "summary",
  ]);
  assert.equal(after.runs.length, 7);
});

test("P25 · separate PRs on the same SHA, cancellation, stale answers and concurrent final approvals never cross barriers", async (t) => {
  const api = await firstTrial(t);
  const flow = graph(
    fork("both", ["left", "right"], "joined"),
    human("left"),
    human("right"),
    human("joined"),
  );
  assert.equal(await save(api, flow), 204);
  api.heads.set(1, "shared");
  api.heads.set(2, "shared");
  const original = await api.wait((s) => s.runs.length === 6);
  const at = (s, n, id, sha = commit("shared")) =>
    s.runs.find((r) => r.number === n && r.step === id && r.sha === sha);
  assert.equal(await answer(api, at(original, 1, "left"), true), 204);
  assert.equal(await answer(api, at(original, 2, "right"), false), 204);
  assert.equal(byStep(await api.snapshot(), "joined"), undefined);
  assert.equal(
    await api.post("runs/" + at(original, 1, "right").id + "/cancel", {}),
    204,
  );
  const cancelled = await api.snapshot();
  assert.equal(at(cancelled, 1, "both").state, "Cancelled");
  assert.equal(at(cancelled, 1, "left").state, "Done");
  assert.equal(at(cancelled, 2, "both").state, "Waiting");
  api.heads.set(2, "next");
  assert.equal(await answer(api, at(original, 2, "left"), true), 409);
  const next = await api.wait(
    (s) => at(s, 2, "right", commit("next"))?.state === "Awaiting approval",
  );
  assert.equal(at(next, 2, "both").state, "Superseded");
  assert.equal(byStep(next, "joined"), undefined);
  const left = at(next, 2, "left", commit("next"));
  const right = at(next, 2, "right", commit("next"));
  const replies = await Promise.all([
    answer(api, left, true),
    answer(api, left, true),
    answer(api, right, false),
  ]);
  assert.deepEqual(replies.sort(), [204, 204, 409]);
  const joined = await api.snapshot();
  const joins = joined.runs.filter((r) => r.step === "joined");
  assert.equal(joins.length, 1);
  assert.equal(joins[0].sha, commit("next"));
  assert.equal(joins[0].number, 2);
  assert.equal(joins[0].parent, at(next, 2, "both", commit("next")).id);
  assert.deepEqual(api.calls, []);
});

test("P25 · nested forks preserve retry budgets across a return to the outer fork", async (t) => {
  const api = await firstTrial(t);
  const flow = graph(
    fork("outer", ["inner", "side"], "final"),
    fork("inner", ["first", "second"], "inside"),
    human("first", { retry: { target: "first", limit: 1 } }),
    human("second", { yes: "inside" }),
    human("inside", { yes: "tail", no: "tail" }),
    human("tail"),
    human("side"),
    human("final", { retry: { target: "outer", limit: 1 } }),
  );
  assert.equal(await save(api, flow), 204);
  api.heads.set(3, "return");
  const pending = async (id) =>
    byStep(
      await api.wait((s) => byStep(s, id)?.state === "Awaiting approval"),
      id,
    );
  const respond = async (id, yes) =>
    assert.equal(await answer(api, await pending(id), yes), 204);
  await respond("first", false);
  await respond("second", true);
  assert.equal(byStep(await api.snapshot(), "inside"), undefined);
  await respond("first", false);
  await respond("inside", true);
  await respond("side", false);
  assert.equal(byStep(await api.snapshot(), "final"), undefined);
  await respond("tail", true);
  await respond("final", false);
  await api.restart();
  await respond("side", true);
  await respond("first", false);
  await respond("second", false);
  await respond("inside", false);
  await respond("tail", false);
  await respond("final", false);
  const completed = await api.snapshot();
  assert.ok(completed.runs.every((r) => r.state === "Done"));
  assert.equal(completed.runs.length, 17);
  assert.equal(completed.runs.filter((r) => r.step === "first").length, 3);
  assert.equal(
    completed.runs.filter((r) => r.result?.includes("Retry limit reached"))
      .length,
    3,
  );
  assert.deepEqual(api.calls, []);
});

test("P25 · reject ambiguous parallel graphs, unsafe effects and evidence unavailable on an incoming path", async (t) => {
  const api = await firstTrial(t);
  const start = fork("start", ["a", "b"], "join");
  const a = human("a"),
    b = human("b");
  const join = read(api.actor, "join", { inputs: ["a", "b"] });
  for (const bad of [
    graph({ ...start, branches: ["a"] }, a, join),
    graph({ ...start, branches: ["a", "b", "a"] }, a, b, join),
    graph({ ...start, branches: ["a", "missing"] }, a, join),
    graph({ ...start, join: "a" }, a, b),
    graph({ ...start, yes: "join" }, a, b, join),
    graph({ ...start, join: null }, a, b, join),
    graph(start, { ...a, yes: "b" }, b, join),
    graph(
      start,
      { ...a, yes: "shared" },
      { ...b, no: "shared" },
      human("shared"),
      join,
    ),
    graph(start, { ...a, yes: "optional" }, b, human("optional"), {
      ...join,
      inputs: ["optional"],
    }),
    graph(start, read(api.actor, "a", { inputs: ["b"] }), b, join),
    graph(start, a, b, { ...join, inputs: ["start"] }),
    graph(start, a, b, { ...join, yes: "start" }),
    graph(start, a, b, { ...join, retry: { target: "a", limit: 1 } }),
    graph(start, a, b, {
      ...join,
      publish: true,
      retry: { target: "start", limit: 1 },
    }),
    graph(start, read(api.actor, "a", { publish: true }), b, join),
    graph(start, { ...a, agent: "notify" }, b, join),
    graph(start, a, b, {
      ...join,
      agent: "proposal",
      actor: null,
      inputs: [],
      instructions: "",
    }),
    graph(
      start,
      fork("a", ["one", "two"], "join"),
      human("one"),
      human("two"),
      b,
      join,
    ),
    { ...graph(start, a, b, join), merged: { branch: "main", entry: "join" } },
    { ...graph(start, a, b, join), merged: { branch: "main", entry: "a" } },
  ])
    assert.equal(await save(api, bad), 400, JSON.stringify(bad));
  const valid = graph(
    start,
    { ...a, yes: "must", no: "must" },
    human("must"),
    b,
    { ...join, inputs: ["must", "a", "b"] },
  );
  assert.equal(await save(api, valid), 204);
  assert.equal(
    await api.post("step-trials", {
      repo: api.repo,
      number: 4,
      key: "skip-fork-trial",
      version: 2,
      step: "start",
    }),
    409,
  );
  assert.deepEqual((await api.snapshot()).runs, []);
});
