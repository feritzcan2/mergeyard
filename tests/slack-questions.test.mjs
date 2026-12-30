// An approval step asks one person in a direct message, whatever started the
// work. Slack and GitHub are local.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { repo, said, workspace } from "./slack-fixture.mjs";

const ada = {
  integration: "slack",
  team: "T10001",
  id: "U10001",
  name: "Ada Lovelace",
};
const confirm = (extra = {}) => ({
  id: "ask",
  name: "Confirm",
  type: "approval",
  instructions: "May the agent fix this?",
  yes: "pause",
  recipient: ada,
  ...extra,
});
const pause = { id: "pause", name: "Pause", type: "wait", delayMinutes: 60 };
const night = {
  on: "schedule",
  id: "night",
  every: 1440,
  zone: "Europe/Berlin",
  entry: "ask",
};

async function setup(t) {
  const f = await workspace(t);
  f.mock.files = { "export.js": "old" };
  const state = { opens: 0, reachable: true };
  f.mock.other = (req, res) => {
    if (new URL(req.url, "http://local").pathname !== "/api/conversations.open")
      return false;
    state.opens++;
    res.end(
      JSON.stringify(
        state.reachable
          ? { ok: true, channel: { id: "D10001" } }
          : { ok: false, error: "user_not_found" },
      ),
    );
    return true;
  };
  const save = (steps, status) =>
    f.call(
      "workflows",
      { repo, version: 0, flow: { entry: "", triggers: [night], steps } },
      status,
    );
  const begin = async () => {
    await save([confirm(), pause]);
    await f.call("policy", { repo, watch: true });
    await f.call("schedules/night/run", {
      repo,
      version: 1,
      key: randomUUID(),
    });
    return (await f.until((s) => s.runs.some(waiting))).runs.find(waiting);
  };
  const waiting = (r) => r.state === "Awaiting approval";
  const eventually = async (check) => {
    for (let i = 0; i < 160; i++) {
      const found = check();
      if (found) return found;
      await delay(50);
    }
    assert.fail(
      f.api.sql(
        "SELECT * FROM questions; SELECT id,state,result FROM runs; SELECT * FROM automatic; SELECT * FROM policies",
      ),
    );
  };
  return { ...f, state, save, begin, eventually };
}

test("a person answers the question of a schedule in a direct message", async (t) => {
  const f = await setup(t);
  const run = await f.begin();
  const message = await f.eventually(() => f.mock.posted[0]);
  assert.equal(message.channel, "D10001");
  assert.equal(message.thread_ts, undefined);
  assert.match(said(message), /org\/repo · /);
  assert.match(JSON.stringify(message.blocks[0]), /Schedule /);
  assert.equal(said(message, 1), "May the agent fix this?");

  // Nobody else can answer, whatever Slack sends.
  await f.press(message, "Approve", "U10002");
  await delay(900);
  assert.equal(
    f.api.sql(`SELECT state FROM runs WHERE id=${run.id}`),
    "Awaiting approval",
  );

  await f.press(message, "Approve", ada.id);
  await f.until((s) => s.runs.some((r) => r.state === "Waiting"));
  assert.equal(
    f.api.sql("SELECT device,answer FROM approvals"),
    "slack:U10001|1",
  );
  const closed = await f.eventually(() => f.mock.updated[0]);
  assert.equal(closed.text, "Approved by Ada Lovelace.");
  assert.equal(closed.ts, message.ts);
  assert(!closed.blocks.some((b) => b.type === "actions"));

  // A second press changes nothing.
  await f.press(message, "Decline", ada.id);
  await delay(900);
  assert.equal(f.api.sql("SELECT count(*),min(answer) FROM approvals"), "1|1");
  assert.equal(f.mock.posted.length, 1);
});

test("declining takes the other route, and an answer in the app closes the message", async (t) => {
  const f = await setup(t);
  await f.begin();
  await f.press(await f.eventually(() => f.mock.posted[0]), "Decline", ada.id);
  await f.eventually(() => f.mock.updated[0]);
  assert.equal(f.mock.updated[0].text, "Declined by Ada Lovelace.");
  assert.equal(f.api.sql("SELECT count(*) FROM runs"), "1");

  await f.call("schedules/night/run", { repo, version: 1, key: randomUUID() });
  await f.eventually(() => f.mock.posted[1]);
  const run = (
    await f.until((s) => s.runs.some((r) => r.state === "Awaiting approval"))
  ).runs.find((r) => r.state === "Awaiting approval");
  await f.call(`runs/${run.id}/answer`, { sha: run.sha, yes: true });
  await f.eventually(() => f.mock.updated[1]);
  assert.equal(
    f.mock.updated[1].text,
    "Approved by an administrator in MergeYard.",
  );
});

test("a question that Slack cannot deliver stays in the app and says so", async (t) => {
  const f = await setup(t);
  f.state.reachable = false;
  const run = await f.begin();
  await f.eventually(() => f.state.opens);
  await delay(300);
  f.api.sql("UPDATE questions SET due=0,tries=5");
  await f.eventually(
    () => f.api.sql("SELECT delivery FROM questions") === "Failed",
  );
  assert.match(
    f.api.sql(`SELECT state||result FROM runs WHERE id=${run.id}`),
    /Awaiting approval[^]*could not deliver this question to Ada Lovelace\. Answer it here/,
  );
  assert.equal(f.mock.posted.length, 0);
});

test("only an approval or a message has a recipient, and a question goes to one person", async (t) => {
  const f = await setup(t);
  const channel = { ...ada, id: "C10001", name: "#billing" };
  await f.save([confirm({ recipient: channel }), pause], 400);
  await f.save([confirm(), { ...pause, recipient: ada }], 400);

  // Assistant finds the person by name and says what they may do.
  await f.save([confirm({ recipient: undefined }), pause]);
  const plan = await f.propose({
    kind: "step",
    name: "ask",
    fields: { recipient: "Ada Lovelace" },
  });
  assert.match(JSON.stringify(plan), /Asks Ada Lovelace in Slack/);
  await f.apply(plan);
  const { graph } = (await f.snap()).projects.find((p) => p.repo === repo);
  assert.deepEqual(JSON.parse(graph).steps[0].recipient, ada);
});

test("a pull request that changed is not approved, and an open one is", async (t) => {
  const f = await setup(t);
  const sha = "c".repeat(40);
  const base = "b".repeat(40);
  const pull = (head) => ({
    number: 7,
    title: "Export",
    state: "open",
    draft: false,
    user: { id: 7, login: "octo", type: "User" },
    head: { sha: head, ref: "export", repo: { full_name: repo } },
    base: { sha: base, ref: "main", repo: { full_name: repo } },
    labels: [],
  });
  let head = sha;
  const other = f.mock.other;
  f.mock.other = (req, res, raw) => {
    if (req.url.startsWith(`/repos/${repo}/pulls/7`)) {
      res.end(JSON.stringify(pull(head)));
      return true;
    }
    // The list is a moment behind, so only the answer itself sees the push.
    if (req.url.startsWith(`/repos/${repo}/pulls?`)) {
      res.end(JSON.stringify([pull(sha)]));
      return true;
    }
    return other(req, res, raw);
  };
  await f.call("workflows", {
    repo,
    version: 0,
    flow: { entry: "ask", steps: [confirm(), pause] },
  });
  await f.call("policy", { repo, watch: true });
  await f.until((s) => s.projects.find((p) => p.repo === repo).seeded);
  // The step waits like after a start by the watcher.
  const wait = (id) =>
    f.api.sql(
      `INSERT INTO runs(id,repo,number,request,sha,title,state,result) VALUES(${id},'${repo}',7,'pr-${id}','${sha}','Export','Awaiting approval','?');
       INSERT INTO automatic SELECT ${id},'${base}',version,0 FROM policies WHERE repo='${repo}';
       INSERT INTO bindings(run,workflow,parent,step) VALUES(${id},1,NULL,'ask');
       INSERT INTO questions(run,team,member,name,body,marker) VALUES(${id},'T10001','U10001','Ada Lovelace','Go on?','mark-${id}')`,
    );
  wait(100);
  const first = await f.eventually(() => f.mock.posted[0]);
  assert.match(
    JSON.stringify(first.blocks[0]),
    /https:\/\/github\.com\/org\/repo\/pull\/7/,
  );
  await f.press(first, "Approve", ada.id);
  await f.eventually(
    () => f.api.sql("SELECT state FROM runs WHERE id=100") === "Done",
  );

  wait(200);
  const second = await f.eventually(() => f.mock.posted[1]);
  head = "d".repeat(40);
  await f.press(second, "Approve", ada.id);
  await f.eventually(
    () => f.api.sql("SELECT state FROM runs WHERE id=200") === "Superseded",
  );
  assert.match(
    f.api.sql("SELECT result FROM runs WHERE id=200"),
    /changed before approval/,
  );
  await f.eventually(() => f.mock.updated[1]);
  assert.equal(f.mock.updated[1].text, "This question is closed.");
});
