import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

async function workspace(t, env) {
  const api = await server(t, env, false);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const sql = (text) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      text,
    ])
      .toString()
      .trim();
  const get = async (path) =>
    (
      await fetch(api.origin + "/api/v1/" + path, { headers: { cookie } })
    ).json();
  const post = async (path, body, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/" + path, body, cookie)).status,
      status,
      path,
    );
  sql(`BEGIN;
    INSERT INTO projects(repo) VALUES('org/a');
    INSERT INTO policies(repo,enabled,version) VALUES('org/a',1,1);
    INSERT INTO runs(id,repo,number,request,sha,title,state,result,updated) VALUES
      (1,'org/a',1,'a','aa','Fix totals','Blocked','No network',1000),
      (2,'org/a',2,'b','bb','Add export','Interrupted','The computer disconnected.',2000);
    INSERT INTO automatic(run,base,version,publish) VALUES(1,'base',1,1),(2,'base',1,1);
    INSERT INTO problems(repo,code,detail,run) VALUES('org/a','runner-1','No network',1);
    COMMIT;`);
  const open = async () =>
    (await get("snapshot")).problems
      .filter((p) => !p.dismissed)
      .map((p) => p.code);
  return { sql, get, post, open };
}

test("Needs attention · lists stopped work with its subject, time and what can start again", async (t) => {
  const { get } = await workspace(t);
  const { problems } = await get("snapshot");
  assert.deepEqual(
    problems.map((p) => [p.code, p.number, p.title, p.since, p.resumable]),
    [
      ["interrupted-2", 2, "Add export", 2000, 1],
      ["runner-1", 1, "Fix totals", 1000, 1],
    ],
  );
});

test("Needs attention · a dismissal counts for the occurrence that was seen", async (t) => {
  const { sql, get, post, open } = await workspace(t);
  const row = { repo: "org/a", code: "runner-1" };
  await post("problems/dismiss", { ...row, since: 999 }, 409);
  await post("problems/dismiss", { ...row, code: "x", since: 1000 }, 409);
  const { cursor } = await get("snapshot");
  await post("problems/dismiss", { ...row, since: 1000 });
  assert.deepEqual(await open(), ["interrupted-2"]);
  // Open pages learn about it from the change alone.
  const patch = await get("updates?since=" + cursor);
  assert.deepEqual(
    patch.problems.map((p) => [p.code, p.dismissed]),
    [
      ["interrupted-2", 0],
      ["runner-1", 1],
    ],
  );
  sql("UPDATE problems SET hits=hits+1");
  assert.deepEqual(await open(), ["interrupted-2", "runner-1"]);
  // A standing condition stays until its cause is gone.
  sql(
    "INSERT INTO problems(repo,code,detail) VALUES('org/a','slack-connection','Offline')",
  );
  await post(
    "problems/dismiss",
    { repo: "org/a", code: "slack-connection", since: null },
    409,
  );
});

test("Needs attention · a step can stop reporting people without a Slack account", async (t) => {
  const { sql, get, post, open } = await workspace(t);
  sql(`INSERT INTO workflows(repo,version,body) VALUES('org/a',1,'{"entry":"tell","steps":[{"id":"tell","type":"wait","name":"Tell","delayMinutes":1}]}');
    INSERT INTO runs(id,repo,number,request,state) VALUES(3,'org/a',3,'c','Skipped'),(4,'org/a',4,'d','Skipped');
    INSERT INTO bindings(run,workflow,step) VALUES(1,1,'tell'),(3,1,'tell'),(4,1,'other');
    INSERT INTO problems(repo,code,detail,run) VALUES('org/a','unlinked-octo','No message sent.',3),('org/a','unlinked-ada','No message sent.',4);`);
  const mute = { repo: "org/a", step: "tell", muted: true };
  await post("problems/mute", { ...mute, step: "x" }, 409);
  const { cursor } = await get("snapshot");
  await post("problems/mute", mute);
  assert((await get("updates?since=" + cursor)).problems);
  // Work of the step that stopped and notices of other steps stay.
  const rest = ["interrupted-2", "runner-1", "unlinked-ada"];
  assert.deepEqual((await open()).sort(), rest);
  sql("UPDATE problems SET hits=hits+1 WHERE code='unlinked-octo'");
  assert.deepEqual((await open()).sort(), rest);
  await post("problems/mute", { ...mute, muted: false });
  assert.deepEqual((await open()).sort(), [...rest, "unlinked-octo"]);
});

test("Needs attention · work leaves the list with its state, and pages hear of it", async (t) => {
  const { sql, get, post, open } = await workspace(t);
  let { cursor } = await get("snapshot");
  const left = async () => {
    const patch = await get("updates?since=" + cursor);
    cursor = patch.cursor;
    return patch.problems?.map((p) => p.code);
  };
  await post("runs/2/decision", { decision: "resume" });
  assert.deepEqual(await left(), ["runner-1"]);
  // A new commit on the pull request starts over.
  sql(
    "INSERT INTO runs(repo,number,request,state) VALUES('org/a',1,'c','Done'); INSERT INTO automatic SELECT max(id),'base',1,1 FROM runs;",
  );
  assert.deepEqual(await left(), []);
  assert.deepEqual(await open(), []);
});

test("Needs attention · a change of the automation ends stopped work, which then cannot start again", async (t) => {
  const { get, post, open } = await workspace(t);
  await post("policy", { repo: "org/a", watch: false });
  assert.deepEqual(await open(), []);
  const { runs } = await get("snapshot");
  assert.deepEqual(
    runs.map((r) => [r.state, r.result]),
    [
      ["Superseded", "The computer disconnected."],
      ["Superseded", "No network"],
    ],
  );
  await post("runs/1/decision", { decision: "resume" }, 409);
});

test("Needs attention · stopped work on a closed pull request ends and keeps its reason", async (t) => {
  const github = createServer((req, res) =>
    res.end(req.url.includes("/pulls?state=open") ? '[{"number":1}]' : "[]"),
  );
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => github.close());
  const { sql, get, open } = await workspace(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + github.address().port,
    MERGEYARD_FIXTURE_SCAN_SECONDS: "1",
    MERGEYARD_GITHUB_TOKEN: "token",
  });
  // Only a project with a workflow is watched.
  sql(
    `INSERT INTO workflows(repo,version,body) VALUES('org/a',1,'{"entry":"one","steps":[{"id":"one","type":"wait","name":"Pause","delayMinutes":1}]}')`,
  );
  for (let i = 0; (await open()).length > 1; i++) {
    assert(i < 100, "The closed pull request was not noticed");
    await delay(50);
  }
  const { runs } = await get("snapshot");
  assert.deepEqual(
    runs.map((r) => [r.number, r.state, r.result]),
    [
      [
        2,
        "Superseded",
        "Pull request is no longer open.\nThe computer disconnected.",
      ],
      [1, "Blocked", "No network"],
    ],
  );
});
