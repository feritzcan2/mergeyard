import assert from "node:assert/strict";
import { test } from "node:test";
import { addAgent, commit } from "./fixture.mjs";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/billing";
const gate = {
  id: "gate",
  name: "Human check",
  type: "approval",
  instructions: "Continue?",
};
const read = (id, actor, fields = {}) => ({
  id,
  name: id,
  type: "read",
  actor,
  instructions: "Look for bugs.",
  ...fields,
});
const trial = (version = 1) => ({
  repo,
  number: 7,
  key: crypto.randomUUID(),
  version,
});
const save = (api, steps, version = 0, other = {}) =>
  api.call("workflows", {
    repo,
    version,
    flow: { entry: steps[0].id, steps, ...other },
  });
const start = (api, body, status = 200, cookie) =>
  api.call("workflow-trials", body, status, cookie);
const answer = (api, id, status = 204, cookie, sha = commit("abc")) =>
  api.call("runs/" + id + "/answer", { sha, yes: true }, status, cookie);
const count = (api, table) => Number(api.sql("SELECT count(*) FROM " + table));
async function until(ready) {
  for (let i = 0; i < 200; i++) {
    const value = await ready();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail("Timed out");
}
const state = (api, id) => api.sql("SELECT state FROM runs WHERE id=" + id);
const waitFor = (api, id, wanted) => until(() => state(api, id) === wanted);
const dry = (api) => {
  for (const table of ["first_trials", "automatic", "published", "drafts"])
    assert.equal(count(api, table), 0, table);
  assert.deepEqual(api.other, []);
};
async function fixture(t, reply) {
  const pr = {
    number: 7,
    title: "Billing change",
    state: "open",
    draft: false,
    changed_files: 1,
    head: { sha: commit("abc"), repo: { full_name: repo } },
    base: { sha: "def", ref: "main" },
  };
  const reads = [];
  const api = await assistantServer(
    t,
    (req, res) => {
      assert.equal(req.method, "GET");
      reads.push(req.url);
      res.end(
        JSON.stringify(
          req.url.includes("/files?")
            ? [{ filename: "bill.cs", patch: "+fixed" }]
            : pr,
        ),
      );
    },
    reply ?? (() => ({ answer: true, report: "Reviewed" })),
  );
  await api.call("projects", { repo });
  return { ...api, pr, reads };
}
test("Workflow trials reject timers and deployment checks before fetching a PR or saving a run", async (t) => {
  const api = await fixture(t);
  let version = 0;
  for (const invalid of [
    { id: "bad", name: "bad", type: "wait", delayMinutes: 2 },
    {
      id: "bad",
      name: "bad",
      type: "deployment",
      instructions: "production",
      check: { interval: 1, timeout: 5 },
    },
  ]) {
    await save(api, [{ ...gate, no: "bad" }, invalid], version++);
    assert.match(
      (await start(api, trial(version), 400)).error,
      /cannot run in a workflow trial/,
    );
  }
  assert.equal(api.reads.length, 0);
  assert.equal(count(api, "runs"), 0);
  assert.deepEqual(api.requests, []);
  dry(api);
});

test("Approval-only trials pin the target, survive idempotent retries and cancel the whole chain", async (t) => {
  const api = await fixture(t);
  await save(
    api,
    [
      { ...gate, yes: "second" },
      { ...gate, id: "second", name: "Second" },
      {
        id: "after",
        name: "After merge",
        type: "command",
        instructions: "echo test",
      },
    ],
    0,
    { merged: { branch: "main", entry: "after" } },
  );
  const body = trial();
  const { code } = await api.call(
    "devices/invite",
    { name: "Viewer", repo },
    200,
  );
  const viewer = await api.login(code);
  await start(api, body, 403, viewer);
  await start(api, { ...body, key: "short" }, 400);
  await start(api, { ...body, number: 0 }, 400);
  await start(api, { ...body, accounts: [] }, 422);
  await start(api, { ...body, publish: true }, 422);
  assert.equal(api.reads.length, 0);
  for (const [object, key, value] of [
    [api.pr, "draft", true],
    [api.pr, "state", "closed"],
    [api.pr.head.repo, "full_name", "fork/other"],
    [api.pr, "number", 8],
    [api.pr, "number", undefined],
  ]) {
    const old = object[key];
    object[key] = value;
    await start(api, body, 409);
    object[key] = old;
  }
  assert.equal(count(api, "runs"), 0);
  const [{ id }, again] = await Promise.all([
    start(api, body),
    start(api, body),
  ]);
  assert.equal(id, again.id);
  assert.equal(count(api, "runs"), 1);
  assert.equal(state(api, id), "Awaiting approval");
  const shared = await (
    await fetch(api.origin + "/api/v1/snapshot", {
      headers: { cookie: viewer },
    })
  ).json();
  assert.equal(shared.runs.length, 1);
  assert(!("manualOwner" in shared.runs[0] || "manualChain" in shared.runs[0]));
  await start(api, body, 409, api.admin2);
  await start(api, { ...body, number: 8 }, 409);
  await answer(api, id, 409, api.admin2);
  await answer(api, id, 409, api.cookie, "wrong");
  await answer(api, id);
  assert.equal(state(api, id + 1), "Awaiting approval");
  await api.call("runs/" + id + "/cancel", {});
  assert.equal(state(api, id), "Done");
  assert.equal(state(api, id + 1), "Cancelled");
  await answer(api, id + 1, 409);
  assert.equal((await start(api, body)).id, id);
  const next = await start(api, trial());
  api.pr.base.sha = "newbase";
  await answer(api, next.id, 409);
  assert.equal(state(api, next.id), "Superseded");
  assert.equal(count(api, "approvals"), 1);
  assert.equal(count(api, "runs"), 3);
  assert.deepEqual(api.requests, []);
  dry(api);
});

test("An idle engine restart keeps the original pending human decision and workflow version", async (t) => {
  const api = await fixture(t);
  await save(api, [gate]);
  const { id } = await start(api, trial());
  await save(api, [{ ...gate, name: "Updated human check" }], 1);
  assert.equal(state(api, id), "Awaiting approval");
  const restarted = await api.restart();
  assert.equal(state(api, id), "Awaiting approval");
  assert.equal(api.sql("select workflow from bindings where run=" + id), "1");
  assert.equal(count(api, "approvals"), 0);
  assert.equal(count(api, "runs"), 1);
  const r = await restarted.post(
    "/api/v1/runs/" + id + "/answer",
    { sha: commit("abc"), yes: true },
    api.cookie,
  );
  assert.equal(r.status, 204);
  assert.equal(state(api, id), "Done");
  assert.equal(count(api, "approvals"), 1);
  dry(api);
});

for (const risk of ["high", "low"])
  test(`Manual parallel reviews route on ${risk} risk`, async (t) => {
    // Keep one branch open while the others finish.
    let release;
    const branch = new Promise((resolve) => (release = resolve));
    t.after(() => release());
    const task = (payload) => /Task: (\w+)/.exec(payload.system)[1];
    const api = await fixture(t, (payload) => {
      const name = task(payload);
      if (name === "Summarize")
        return { answer: true, report: "Combined review", data: { risk } };
      const answer = { answer: true, report: "Reviewed by " + name };
      return name === "Speed" ? () => branch.then(() => answer) : answer;
    });
    const actor = await addAgent(api, api.cookie);
    const branches = ["bugs", "safety", "speed"];
    await save(api, [
      {
        id: "reviews",
        name: "Reviews",
        type: "parallel",
        branches,
        join: "summary",
      },
      read("bugs", actor, { instructions: "Bugs" }),
      read("safety", actor, { instructions: "Safety" }),
      read("speed", actor, { instructions: "Speed" }),
      read("summary", actor, {
        instructions: "Summarize",
        inputs: branches,
        outputs: { risk: "string" },
        yes: "route",
      }),
      {
        id: "route",
        name: "Escalate risk",
        type: "condition",
        condition: {
          mode: "all",
          rules: [
            {
              field: "output",
              step: "summary",
              key: "risk",
              op: "equals",
              value: "high",
            },
          ],
        },
        yes: "gate",
      },
      gate,
    ]);
    const byStep = async () =>
      Object.fromEntries((await api.snapshot()).runs.map((r) => [r.step, r]));
    const { id } = await start(api, trial());
    const waiting = await until(async () => {
      const rows = Object.fromEntries(
        (await api.snapshot()).runs
          .filter((r) => r.manualChain === id)
          .map((r) => [r.step, r]),
      );
      return (
        rows.bugs?.state === "Done" && rows.safety?.state === "Done" && rows
      );
    });
    assert.equal(waiting.reviews.state, "Waiting");
    assert.equal(waiting.speed.state, "Preparing");
    assert.equal(waiting.summary, undefined);
    for (const step of branches) {
      assert.equal(waiting[step].branchRoot, step);
      assert.equal(waiting[step].parent, id);
    }
    release();
    const rows = await until(async () => {
      const s = await byStep();
      return s.route?.state === "Done" && s;
    });
    assert.equal(rows.reviews.state, "Done");
    assert.equal(rows.summary.joinedFork, id);
    assert.deepEqual(rows.summary.data, { risk });
    assert.equal(rows.route.answer, Number(risk === "high"));
    assert.equal(api.requests.length, 4);
    const { untrustedStepOutputs } = JSON.parse(
      api.requests.at(-1).messages[0].content,
    );
    assert.deepEqual(
      untrustedStepOutputs.map(({ step, answer, text }) => [
        step,
        answer,
        text,
      ]),
      [
        ["bugs", true, "Reviewed by Bugs"],
        ["safety", true, "Reviewed by Safety"],
        ["speed", true, "Reviewed by Speed"],
      ],
    );
    assert.equal(count(api, "approvals"), 0);
    if (risk === "high") {
      assert.equal(rows.gate.state, "Awaiting approval");
      // Only the device that started the trial decides.
      await answer(api, rows.gate.id, 409, api.admin2);
      await answer(api, rows.gate.id);
    } else {
      assert.equal(rows.gate, undefined);
    }
    const { runs } = await api.snapshot();
    assert.equal(runs.length, risk === "high" ? 7 : 6);
    assert(
      runs.every(
        (r) =>
          r.manualChain === id &&
          r.manualOwner === true &&
          r.sha === commit("abc") &&
          r.state === "Done",
      ),
    );
    dry(api);
  });

test("A service restart interrupts a running trial and a changed SHA prevents a fresh model call on resume", async (t) => {
  let release;
  const api = await fixture(
    t,
    () => () =>
      new Promise((resolve) => {
        release = () => resolve({ answer: true, report: "Old target" });
      }),
  );
  t.after(() => release?.());
  const actor = await addAgent(api, api.cookie);
  await save(api, [read("inspect", actor, { yes: "gate" }), gate]);
  const { id } = await start(api, trial());
  await until(() => release);
  assert.equal(state(api, id), "Preparing");
  const restarted = await api.restart();
  release();
  assert.equal(state(api, id), "Interrupted");
  api.pr.head.sha = commit("changed");
  const resume = (cookie) =>
    restarted.post(
      "/api/v1/runs/" + id + "/decision",
      { decision: "resume" },
      cookie,
    );
  assert.equal((await resume(api.admin2)).status, 409);
  assert.equal((await resume(api.cookie)).status, 204);
  await waitFor(api, id, "Superseded");
  assert.equal(api.requests.length, 1);
  assert.equal(count(api, "runs"), 1);
  assert.equal(api.sql("SELECT sha FROM runs"), commit("abc"));
  dry(api);
});

test("Revoking the initiating device cancels an outstanding decision and never transfers ownership", async (t) => {
  const api = await fixture(t);
  await save(api, [gate]);
  const { id } = await start(api, trial());
  const device = api.sql("SELECT device FROM manual_chains WHERE run=" + id);
  await api.call("devices/" + device + "/revoke", {}, 204, api.admin2);
  assert.equal(state(api, id), "Cancelled");
  await answer(api, id, 409, api.admin2);
  await start(api, trial(), 401);
  assert.equal(count(api, "approvals"), 0);
  dry(api);
});

test("A trial runs commands, coding steps, publishing reviews and messages without writing anywhere", async (t) => {
  // The model says what it saw, so the instructions show the dry run.
  const api = await fixture(t, (payload) =>
    /Task: Correct/.test(payload.system)
      ? "Corrected the price."
      : { answer: true, report: "Reviewed" },
  );
  api.computer.shell = () => ({ code: 10, out: "Failed" });
  const actor = await addAgent(api, api.cookie);
  await save(api, [
    {
      id: "check",
      name: "Check",
      type: "command",
      instructions: "exit 10",
      no: "fix",
    },
    read("fix", actor, {
      type: "write",
      instructions: "Correct",
      pushToBranch: true,
      yes: "never",
      no: "report",
    }),
    { ...gate, id: "never" },
    read("report", actor, {
      instructions: "Report",
      publish: true,
      yes: "tell",
    }),
    { id: "tell", name: "Tell", type: "notify", instructions: "All done." },
  ]);
  const { id } = await start(api, trial());
  const rows = await until(async () => {
    const { runs } = await api.snapshot();
    const by = Object.fromEntries(runs.map((r) => [r.step, r]));
    const bad = runs.find((r) => r.state === "Blocked");
    assert(!bad, bad?.step + ": " + bad?.result);
    return by.tell?.state === "Done" && by;
  });
  assert.equal(rows.check.answer, 0);
  assert.equal(rows.fix.answer, 0);
  assert.equal(rows.never, undefined);
  assert.equal(rows.report.answer, 1);
  assert(Object.values(rows).every((r) => r.manualChain === id));
  const result = (step) =>
    api.sql("SELECT result FROM runs WHERE id=" + rows[step].id);
  assert.match(result("fix"), /dry run without write access/);
  assert.match(result("tell"), /Preview only\. No Slack message sent/);
  const system = (task) =>
    api.requests.find((r) => r.system.includes("Task: " + task)).system;
  assert.match(system("Correct"), /This is a dry run/);
  assert.match(system("Report"), /Do not write to GitHub/);
  assert.equal(count(api, "notices"), 0);
  dry(api);
});
