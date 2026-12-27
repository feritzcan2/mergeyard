import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addAgent } from "./fixture.mjs";
import { connect, personal, turns, until } from "./subscription-fixture.mjs";

const mac = process.platform === "darwin";
const repo = "org/billing";
const gate = {
  id: "gate",
  name: "Human check",
  agent: "approval",
  instructions: "Continue?",
};
const read = (id, actor, fields = {}) => ({
  id,
  name: id,
  agent: "read",
  actor,
  instructions: "Look for bugs.",
  ...fields,
});
const trial = (accounts = [], version = 1) => ({
  repo,
  number: 7,
  key: crypto.randomUUID(),
  version,
  accounts,
});
const save = (api, steps, version = 0, other = {}) =>
  api.call("workflows", {
    repo,
    version,
    flow: { entry: steps[0].id, steps, ...other },
  });
const start = (api, body, status = 200, cookie) =>
  api.call("workflow-trials", body, status, cookie);
const answer = (api, id, status = 204, cookie, sha = "abc") =>
  api.call("runs/" + id + "/answer", { sha, yes: true }, status, cookie);
const count = (api, table) => Number(api.sql("SELECT count(*) FROM " + table));
const state = (api, id) => api.sql("SELECT state FROM runs WHERE id=" + id);
const waitFor = (api, id, wanted) => until(() => state(api, id) === wanted);
const dry = (api) => {
  for (const table of [
    "first_trials",
    "automatic",
    "effects",
    "commands",
    "drafts",
    "proposals",
  ])
    assert.equal(count(api, table), 0, table);
  assert.deepEqual(api.other, []);
};
async function fixture(t, env = {}, serverReply) {
  const pr = {
    number: 7,
    title: "Billing change",
    state: "open",
    draft: false,
    changed_files: 1,
    head: { sha: "abc", repo: { full_name: repo } },
    base: { sha: "def", ref: "main" },
  };
  const reads = [];
  const api = await personal(
    t,
    env,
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
    serverReply ?? (() => ({ answer: true, report: "Server review" })),
  );
  await api.call("projects", { repo });
  return { ...api, pr, reads };
}
async function account(api, provider, model) {
  const { identity } = await connect(api, provider);
  await api.call("agents", {
    version: 0,
    name: provider,
    agent: { provider, model, expertise: "Review carefully.", draftPaths: [] },
  });
  const actor = (await api.snapshot()).agents.find(
    (a) => a.name === provider,
  ).id;
  return { actor, choice: { provider, identity } };
}

test("Workflow trials reject publishing, drafts, commands, notifications and timers before fetching a PR or saving a run", async (t) => {
  const api = await fixture(t);
  const actor = await addAgent(api, api.cookie, ["src/"]);
  await api.call("projects/drafts", {
    repo,
    version: 0,
    all: false,
    paths: ["src/"],
  });
  let version = 0;
  for (const invalid of [
    read("bad", actor, { publish: true }),
    read("bad", actor, { agent: "write", path: "src/bill.cs" }),
    { id: "bad", name: "bad", agent: "command", instructions: "echo test" },
    { id: "bad", name: "bad", agent: "notify", instructions: "Notify me." },
    { id: "bad", name: "bad", agent: "wait", delayMinutes: 2 },
  ]) {
    await save(api, [{ ...gate, no: "bad" }, invalid], version++);
    assert.match(
      (await start(api, trial([], version), 400)).error,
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
        agent: "command",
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
  await start(
    api,
    { ...body, accounts: [{ provider: "server", identity: "x" }] },
    400,
  );
  await start(
    api,
    { ...body, accounts: [{ provider: "claude", identity: "x" }] },
    400,
  );
  await start(api, { ...body, accounts: undefined }, 422);
  await start(api, { ...body, accounts: [], publish: true }, 422);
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
    { sha: "abc", yes: true },
    api.cookie,
  );
  assert.equal(r.status, 204);
  assert.equal(state(api, id), "Done");
  assert.equal(count(api, "approvals"), 1);
  dry(api);
});

async function parallelTrial(t, reply) {
  const api = await fixture(t, {}, reply);
  const server = await addAgent(api, api.cookie);
  const claude = await account(api, "claude", "opus");
  const codex = await account(api, "codex", "chosen");
  const branches = ["claude", "codex", "server"];
  await save(api, [
    {
      id: "reviews",
      name: "Reviews",
      agent: "parallel",
      branches,
      join: "summary",
    },
    read("claude", claude.actor),
    read("codex", codex.actor),
    read("server", server),
    read("summary", server, {
      instructions: "Summarize risk.",
      inputs: branches,
      outputs: { risk: "string" },
      yes: "route",
    }),
    {
      id: "route",
      name: "Escalate risk",
      agent: "condition",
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
  return { api, body: trial([claude.choice, codex.choice]), byStep };
}

if (mac) {
  for (const risk of ["high", "low"])
    test(
      "Manual parallel Claude, Codex and Server API reviews route on " +
        risk +
        " risk",
      async (t) => {
        // Keep the API branch open while both personal programs finish.
        let release;
        const branch = new Promise((resolve) => {
          release = resolve;
        });
        t.after(() => release());
        const { api, body, byStep } = await parallelTrial(t, (payload) =>
          payload.system.includes("Summarize risk.")
            ? { answer: true, report: "Combined review", data: { risk } }
            : () => branch,
        );
        const { id } = await start(api, body);
        const waiting = await until(async () => {
          const rows = await byStep();
          return (
            api.requests.length &&
            rows.claude?.state === "Done" &&
            rows.codex?.state === "Done" &&
            rows
          );
        });
        assert.equal(waiting.reviews.id, id);
        assert.equal(waiting.reviews.state, "Waiting");
        assert.equal(waiting.server.state, "Reviewing");
        assert.equal(waiting.summary, undefined);
        for (const step of ["claude", "codex", "server"]) {
          assert.equal(waiting[step].branchRoot, step);
          assert.equal(waiting[step].parent, id);
        }
        assert.deepEqual(
          turns(api)
            .map((r) => [r.provider, r.model])
            .sort(),
          [
            ["claude", "opus"],
            ["codex", "chosen"],
          ],
        );
        assert.equal(api.requests.length, 1);
        release({ answer: true, report: "Server review" });
        const rows = await until(async () => {
          const s = await byStep();
          return s.route?.state === "Done" && s;
        });
        assert.equal(rows.reviews.state, "Done");
        assert.equal(rows.summary.joinedFork, id);
        assert.deepEqual(rows.summary.data, { risk });
        assert.equal(rows.route.answer, Number(risk === "high"));
        assert.deepEqual(
          api.requests.map((p) => p.model),
          ["fixture", "fixture"],
        );
        const { untrustedStepOutputs } = JSON.parse(
          api.requests[1].messages[0].content,
        );
        assert.deepEqual(
          untrustedStepOutputs.map(({ step, answer, text }) => [
            step,
            answer,
            text,
          ]),
          [
            ["claude", true, "Reviewed by claude"],
            ["codex", true, "Reviewed by codex"],
            ["server", true, "Server review"],
          ],
        );
        assert.equal(count(api, "approvals"), 0);
        if (risk === "high") {
          assert.equal(rows.gate.state, "Awaiting approval");
          await answer(api, rows.gate.id);
        } else {
          assert.equal(rows.gate, undefined);
        }
        const { runs } = await api.snapshot();
        assert.equal(runs.length, risk === "high" ? 7 : 6);
        assert(
          runs.every(
            (r) =>
              r.manualChain === id && r.sha === "abc" && r.state === "Done",
          ),
        );
        assert.equal(count(api, "approvals"), Number(risk === "high"));
        dry(api);
        api.original();
      },
    );

  test("Changed accounts block the parallel join even with a working Server API", async (t) => {
    const { api, body, byStep } = await parallelTrial(t);
    const secret = join(api.dir, "MERGEYARD_CLAUDE_TOKEN.secret");
    const token = readFileSync(secret, "utf8");
    api.mode("changed");
    // A replaced Claude token stops the trial before it starts. A changed
    // ChatGPT account shows only when the program runs.
    await api.call("workflow-trials", body, 400);
    writeFileSync(secret, token);
    const { id } = await start(api, body);
    const rows = await until(async () => {
      const s = await byStep();
      return (
        s.server?.state === "Done" &&
        s.claude?.state === "Done" &&
        s.codex?.state === "Blocked" &&
        s
      );
    });
    assert.equal(rows.reviews.state, "Waiting");
    assert.equal(rows.summary, undefined);
    assert.match(rows.codex.result, /account changed/);
    assert.equal(api.requests.length, 1);
    assert.deepEqual(
      turns(api).map((r) => r.provider),
      ["claude"],
    );
    await api.call("runs/" + id + "/cancel", {});
    const stopped = await byStep();
    for (const step of ["server", "claude"])
      assert.equal(stopped[step].state, "Done");
    for (const step of ["reviews", "codex"])
      assert.equal(stopped[step].state, "Cancelled");
    dry(api);
    api.original();
  });

  test("One explicit PR trial dispatches Server API, Claude and Codex with the pinned workflow and exactly one human decision", async (t) => {
    const api = await fixture(t);
    const server = await addAgent(api, api.cookie);
    const claude = await account(api, "claude", "opus");
    const codex = await account(api, "codex", "chosen");
    const accounts = [claude.choice, codex.choice];
    const steps = [
      read("server", server, { yes: "claude" }),
      read("claude", claude.actor, { inputs: ["server"], yes: "route" }),
      {
        id: "route",
        name: "Route",
        agent: "condition",
        condition: {
          mode: "all",
          rules: [
            { step: "claude", field: "outcome", op: "equals", value: "yes" },
          ],
        },
        yes: "gate",
      },
      { ...gate, yes: "codex" },
      read("codex", codex.actor, { inputs: ["server", "claude", "gate"] }),
    ];
    await save(api, steps);
    const body = trial(accounts);
    for (const selections of [
      [],
      [claude.choice],
      [claude.choice, claude.choice],
      [codex.choice, { ...claude.choice, identity: "0".repeat(64) }],
    ])
      await start(api, { ...body, accounts: selections }, 400);
    await start(
      api,
      {
        ...body,
        accounts: [{ ...claude.choice, model: "other" }, codex.choice],
      },
      422,
    );
    await start(api, body, 400, api.admin2);
    assert.equal(api.reads.length, 0);
    assert.equal(count(api, "runs"), 0);
    const { id } = await start(api, body);
    assert.equal(
      (await start(api, { ...body, accounts: [...accounts].reverse() })).id,
      id,
    );
    await api.call(
      "step-trials",
      { ...trial(), key: body.key, step: "server", accounts: undefined },
      409,
    );
    const held = id + 3;
    await waitFor(api, held, "Awaiting approval");
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].model, "fixture");
    assert.deepEqual(
      turns(api).map((r) => [r.provider, r.model]),
      [["claude", "opus"]],
    );
    assert.match(turns(api)[0].input, /Server review/);
    await api.call("runs/" + id + "/accept-trial", { sha: "abc" }, 409);
    await answer(api, held, 409, api.admin2);
    const snapshot = await api.snapshot();
    assert(
      snapshot.runs.every(
        (r) => r.manualChain === id && r.manualOwner === true,
      ),
    );
    const other = await (
      await fetch(api.origin + "/api/v1/snapshot", {
        headers: { cookie: api.admin2 },
      })
    ).json();
    assert(other.runs.every((r) => r.manualOwner === false));
    assert.doesNotMatch(
      JSON.stringify([
        snapshot.runs,
        snapshot.projects,
        snapshot.agents,
        other.runs,
      ]),
      new RegExp(
        accounts.map((a) => a.identity).join("|") +
          "|owner@example|fake-login-secret",
      ),
    );
    await save(api, [gate], 1);
    await start(api, trial(accounts), 409);
    assert.equal((await start(api, body)).id, id);
    await answer(api, held);
    await answer(api, held, 409);
    await waitFor(api, held + 1, "Done");
    assert.equal(count(api, "approvals"), 1);
    assert.equal(count(api, "runs"), 5);
    assert.equal(
      api.sql("SELECT count(*) FROM bindings WHERE workflow=1 AND answer=1"),
      "5",
    );
    assert.equal(
      api.sql("SELECT count(*) FROM manual_chains WHERE base='def'"),
      "5",
    );
    const final = turns(api).find((r) => r.provider === "codex");
    assert.equal(final.model, "chosen");
    assert.match(final.input, /Server review/);
    assert.match(final.input, /Reviewed by claude/);
    assert.doesNotMatch(final.input, /standalone trial/);
    assert.equal(api.requests.length, 1);
    dry(api);
    api.original();
  });

  test("On a keyless Mac account changes block the exact step and only the owner can explicitly retry it", async (t) => {
    const api = await fixture(t, {
      MERGEYARD_ANTHROPIC_KEY: "",
      MERGEYARD_MODEL: "",
    });
    const claude = await account(api, "claude", "opus");
    await save(api, [{ ...gate, yes: "review" }, read("review", claude.actor)]);
    const { id } = await start(api, trial([claude.choice]));
    api.sql(
      "INSERT INTO problems(repo,code,run,detail) VALUES('org/billing','subscription-claude'," +
        id +
        ",'Other request')",
    );
    const otherProblem = () =>
      api.sql("SELECT detail FROM problems WHERE code='subscription-claude'");
    api.mode("changed");
    await answer(api, id);
    const child = id + 1;
    await waitFor(api, child, "Blocked");
    assert.match(
      api.sql("SELECT result FROM runs WHERE id=" + child),
      /account changed/,
    );
    assert.deepEqual(turns(api), []);
    assert.equal(otherProblem(), "Other request");
    const retry = (decision, code, device) =>
      api.call("runs/" + child + "/decision", { decision }, code, device);
    api.mode("normal");
    await retry("resume", 409, api.admin2);
    await retry("retry-assignment", 409);
    await retry("resume", 204);
    await waitFor(api, child, "Done");
    assert.equal(otherProblem(), "Other request");
    assert.deepEqual(
      turns(api).map((r) => [r.provider, r.model]),
      [["claude", "opus"]],
    );
    const second = await start(api, trial([claude.choice]));
    await api.action("claude", "disconnect");
    await answer(api, second.id);
    await waitFor(api, second.id + 1, "Blocked");
    await api.call(
      "runs/" + (second.id + 1) + "/decision",
      { decision: "resume" },
      409,
    );
    await api.call("runs/" + second.id + "/cancel", {});
    assert.equal(state(api, second.id + 1), "Cancelled");
    assert.deepEqual(api.requests, []);
    dry(api);
    api.original();
  });
}

test("A service restart interrupts a running trial and a changed SHA prevents a fresh model call on resume", async (t) => {
  let release;
  const api = await fixture(
    t,
    {},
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
  assert.equal(state(api, id), "Reviewing");
  const restarted = await api.restart();
  release();
  assert.equal(state(api, id), "Interrupted");
  api.pr.head.sha = "changed";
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
  assert.equal(api.sql("SELECT sha FROM runs"), "abc");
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
