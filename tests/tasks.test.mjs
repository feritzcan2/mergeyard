// A task from the outside: who it belongs to, and what stays one task.
import test from "node:test";
import assert from "node:assert/strict";
import { assistantServer } from "./assistant-fixture.mjs";

async function setup(t) {
  const api = await assistantServer(t);
  const { cookie } = api;
  const post = (path, body, user = cookie) =>
    api.post("/api/v1/" + path, body, user);
  assert.equal((await post("projects", { repo: "org/a" })).status, 204);
  api.sql(`INSERT INTO developers(account,login,bot) VALUES(7,'dana',0),(9,'app[bot]',1);
    INSERT OR REPLACE INTO slack_status(id,state,team) VALUES(1,'Connected','T1');
    INSERT INTO slack_names VALUES('U1','Ada'),('C1','general');
    INSERT INTO tasks(id,repo,title) VALUES(1,'org/a','Export');
    INSERT INTO runs(id,repo,number,request,state,title,task) VALUES(1,'org/a',1,'one','Done','Export',1);`);
  const get = async (path, user = cookie) => {
    const res = await fetch(api.origin + "/api/v1/" + path, {
      headers: { cookie: user },
    });
    return res.ok ? res.json() : {};
  };
  return { ...api, post, get };
}

test("Tasks — an administrator gives a task an owner and a developer", async (t) => {
  const { post, get } = await setup(t);
  const [task] = (await get("tasks")).tasks;
  assert.deepEqual(
    [task.title, task.owner, task.developer],
    ["Export", null, null],
  );
  const { cursor, runs } = await get("snapshot");
  assert.deepEqual([runs[0].task, runs[0].taskTitle], [1, "Export"]);
  const ada = { provider: "slack", namespace: "T1", subject: "U1" };
  const dana = { provider: "github", namespace: "", subject: "7" };
  const set = async (role, person) =>
    (await post("tasks/1", { role, person })).status;
  assert.equal(await set("owner", ada), 204);
  assert.equal(await set("developer", dana), 204);
  const one = async () => (await get("tasks/1")).tasks[0];
  assert.deepEqual((await one()).owner, { ...ada, name: "Ada" });
  assert.deepEqual((await one()).developer, { ...dana, name: "dana" });
  // An open page reads again after this.
  assert((await get("snapshot")).cursor > cursor);
  assert.equal(await set("owner", null), 204);
  assert.equal((await one()).owner, null);
  assert.equal((await one()).developer.name, "dana");
  // A bot, a channel, another workspace and a stranger are no people here.
  for (const person of [
    { ...dana, subject: "9" },
    { ...ada, subject: "C1" },
    { ...ada, namespace: "T2" },
    { ...dana, subject: "8" },
  ])
    assert.equal(await set("owner", person), 409, JSON.stringify(person));
  assert.equal(
    (await post("tasks/2", { role: "owner", person: ada })).status,
    409,
  );
});

test("Tasks — the list says how each one stands, and a viewer sees only their projects", async (t) => {
  const api = await setup(t);
  const { post, get, sql, call, login } = api;
  assert.equal((await post("projects", { repo: "org/b" })).status, 204);
  const start = (id, task, state, due) => `
    INSERT INTO tasks(id,repo,title,created) VALUES(${task},'org/a','Nightly',${task});
    INSERT INTO requests(id,repo,source,task) VALUES(${id},'org/a','schedule',${task});
    INSERT INTO request_sources(request,repo,trigger_id,kind,occurrence,snapshot)
      VALUES(${id},'org/a','night','schedule','${id}','{"kind":"schedule","triggerId":"night","due":${due}}');
    INSERT INTO runs(id,repo,number,request,state,task,updated) VALUES(${100 + id},'org/a',-${id},'s${id}','${state}',${task},${task});`;
  // An earlier start that ended is no longer listed. One that stopped is.
  sql(`BEGIN;${start(1, 10, "Done", 1)}${start(2, 11, "Blocked", 2)}${start(3, 12, "Done", 3)}
    INSERT INTO tasks(id,repo,title,created) VALUES(20,'org/b','Other',20);
    INSERT INTO task_pulls VALUES('org/a',1,1),('org/a',5,1);
    -- The first commit stopped, and the next one waits for an answer.
    INSERT INTO runs(id,repo,number,request,state,task) VALUES
      (201,'org/a',1,'x','Blocked',1),(202,'org/a',1,'y','Done',1);
    COMMIT;`);
  const ids = (list) => list.tasks.map((x) => x.id).sort((a, b) => a - b);
  assert.deepEqual(ids(await get("tasks")), [1, 11, 12, 20]);
  assert.deepEqual(ids(await get("tasks?repo=org%2Fb")), [20]);
  const task = async () => (await get("tasks/1")).tasks[0];
  assert.deepEqual((await task()).pulls, [1, 5]);
  // What a newer start replaced says nothing any more.
  assert.equal((await task()).state, "Done");
  sql("UPDATE runs SET state='Awaiting approval' WHERE id=1");
  assert.equal((await task()).run, 1);
  assert.deepEqual(
    (await get("tasks/1")).runs.map((r) => r.id),
    [202, 201, 1],
  );

  // Whoever only watches one project gets its tasks, without the people.
  const invite = await call(
    "devices/invite",
    { name: "Viewer", repo: "org/b" },
    200,
  );
  const viewer = await login(invite.code);
  sql(`INSERT INTO identities VALUES(1,'github','','7','dana');
    UPDATE tasks SET owner=1,developer=1;`);
  const seen = await get("tasks", viewer);
  assert.deepEqual(ids(seen), [20]);
  assert.deepEqual(
    [seen.tasks[0].owner, seen.tasks[0].developer],
    [null, null],
  );
  assert.equal((await get("tasks/20", viewer)).tasks.length, 1);
  assert.equal((await get("tasks/1", viewer)).tasks, undefined);
  const refused = await post(
    "tasks/20",
    { role: "owner", person: null },
    viewer,
  );
  assert.equal(refused.status, 403);
});
