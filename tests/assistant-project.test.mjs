import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantServer } from "./assistant-fixture.mjs";
import { addAgent } from "./fixture.mjs";
const a = "org/a",
  b = "org/b";
async function fixture(t) {
  const api = await assistantServer(t);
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
  assert.equal(
    requests.filter((r) => r.messages[0].content === "change").length,
    3,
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
