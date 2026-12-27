import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";
import { addAgent } from "./fixture.mjs";
const a = "org/a",
  b = "org/b";
async function fixture(t, env) {
  const api = await assistantServer(t, undefined, undefined, env);
  for (const repo of [a, b]) await api.call("projects", { repo });
  const propose = async (operation, expected = 200) => {
    api.suggest("change", { kind: "project", operation });
    const { preview } = await api.ask(a, "change", expected);
    if (expected === 200) assert.equal(preview.repo, a);
    return preview;
  };
  return { ...api, propose };
}

test("P22B · project settings apply once, no scope switch and no stale limit after a round trip", async (t) => {
  const { propose, call, apply, sql, snapshot } = await fixture(t);
  const before = await snapshot();
  for (const op of [
    { type: "runnerLimit", max: 4 },
    { type: "developers", add: ["invalid name"] },
    { type: "draftAccess", add: ["../"] },
    { type: "runnerLimit", max: 1, repo: b },
    { type: "setupRunner", script: "ignored" },
    { type: "setupRunner", docker: true },
    { type: "automation", watch: false, publish: true },
    { type: "answer", id: 9 },
    { type: "setToken", key: "x" },
    { type: "dropProject" },
  ])
    await propose(op, 400);
  await propose({ type: "automation", watch: true }, 409);
  assert.equal((await snapshot()).cursor, before.cursor);
  const limit = await propose({ type: "runnerLimit", max: 1 });
  assert.equal(sql("SELECT count(*) FROM limits"), "0");
  await call("limit", { repo: a, max: 2 });
  await call("limit", { repo: a, max: 3 });
  await apply(limit, 409);
  await apply(await propose({ type: "runnerLimit", max: 1 }));
  const raise = await propose({ type: "runnerLimit", max: 2 });
  await apply(raise, 400, undefined, false);
  await apply(raise);
  await apply(raise, 409);
  assert.equal(sql("SELECT repo,maximum FROM limits"), "org/a|2");
  await apply(await propose({ type: "developers", add: ["Dev"] }));
  const all = await propose({ type: "developers", remove: ["Dev"] });
  assert.match(all.impact.warnings.join(" "), /dev/);
  await apply(all);
  assert.equal(
    sql("SELECT repo,max(revision) FROM scopes GROUP BY repo ORDER BY repo"),
    "org/a|3\norg/b|1",
  );
  const draft = await propose({
    type: "draftAccess",
    all: false,
    add: ["src/"],
  });
  await apply(draft, 400, undefined, false);
  await apply(draft);
  assert.equal(
    sql("SELECT repo,paths FROM draft_policy ORDER BY repo"),
    'org/a|["src/"]\norg/b|[]',
  );
  const setup = await propose({ type: "setupRunner" });
  assert.match(setup.impact.warnings.join(" "), /root inside the VM/);
  await apply(setup, 400, undefined, false);
  assert.equal(sql("SELECT count(*) FROM runners"), "0");
  assert.equal(sql("SELECT count(*) FROM runs"), "0");
  assert.equal(
    sql("SELECT count(*) FROM assistant_changes WHERE repo='org/b'"),
    "0",
  );
});

test("P22B · trials and assignments only enqueue after approval, no posting and no foreign jobs", async (t) => {
  const api = await fixture(t);
  const { call, propose, apply, sql, other, requests } = api;
  const id = await addAgent(api, api.cookie);
  await call("workflows", {
    repo: a,
    version: 0,
    flow: {
      entry: "first",
      steps: [
        {
          id: "first",
          agent: "read",
          actor: id,
          name: "Review",
          instructions: "Assess",
          publish: true,
        },
      ],
    },
  });
  await propose({ type: "stepTrial", number: 1, step: "Missing" }, 400);
  const trial = await propose({
    type: "stepTrial",
    number: 19,
    step: "Review",
  });
  assert.equal(sql("SELECT count(*) FROM runs"), "0");
  assert.deepEqual(other, []);
  await apply(trial, 400, undefined, false);
  await apply(trial);
  await apply(trial, 409);
  const job = await propose({
    type: "assignment",
    number: 20,
    question: "Look only at performance",
  });
  assert.match(job.impact.warnings.join(" "), /PR #20/);
  await apply(job);
  assert.equal(
    sql("SELECT repo,number FROM runs ORDER BY id"),
    "org/a|19\norg/a|20",
  );
  assert.equal(sql("SELECT count(*) FROM bindings"), "1");
  assert.equal(sql("SELECT count(*) FROM assignments"), "1");
  assert.equal(sql("SELECT count(*) FROM automatic"), "0");
  assert.equal(sql("SELECT count(*) FROM effects"), "0");
  assert.ok(!other.some((r) => r.startsWith("POST ")));
  assert.doesNotMatch(sql("SELECT * FROM assistant_changes"), /performance/);
  // The unknown step went back to the model twice.
  assert.equal(
    requests.filter((r) => r.messages[0].content === "change").length,
    5,
  );
  sql(
    "INSERT INTO runs(id,repo,number,request,state) VALUES (10,'org/a',91,'a-test-cancel','Waiting'),(11,'org/b',91,'b-test-cancel','Waiting'),(12,'org/b',91,'b-retry','Blocked')",
  );
  for (const [id, type] of [
    [11, "cancelRun"],
    [12, "retryRun"],
    [101, "cancelRun"],
  ])
    await propose({ type, id }, 409);
  const cancel = await propose({ type: "cancelRun", id: 10 });
  assert.equal(sql("SELECT state FROM runs WHERE id=10"), "Waiting");
  sql("UPDATE runs SET state='Awaiting approval' WHERE id=10");
  await apply(cancel, 409);
  await apply(await propose({ type: "cancelRun", id: 10 }));
  assert.equal(sql("SELECT state FROM runs WHERE id=10"), "Cancelled");
  assert.equal(sql("SELECT state FROM runs WHERE id=11"), "Waiting");
});

test("P22B · automation approval pins the actual set of superseded runs", async (t) => {
  const { call, propose, apply, sql } = await fixture(t);
  await call("workflows", {
    repo: a,
    version: 0,
    flow: {
      entry: "ask",
      steps: [
        { id: "ask", name: "Ask", agent: "approval", instructions: "Proceed?" },
      ],
    },
  });
  const monitor = await propose({
    type: "automation",
    watch: true,
    publish: false,
  });
  await apply(monitor, 400, undefined, false);
  await apply(monitor);
  const live = await propose({ type: "automation", publish: true });
  assert.match(live.impact.warnings.join(" "), /Slack/);
  assert.deepEqual(live.change.operation, {
    type: "automation",
    watch: true,
    publish: true,
  });
  assert.equal(sql("SELECT publish FROM projects WHERE repo='org/a'"), "0");
  sql(
    "INSERT INTO runs(id,repo,number,request,state) VALUES (10,'org/a',99,'automatic-test','Waiting');INSERT INTO automatic VALUES(10,'base',1,0)",
  );
  await apply(live, 409);
  const off = await propose({ type: "automation", watch: false });
  assert.match(off.impact.warnings.join(" "), /10/);
  await apply(off);
  assert.equal(sql("SELECT state FROM runs WHERE id=10"), "Superseded");
  assert.equal(sql("SELECT count(*) FROM projects WHERE publish=1"), "0");
  assert.equal(sql("SELECT repo,enabled,version FROM policies"), "org/a|0|2");
});

test("P22B · add and remove only the named list entries, show both lists and flag model-authored text", async (t) => {
  const { propose, call, apply, sql } = await fixture(t);
  await call("projects", { repo: a, revision: 1, excluded: ["alice"] });
  await call("projects/drafts", {
    repo: a,
    version: 0,
    paths: ["src/"],
    all: false,
  });
  const users = await propose({ type: "developers", add: ["Bob"] });
  assert.deepEqual(users.impact.lists, [["alice"], ["alice", "bob"]]);
  await apply(users);
  const directories = await propose({ type: "draftAccess", add: ["tests/"] });
  assert.deepEqual(directories.impact.lists, [["src/"], ["src/", "tests/"]]);
  await apply(directories);
  await apply(await propose({ type: "developers", remove: ["BOB"] }));
  await apply(await propose({ type: "draftAccess", remove: ["src/"] }));
  assert.equal(
    sql(
      "SELECT excluded FROM scopes WHERE repo='org/a' ORDER BY revision DESC LIMIT 1",
    ),
    "alice",
  );
  assert.equal(
    sql("SELECT paths FROM draft_policy WHERE repo='org/a'"),
    '["tests/"]',
  );
  await propose({ type: "developers", excluded: ["another"] }, 400);
  const task = await propose({
    type: "assignment",
    number: 3,
    question: "Model generated question.",
  });
  assert.match(task.impact.warnings.join(" "), /reworded/);
});

test("P25 · only selected run metadata is sent initially, even with a pending suggestion", async (t) => {
  const { call, sql, requests, suggest } = await fixture(t);
  sql(
    "INSERT INTO runs(id,repo,number,request,state,result) VALUES(10,'org/a',91,'a-run','Waiting','Recorded here'||char(10)||'private-github-key'||char(10)||'Authorization: unsafe'||char(10)||hex(zeroblob(4500))||'Final diagnostic'),(11,'org/b',42,'b-run','Waiting','private elsewhere')",
  );
  const path = "projects/" + a + "/assistant";
  const message = "What happened to this run?";
  suggest(message, { kind: "inspect", view: "run" });
  await call(path, { message, run: 11 }, 409);
  await call(path, { message, run: 12 }, 409);
  await call(path, { message, run: 10, focus: { step: "s", version: 1 } }, 400);
  await call("assistant", { message, run: 10 }, 400);
  assert.equal(requests.length, 0);
  await call(path, { message }, 400);
  const help = { kind: "project", operation: { type: "runnerLimit", max: 2 } };
  suggest("Lower the limit", help);
  const { thread, preview } = await call(
    path,
    { message: "Lower the limit" },
    200,
  );
  const info = await call(
    path,
    { message, run: 10, thread, prior: preview.id },
    200,
  );
  assert.equal(info.preview.id, preview.id);
  assert.match(info.reply, /Run #10 · Waiting · PR #91/);
  assert.match(info.reply, /Recorded here/);
  assert.match(info.reply, /\[truncated\]/);
  assert.match(info.reply, /Final diagnostic/);
  assert.doesNotMatch(info.reply, /private|unsafe|Authorization/);
  const payload = requests.at(-1);
  assert.deepEqual(payload.messages[0], { role: "user", content: message });
  const context = assistantData(payload);
  assert.equal(context.scope, a);
  assert.equal(context.selectedRun.id, 10);
  assert.equal(context.selectedRun.number, 91);
  assert.equal(context.history[0].message, "Lower the limit");
  assert.doesNotMatch(
    JSON.stringify(payload),
    /org\/b|Recorded here|Final diagnostic|private-github-key/,
  );
  assert.equal(sql("SELECT count(*) FROM assistant_changes"), "0");
});
test("P24C · explicit run selection survives a sequence, cannot be retargeted and still requires a current single-use approval", async (t) => {
  const { call, sql, requests, suggest, responses, apply } = await fixture(t);
  sql(
    "INSERT INTO runs(id,repo,number,request,state) VALUES(10,'org/a',5,'r1','Waiting'),(11,'org/a',6,'r2','Waiting')",
  );
  const path = "projects/" + a + "/assistant";
  const cancel = { kind: "project", operation: { type: "cancelRun" } };
  suggest("Cancel this", cancel);
  suggest("Retarget", {
    kind: "project",
    operation: { type: "cancelRun", id: 11 },
  });
  await call(path, { message: "Cancel this" }, 400);
  await call(path, { message: "Retarget", run: 10 }, 400);
  responses.set("Limit jobs and cancel this", {
    reply: "Review these.",
    actions: [
      { kind: "project", operation: { type: "runnerLimit", max: 2 } },
      cancel,
    ],
  });
  const result = await call(
    path,
    { message: "Limit jobs and cancel this", run: 10 },
    200,
  );
  assert.deepEqual(result.preview.later, ["Cancel run #10"]);
  const { next } = await apply(result.preview, 200);
  assert.equal(next.change.operation.id, 10);
  assert.equal(sql("SELECT count(*) FROM runs WHERE state='Waiting'"), "2");
  sql("UPDATE runs SET result='Updated' WHERE id=10");
  await apply(next, 409);
  const { preview } = await call(
    path,
    { message: "Cancel this", run: 10 },
    200,
  );
  await apply(preview, 400, undefined, false);
  await apply(preview);
  await apply(preview, 409);
  assert.equal(sql("SELECT state FROM runs WHERE id=10"), "Cancelled");
  assert.equal(sql("SELECT state FROM runs WHERE id=11"), "Waiting");
  // Both refused jobs went back to the model twice, and stayed refused.
  assert.equal(requests.length, 8);
});

test("P24C · the selected job supplies the PR locally, and a retry names the exact workflow used", async (t) => {
  const api = await fixture(t);
  const { call, sql, requests, suggest } = api;
  const path = "projects/" + a + "/assistant";
  const actor = await addAgent(api, api.cookie);
  for (const [version, name] of [
    [0, "Original check"],
    [1, "Current check"],
  ])
    await call("workflows", {
      repo: a,
      version,
      flow: {
        entry: "check",
        steps: [
          {
            id: "check",
            agent: "read",
            actor,
            name,
            instructions: "Look for bugs",
          },
        ],
      },
    });
  sql(
    "INSERT INTO runs(id,repo,number,request,state,result) VALUES (10,'org/a',91,'a-run','Blocked','Network interruption'), (11,'org/a',0,'setup','Waiting','Setup'); INSERT INTO bindings(run, workflow, step) VALUES (10,1,'check'); INSERT INTO policies(repo,enabled,version,seeded) VALUES('org/a',1,1,1); INSERT INTO automatic(run,base,version,publish) VALUES (10,'base',1,0)",
  );
  suggest("Status?", { kind: "inspect", view: "run" });
  const info = await call(path, { message: "Status?", run: 10 }, 200);
  assert.match(info.reply, /Workflow v1 · Original check/);
  assert.doesNotMatch(info.reply, /Current check/);
  for (const [message, operation] of [
    ["Run Current check here", { type: "stepTrial", step: "Current check" }],
    [
      "Ask about its stability",
      { type: "assignment", question: "Ask about its stability" },
    ],
  ]) {
    suggest(message, { kind: "project", operation });
    await call(path, { message, run: 11 }, 400);
    await call(path, { message }, 400);
    const { preview } = await call(path, { message, run: 10 }, 200);
    assert.equal(preview.change.operation.number, 91);
    assert.match(preview.impact.warnings.join(" "), /PR #91/);
    suggest("Different PR", {
      kind: "project",
      operation: { ...operation, number: 92 },
    });
    await call(path, { message: "Different PR", run: 10 }, 400);
  }
  suggest("Retry this job", {
    kind: "project",
    operation: { type: "retryRun" },
  });
  const { preview } = await call(
    path,
    { message: "Retry this job", run: 10 },
    200,
  );
  assert.match(
    preview.impact.warnings.join(" "),
    /Retry run #10.*original workflow v1/,
  );
  assert.equal(sql("SELECT state FROM runs WHERE id=10"), "Blocked");
  assert.equal(sql("SELECT count(*) FROM runs"), "2");
  assert.equal(sql("SELECT count(*) FROM assistant_changes"), "0");
  const context = assistantData(requests.at(-1));
  assert.equal(context.version, 2);
  assert.equal(context.selectedRun.workflow, 1);
  assert.equal(context.selectedRun.number, 91);
  assert.doesNotMatch(
    JSON.stringify(requests),
    /Original check|Network interruption|org\/b/,
  );
});

test("P25 · deleting a workflow step needs its own single-use approval", async (t) => {
  const api = await fixture(t);
  const step = {
    id: "one",
    name: "One",
    agent: "approval",
    instructions: "Approve?",
    yes: "two",
  };
  const last = { id: "two", name: "Two", agent: "wait", delayMinutes: 1 };
  await api.call("workflows", {
    repo: a,
    version: 0,
    flow: { entry: "one", steps: [step, last] },
  });
  const message = "Create the Agent, delete the wait, reduce the runner limit";
  api.responses.set(message, {
    reply: "Review.",
    actions: [
      {
        kind: "agent",
        mode: "create",
        name: "Planner",
        fields: { expertise: "Review requirements" },
      },
      { kind: "removeStep", name: "two", keep: "yes" },
      { kind: "project", operation: { type: "runnerLimit", max: 2 } },
    ],
  });
  const { preview } = await api.ask(a, message);
  assert.equal(preview.total, 3);
  assert.match(preview.groups[1].reason, /Removes/);
  const { next: removal } = await api.apply(preview, 200);
  await api.apply(preview, 409);
  await api.apply(removal, 400, undefined, false);
  assert.equal(api.sql("select max(version) from workflows"), "1");
  const { next: limit } = await api.apply(removal, 200);
  assert.equal(api.sql("select max(version) from workflows"), "2");
  await api.apply(removal, 409);
  await api.call("changes/discard", { repo: a, id: limit.id });
  assert.equal(api.sql("select count(*) from limits"), "0");
});

test("Assistant prepares a project's environment after approval, needs a runner and a sign-in", async (t) => {
  const prepare = { type: "prepareEnvironment", note: "Use PostgreSQL 16" };
  const signedOut = await fixture(t);
  signedOut.sql("INSERT INTO runners VALUES('org/a','test','Failed')");
  await signedOut.propose(prepare, 409);

  const api = await fixture(t, {
    MERGEYARD_CLAUDE_TOKEN: "sk-ant-oat01-" + "fixture_".repeat(12),
  });
  const { propose, apply, call, sql, requests } = api;
  await propose(prepare, 409);
  sql("INSERT INTO runners VALUES('org/a','test','Failed')");
  await propose(prepare, 409);
  let calls = 0;
  api.responses.set("state", () =>
    calls++ ? { reply: "Seen." } : { reads: [{ view: "overview" }] },
  );
  await api.ask(a, "state");
  const context = JSON.stringify(assistantData(requests.at(-1)));
  assert.match(context, /"environment":null/);
  assert.match(context, /"codingSignIn":true/);
  await propose({ ...prepare, script: "ignored" }, 400);
  assert.equal(sql("SELECT count(*) FROM preparations"), "0");
  await call("projects/environment", { repo: a }, 409);

  sql("UPDATE runners SET state='Stopped'");
  const plan = await propose(prepare);
  assert.match(plan.impact.warnings.join(" "), /root access inside the VM/);
  await apply(plan, 400, undefined, false);
  assert.equal(sql("SELECT count(*) FROM runs"), "0");
});
