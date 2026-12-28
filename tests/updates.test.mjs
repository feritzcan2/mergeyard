import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { server } from "./fixture.mjs";

async function dashboard(t) {
  const service = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:1",
  });
  const sql = (statement) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      service.options.env.MERGEYARD_HOME + "/mergeyard.db",
      statement,
    ])
      .toString()
      .trim();
  const login = async (code) => {
    const res = await service.post("/api/v1/pair", { code });
    assert.equal(res.status, 200);
    return res.headers.get("set-cookie").split(";")[0];
  };
  const admin = await login(service.code);
  const post = async (path, data, status = 204) => {
    const res = await service.post("/api/v1/" + path, data, admin);
    assert.equal(res.status, status);
    return status === 200 && res.json();
  };
  const get = async (path, cookie = admin, status = 200) => {
    const response = await fetch(service.origin + "/api/v1/" + path, {
      headers: { cookie },
    });
    assert.equal(response.status, status, path);
    if (status !== 200) return;
    assert.equal(response.headers.get("cache-control"), "no-store");
    if (path.startsWith("runs/")) {
      const { device } = await get("me", cookie);
      assert.equal(response.headers.get("x-mergeyard-device"), device);
    }
    return response.json();
  };
  const updates = (cursor, cookie) => get("updates?since=" + cursor, cookie);
  sql("insert into projects(repo) values ('org/a'),('org/b')");
  return { ...service, admin, login, post, get, updates, sql };
}

function assertWindow(previous, delta, next) {
  const rows = new Map([...previous.runs, ...delta.runs].map((r) => [r.id, r]));
  assert.deepEqual(
    delta.runIds.map((id) => rows.get(id)),
    next.runs,
  );
  assert.equal(delta.cursor, next.cursor);
  assert.deepEqual(delta.me, next.me);
}

function scheduleHistory(id, version = 1) {
  const flow = {
    entry: "",
    triggers: id
      ? [{ on: "schedule", id, entry: "gate", every: 10, zone: "UTC" }]
      : [],
    steps: [{ id: "gate", name: "Gate", type: "approval" }],
  };
  return `INSERT INTO workflows(repo,version,body) VALUES('org/a',${version},'${JSON.stringify(flow)}');`;
}

const history =
  "with recursive ids(i) as (values(1) union all select i+1 from ids where i<210) " +
  "insert into runs(id,repo,number,request,state,result) select i,'org/a',i,'request-'||i,'Done','result-'||i from ids;";

function scheduleRuns(count) {
  return `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${count})
    INSERT INTO requests(id,repo) SELECT i,'org/a' FROM n;
    INSERT INTO request_sources SELECT id,repo,'often','schedule',id,json_object('kind','schedule','triggerId','often','every',10) FROM requests;
    INSERT INTO runs(repo,number,request,state) SELECT repo,-id,'start-'||id,'Done' FROM requests;
    INSERT INTO runs(repo,number,request,state) SELECT repo,-id,'step-'||id,'Done' FROM requests;`;
}

test("Updates · removing, aging and restoring schedules never displaces ordinary work", async (t) => {
  const { get, updates, sql } = await dashboard(t);
  sql(history + scheduleHistory("often") + scheduleRuns(1200));
  let state = await get("snapshot");
  const scheduled = (s) => s.runs.filter((r) => r.source?.kind === "schedule");
  assert.equal(state.runs.filter((r) => r.number > 0).length, 200);
  assert.equal(scheduled(state).length, 40);
  assert.equal(
    sql("SELECT count(*) FROM trigger_watch"),
    "0",
    "paused schedules reserve history",
  );
  async function change(statement, expected) {
    sql(statement);
    const delta = await updates(state.cursor);
    const next = await get("snapshot");
    assert.deepEqual(
      delta.runs.map((r) => r.id),
      expected ??
        next.runs
          .filter((r) => !state.runs.some((old) => old.id === r.id))
          .map((r) => r.id),
    );
    assertWindow(state, delta, next);
    state = next;
    return delta;
  }
  await change("UPDATE runs SET result='changed' WHERE id=210", [210]);
  const cursor = state.cursor;
  await change(scheduleHistory(null, 2), []);
  assert.equal(
    sql("SELECT count(*) FROM events WHERE run IS NOT NULL AND seq>" + cursor),
    "0",
  );
  assert.equal(sql("SELECT count(*) FROM runs WHERE schedule='often'"), "2400");
  assert.equal(state.runs.filter((r) => r.number > 0).length, 200);
  assert.equal(scheduled(state).length, 40);
  await change(`WITH RECURSIVE n(i) AS (VALUES(2000) UNION ALL SELECT i+1 FROM n WHERE i<2199)
    INSERT INTO runs(repo,number,request,state) SELECT 'org/a',i,'later-'||i,'Done' FROM n;`);
  assert.equal(scheduled(state).length, 0);
  // The wider ordinary window is not full, so it still includes this schedule.
  const wide = await get("snapshot?runs=1000");
  assert.equal(scheduled(wide).length, 200);
  await change("UPDATE runs SET state='Uncertain' WHERE id=211", [211]);
  assert.equal(scheduled(state).length, 1);
  await change(scheduleHistory("often", 3));
  assert.equal(scheduled(state).length, 41);
  // An unrelated workflow edit cannot resend the newly restored history.
  await change(scheduleHistory("often", 4), []);
  await change(scheduleHistory(null, 5), []);
  assert.equal(scheduled(state).length, 1);
  await change("UPDATE runs SET state='Done' WHERE id=211", []);
  assert.equal(scheduled(state).length, 0);
  // Ordinary deletions expose both older PRs and a retired schedule's results.
  await change("DELETE FROM runs WHERE number>=2100");
  assert.equal(scheduled(state).length, 40);
  assert.equal(state.runs.filter((r) => r.number > 0).length, 200);
});

test("Updates · a later step can expose retired schedule history without resending other rows", async (t) => {
  const { get, updates, sql } = await dashboard(t);
  sql(
    scheduleRuns(30) +
      history
        .replaceAll(
          "runs(id,repo,number,request,state,result)",
          "runs(repo,number,request,state,result)",
        )
        .replace("select i,'org/a',i", "select 'org/a',i"),
  );
  const before = await get("snapshot");
  assert(before.runs.every((r) => r.number > 0));
  sql(
    "INSERT INTO runs(repo,number,request,state) VALUES('org/a',-30,'late-step','Done');",
  );
  const delta = await updates(before.cursor);
  assert.equal(delta.runs.length, 41);
  assert(delta.runs.every((r) => r.number < 0));
  assertWindow(before, delta, await get("snapshot"));
  const cursor = delta.cursor;
  sql("UPDATE runs SET result='finished' WHERE request='late-step';");
  assert.equal((await updates(cursor)).runs.length, 1);
});

test("Updates · narrow run reads, bounded list, pinned reviews, old links and deletion backfill", async (t) => {
  const { get, updates, sql } = await dashboard(t);
  // What waits for an answer or goes on is listed, however old it is.
  sql(
    history +
      "update runs set state='Awaiting approval' where id=2; update runs set state='Reviewing' where id=4;",
  );
  const initial = await get("snapshot");
  assert.equal(initial.runs.length, 202);
  assert.deepEqual(
    initial.runs.slice(-2).map((r) => r.id),
    [4, 2],
  );
  assert.equal((await get("runs/1?repo=org%2Fa")).result, "result-1");
  await get("runs/1?repo=org%2Fb", undefined, 404);
  await get("runs/1?project=bad", undefined, 404);
  await get("runs/1?repo=", undefined, 404);
  await get("runs/999", undefined, 404);
  sql(
    "begin; update runs set state='Blocked' where id=210; update runs set result='changed' where id=210; commit;",
  );
  const changed = await updates(initial.cursor);
  assert.deepEqual(Object.keys(changed).sort(), [
    "cursor",
    "me",
    "runIds",
    "runs",
    "server",
  ]);
  assert.deepEqual(changed.runs, [await get("runs/210")]);
  assert.equal(changed.server.blocked, 1);
  assertWindow(initial, changed, await get("snapshot"));
  const before = await get("snapshot");
  sql(
    "delete from runs where id=210; update runs set state='Done' where id=2;",
  );
  const removed = await updates(before.cursor);
  assert.deepEqual(
    removed.runs.map((r) => r.id),
    [10],
  );
  assertWindow(before, removed, await get("snapshot"));
  await get("runs/210", undefined, 404);
  // An unrelated row with an unreadable projection must never be evaluated
  // while fetching a different run. A full query followed by a diff fails.
  sql("insert into step_outputs values(200,'malformed');");
  const cursor = sql("select max(seq) from events");
  sql("insert into step_outputs values(209,'{\"score\":4}')");
  const data = await updates(cursor);
  assert.deepEqual(data.runs, [await get("runs/209")]);
  assert.deepEqual(data.runs[0].data, { score: 4 });
});

test("Updates · viewer cannot inspect assignments, another project, credentials or administrator fields", async (t) => {
  const { login, post, get, updates, sql } = await dashboard(t);
  sql(history);
  const invite = await post(
    "devices/invite",
    { name: "Reader", repo: "org/a" },
    200,
  );
  const viewer = await login(invite.code);
  const initial = await get("snapshot", viewer);
  assert.equal((await get("runs/1", viewer)).result, "result-1");
  sql(
    "begin; insert into runs(id,repo,number,request,state,result) values(211,'org/b',1,'other','Done','private-other');" +
      "insert into assignments values(210,'helper','private-question',null,null,'private-context');" +
      "insert into problems(repo,code,run,detail) values('org/a','test',210,'private-assignment'),('org/a','mismatch',211,'private-project');" +
      'insert into workflows values(\'org/a\',1,\'{"steps":[{"id":"ask","type":"approval","name":"Gate"}]}\');' +
      "insert into bindings values(209,1,null,'ask',null);" +
      "update runs set result='private-approval' where id=209;" +
      "insert into first_trials(run,repo,digest) values(209,'org/a','private-secret');" +
      'insert into step_outputs values(209,\'{"note":"private-output"}\');' +
      "insert into manual_chains select 209,209,device,'base','private-accounts' from devices where role='admin' limit 1; commit;",
  );
  const patch = await updates(initial.cursor, viewer);
  const current = await get("snapshot", viewer);
  assertWindow(initial, patch, current);
  assert.deepEqual(patch.problems, []);
  assert.deepEqual(
    patch.runs.map((r) => r.id),
    [209, 10],
  );
  const row = await get("runs/209?project=org%2Fa", viewer);
  assert.deepEqual(row, patch.runs[0]);
  assert.equal(row.result, null);
  for (const key of [
    "trialKey",
    "canPublish",
    "manualChain",
    "manualOwner",
    "provider",
    "data",
  ])
    assert.equal(key in row, false);
  assert.doesNotMatch(
    JSON.stringify({ patch, current, row }),
    /private-|org\/b/,
  );
  assert.deepEqual(Object.keys(patch).sort(), [
    "cursor",
    "me",
    "problems",
    "projects",
    "runIds",
    "runs",
  ]);
  assert.equal((await get("runs/209")).manualOwner, true);
  await get("runs/210", viewer, 404);
  await get("runs/211", viewer, 404);
  await get("runs/211?repo=org%2Fa", viewer, 404);
  await get("runs/209/brief", viewer, 403);
  sql("update runs set result='private' where id in (210,211)");
  const hidden = await updates(current.cursor, viewer);
  assert.ok(hidden.cursor > current.cursor);
  assert.deepEqual(Object.keys(hidden).sort(), ["cursor", "me"]);
  await post("devices/" + current.me.device + "/revoke", {});
  await get("runs/209", viewer, 401);
  await get("updates?since=" + current.cursor, viewer, 401);
});

test("Updates · sparse collections include deletion, device invitation, settings and health changes", async (t) => {
  const { get, post, updates, sql } = await dashboard(t);
  let state = await get("snapshot");
  async function expect(...keys) {
    const patch = await updates(state.cursor);
    state = await get("snapshot");
    assert.deepEqual(
      Object.keys(patch).sort(),
      ["cursor", "me", ...keys].sort(),
    );
    for (const key of ["cursor", "me", ...keys]) {
      if (key !== "server") assert.deepEqual(patch[key], state[key], key);
    }
    return patch;
  }
  assert.equal((await expect("server")).server.degraded, false);
  await post("devices/invite", { repo: "org/a", name: "Invite" }, 200);
  assert.equal((await expect("devices")).devices.length, 2);
  await post("projects", { repo: "org/a", revision: 1, excluded: ["dev"] });
  assert.equal((await expect("projects")).projects[0].revision, 2);
  sql(
    "insert into problems(repo,code,detail) values('org/b','issue','offline')",
  );
  assert.equal(
    (await expect("problems", "server")).problems[0].detail,
    "offline",
  );
  sql("delete from problems; insert into github_sync values('org/b',123);");
  assert.equal((await expect("problems", "server")).server.sync["org/b"], 123);
  sql(
    "insert into agents values('a','Check',1,'{}'); insert into profiles values('List',1,'{}');",
  );
  await expect("agents", "profiles");
  await post("connections", {
    key: "MERGEYARD_SLACK_APP_TOKEN",
    value: "stub",
  });
  await expect(
    "connections",
    "connectionChecks",
    "githubAccess",
    "githubAccounts",
    "githubApp",
  );
  sql(
    "insert into contacts(account,login,team,member) values(1,'test','t','user');" +
      "insert into requests(id,repo,team,channel,thread) values(1,'org/a','t','c','th');" +
      "insert into request_messages(request,body) values(1,'note')",
  );
  assert.equal(
    (await expect("contacts", "requests")).requests[0].title,
    "note",
  );
  sql("delete from request_messages; delete from contacts");
  assert.equal((await expect("contacts", "requests")).requests[0].title, null);
});

test("Updates · cursors survive rollback and reconnect, reset on gaps or excessive history", async (t) => {
  const { get, updates, sql, restart, origin, admin } = await dashboard(t);
  const { cursor, me } = await get("snapshot");
  sql("begin; insert into project_names values('org/b','Billing'); rollback;");
  assert.equal((await updates(cursor)).cursor, cursor);
  await restart();
  sql("insert into project_names values('org/b','Billing')");
  const next = await updates(cursor);
  assert.equal(next.projects[1].name, "Billing");
  const events = await fetch(origin + "/api/v1/events", {
    headers: { cookie: admin, "last-event-id": String(cursor) },
    signal: AbortSignal.timeout(3000),
  });
  const reader = events.body.getReader();
  const first = await reader.read();
  await reader.cancel();
  // The restarted server may have recorded more since.
  const [, id] = /id: (\d+)\n/.exec(new TextDecoder().decode(first.value));
  assert.ok(Number(id) >= next.cursor);
  await get("updates", undefined, 400);
  await get("updates?since=invalid", undefined, 400);
  const latest = (await get("snapshot")).cursor;
  for (const since of [-1, latest + 1000])
    assert.deepEqual(await updates(since), {
      cursor: latest,
      me,
      reset: true,
    });
  sql(
    "delete from events where seq=" +
      next.cursor +
      "; delete from project_names;",
  );
  assert.equal((await updates(cursor)).reset, true);
  const old = (await get("snapshot")).cursor;
  sql(
    "with recursive ids(i) as (values(1) union all select i+1 from ids where i<1025) insert into events(run) select null from ids",
  );
  assert.equal((await updates(old)).reset, true);
});
