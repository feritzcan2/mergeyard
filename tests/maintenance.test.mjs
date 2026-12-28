import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { server } from "./fixture.mjs";

test("P13 · offline backup includes WAL, restores once and cannot replay work", async (t) => {
  const api = await server(t);
  const original = api.options.env.MERGEYARD_HOME;
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-backup-"));
  const file = join(dir, "test.backup");
  const dest = join(dir, "clean");
  const db = (root) => join(root, "mergeyard.db");
  const sql = (target, q) =>
    execFileSync("sqlite3", [target, q], { encoding: "utf8" }).trim();
  function maintenance(home, ...args) {
    const p = spawnSync(api.binary, args, {
      env: { HOME: home, MERGEYARD_HOME: home },
      timeout: 15000,
      encoding: "utf8",
    });
    assert.ifError(p.error);
    return p;
  }
  function success(home, ...args) {
    const p = maintenance(home, ...args);
    assert.equal(p.status, 0, p.stderr);
    return p.stdout;
  }
  function reject(home, ...args) {
    const p = maintenance(home, ...args);
    assert.notEqual(p.status, 0);
    return p.stderr;
  }
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  assert.equal(
    (await api.post("/api/v1/projects", { repo: "org/private" }, cookie))
      .status,
    204,
  );
  assert.match(reject(original, "backup", file), /already running/);
  assert.match(reject(original, "restore", file), /already running/);
  assert(!existsSync(file));
  assert.equal((await api.post("/api/v1/drain", {}, cookie)).status, 204);
  assert.equal((await api.waitForExit())[0], 0);
  writeFileSync(
    join(original, "MERGEYARD_GITHUB_TOKEN.secret"),
    "never-in-a-backup",
    { mode: 0o600 },
  );

  // Simulate a crash after a committed transaction, before WAL checkpoint.
  execFileSync("python3", [
    "-c",
    `
import os, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.executescript("""
PRAGMA wal_autocheckpoint=0;
BEGIN;
INSERT INTO policies(repo,enabled,seeded) VALUES('org/private',1,1);
INSERT INTO workflows VALUES('org/private',1,'{"entry":"a","merged":{"entry":"a","branch":"dev"},"steps":[{"id":"a","name":"Pause","type":"wait","delayMinutes":3}]}');
INSERT INTO runs(id,repo,number,request,state,result) VALUES
 (1,'org/private',2,'test-a','Done','prior result'),
 (2,'org/private',3,'test-b','Queued',NULL),
 (3,'org/private',4,'test-c','Publishing',NULL),
 (4,'org/private',5,'test-d','Sending',NULL);
INSERT INTO notices(run,team,member,marker) VALUES(4,'T1','U1','dm-mark');
INSERT INTO merge_watch VALUES('org/private','dev',1);
INSERT INTO automatic VALUES(1,'original',1,1);
INSERT INTO proposals(run,repo,number,sha,branch,target,stage) VALUES(3,'org/private',4,'a','reserved','work','Pull');
INSERT INTO computers(id,name,digest,pending,expires) VALUES('c1','Desk','x',0,0);
INSERT INTO project_computers VALUES('org/private','c1');
INSERT INTO leases VALUES(2,'c1');
INSERT INTO slack_links(repo,team,channel,enabled,oldest) VALUES('org/private','T1','C1',1,1);
INSERT INTO responders VALUES('T1','C1',0);
INSERT INTO slack_code VALUES('T1','C1');
INSERT INTO requests(id,repo,team,channel,thread,state) VALUES(1,'org/private','T1','C1','1.1','Done'),(2,'org/private','T1','C1','1.2','Done');
INSERT INTO requests(id,repo) VALUES(3,'org/private');
INSERT INTO request_sources VALUES(3,'org/private','night','schedule','night:1','{}');
INSERT INTO trigger_watch VALUES('org/private','night','{}',1,NULL);
INSERT INTO request_work VALUES(1,1,'Pending'),(2,1,'Started'),(3,1,'Pending');
INSERT INTO request_notes(request,run,kind,body,marker) VALUES(1,NULL,'problem','x','note-mark');
INSERT INTO first_trials VALUES(1,'org/private','old-proof',1,'test',1);
INSERT INTO reviewed_flows VALUES('org/private',1);
COMMIT;
""")
os._exit(0)
`,
    db(original),
  ]);
  assert(statSync(db(original) + "-wal").size > 0);
  const originalBytes = readFileSync(db(original));
  const info = success(original, "diagnose");
  assert.doesNotMatch(info, /private|never-in|prior result/);
  assert.equal(JSON.parse(info).runs, 4);
  reject(original, "backup", join(original, "mergeyard.db-journal"));
  assert(!existsSync(join(original, "mergeyard.db-journal")));
  success(original, "backup", file);
  assert.deepEqual(readFileSync(db(original)), originalBytes);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert(!readFileSync(file).includes("never-in-a-backup"));
  const bytes = readFileSync(file);
  const copied = mkdtempSync(join(dir, "copied-"));
  writeFileSync(db(copied), bytes, { mode: 0o600 });
  reject(copied, "serve");
  assert.deepEqual(readFileSync(db(copied)), bytes);
  const alias = mkdtempSync(join(dir, "alias-"));
  symlinkSync(file, join(alias, "server.lock"));
  reject(alias, "restore", file);
  assert(!existsSync(db(alias)));
  reject(original, "backup", file);
  reject(original, "restore", file);
  assert.deepEqual(bytes, readFileSync(file));
  assert.equal(
    sql(db(original), "SELECT state FROM runs WHERE id=2"),
    "Queued",
  );
  assert.equal(sql(db(original), "SELECT enabled FROM policies"), "1");

  const bad = join(dir, "corrupt");
  writeFileSync(bad, bytes.subarray(0, 200), { mode: 0o600 });
  reject(dest, "restore", bad);
  writeFileSync(bad, bytes);
  sql(bad, "PRAGMA application_id=0");
  reject(dest, "restore", bad);
  // A structurally valid but incomplete backup fails during sanitization.
  // Never publish the staged database or block a new attempt.
  writeFileSync(bad, bytes);
  sql(bad, "DROP TABLE merge_watch");
  reject(dest, "restore", bad);
  assert.deepEqual(readdirSync(dest), ["server.lock"]);
  symlinkSync(file, join(dir, "link"));
  reject(dest, "restore", join(dir, "link"));
  chmodSync(file, 0o644);
  reject(dest, "restore", file);
  chmodSync(file, 0o600);
  assert(!existsSync(db(dest)));
  const beforeRestore = Math.floor(Date.now() / 1000);
  assert.match(success(dest, "restore", file), /duplicate posts/);
  reject(dest, "restore", file);
  assert.deepEqual(bytes, readFileSync(file));
  assert.equal(statSync(db(dest)).mode & 0o777, 0o600);
  assert(!existsSync(join(dest, "MERGEYARD_GITHUB_TOKEN.secret")));
  const read = (q) => sql(db(dest), q);
  assert.equal(
    read("SELECT state FROM runs ORDER BY id"),
    "Done\nSuperseded\nSuperseded\nSending",
  );
  assert.equal(read("SELECT result FROM runs WHERE id=1"), "prior result");
  // The work of a Slack request waits for a person and tells no thread.
  assert.equal(
    read("SELECT group_concat(state) FROM request_work"),
    "Blocked,Started,Ended",
  );
  assert.equal(read("SELECT count(*) FROM responders"), "0");
  assert.equal(read("SELECT enabled FROM slack_links"), "0");
  assert.equal(
    sql(db(original), "SELECT count(*) FROM computers"),
    "1",
    "The original keeps its computer",
  );
  assert.equal(
    read(
      "SELECT count(*) FROM sqlite_master WHERE name IN('slack_code','request_notes')",
    ),
    "0",
  );
  assert.ok(Number(read("SELECT oldest FROM slack_links")) >= beforeRestore);
  assert.equal(read("SELECT count(*) FROM merge_watch"), "0");
  assert.equal(read("SELECT count(*) FROM trigger_watch"), "0");
  assert.equal(read("SELECT occurrence FROM request_sources"), "retired:3");
  assert.equal(
    read("SELECT count(*) FROM sqlite_master WHERE name='computers'"),
    "0",
  );
  assert.equal(read("SELECT digest FROM first_trials"), "archived-old-proof");
  assert.equal(
    read("SELECT count(*) FROM sqlite_master WHERE name='reviewed_flows'"),
    "0",
  );

  let calls = 0,
    historyStart = 0,
    closedRead = false,
    unexpected = 0;
  const threads = [];
  const mock = createServer((req, response) => {
    calls++;
    const url = new URL(req.url, "http://127.0.0.1");
    const slack = (data) => response.end(JSON.stringify({ ok: true, ...data }));
    switch (url.pathname) {
      case "/api/auth.test":
        return slack({ team_id: "T1", user_id: "UBOT", bot_id: "B1" });
      case "/api/apps.connections.open":
        return slack({
          url: "ws://127.0.0.1:" + mock.address().port + "/socket",
        });
      case "/api/conversations.info":
        return slack({ channel: { id: "C1", is_member: true } });
      case "/api/users.info":
        return slack({ user: { id: url.searchParams.get("user") } });
      // Open threads are read for messages since the restart, never answered.
      case "/api/conversations.replies":
        threads.push(Number(url.searchParams.get("oldest")));
        return slack({ messages: [] });
      case "/api/conversations.history": {
        historyStart = Number(url.searchParams.get("oldest"));
        const mention = {
          type: "message",
          text: "<@UBOT> Already handled",
          user: "U1",
          ts: beforeRestore - 1 + ".500000",
        };
        return slack({
          messages: historyStart < Number(mention.ts) ? [mention] : [],
        });
      }
    }
    if (url.pathname === "/repos/org/private/pulls" && req.method === "GET") {
      if (url.searchParams.get("state") === "open") return response.end("[]");
      closedRead = true;
      return response.end(
        JSON.stringify([
          {
            number: 42,
            state: "closed",
            merged: true,
            draft: false,
            title: "Before recovery",
            user: { login: "dev" },
            head: { sha: "b".repeat(40), repo: { full_name: "org/private" } },
            base: { ref: "dev", sha: "c".repeat(40) },
            merge_commit_sha: "d".repeat(40),
            merged_at: new Date((beforeRestore - 1) * 1000)
              .toISOString()
              .replace(".000Z", "Z"),
          },
        ]),
      );
    }
    unexpected++;
    response.writeHead(500).end();
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  const sockets = new WebSocketServer({ server: mock });
  t.after(() => {
    sockets.clients.forEach((s) => s.terminate());
    sockets.close();
    mock.close();
  });
  const restored = await server(t, {
    MERGEYARD_HOME: dest,
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_GITHUB_TOKEN: "fixture",
    MERGEYARD_GITHUB_WRITE_TOKEN: "fixture",
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snap = (session) =>
    fetch(restored.origin + "/api/v1/snapshot", {
      headers: { cookie: session },
    });
  assert.equal((await snap(cookie)).status, 401);
  const newCookie = (
    await restored.post("/api/v1/pair", { code: restored.code })
  ).headers
    .get("set-cookie")
    .split(";")[0];
  const s = await (await snap(newCookie)).json();
  assert.equal(s.projects[0].repo, "org/private");
  assert.equal(s.projects[0].workflow, 1);
  assert.equal(s.projects[0].enabled, 0);
  await delay(1100);
  assert.equal(calls, 0);
  assert.equal(read("SELECT state FROM runs WHERE id=4"), "Uncertain");
  // Reactivating after an outage must start a fresh watch window. Otherwise
  // events already handled on the original installation would be replayed.
  const resumeTime = Math.floor(Date.now() / 1000);
  const post = async (path, value) =>
    assert.equal(
      (await restored.post("/api/v1/" + path, value, newCookie)).status,
      204,
    );
  await post("slack/links", {
    repo: "org/private",
    team: "T1",
    channel: "C1",
    requesters: "U1",
    approvers: "U2",
    enabled: true,
    respond: true,
    prompt: "Ask",
  });
  assert(Number(read("SELECT oldest FROM slack_links")) >= resumeTime);
  await post("policy", { repo: "org/private", watch: true });
  assert(Number(read("SELECT since FROM merge_watch")) >= resumeTime);
  for (let i = 0; i < 120 && !Number(read("SELECT seeded FROM policies")); i++)
    await delay(80);
  assert(closedRead);
  assert.equal(read("SELECT seeded FROM policies"), "1");
  assert.equal(read("SELECT count(*) FROM merge_seen"), "0");
  assert.equal(read("SELECT count(*) FROM runs"), "4");
  Object.assign(restored.options.env, {
    MERGEYARD_SLACK_BOT_TOKEN: "fixture-bot",
    MERGEYARD_SLACK_APP_TOKEN: "fixture-app",
  });
  await restored.restart();
  for (let i = 0; i < 100 && !historyStart; i++) await delay(65);
  assert.ok(historyStart >= resumeTime);
  assert.ok(threads.every((oldest) => oldest >= resumeTime));
  // No old message becomes a request, and no earlier one starts its work.
  assert.equal(read("SELECT count(*) FROM requests"), "3");
  assert.equal(
    read("SELECT group_concat(state) FROM request_work"),
    "Blocked,Started,Ended",
  );
  assert.equal(read("SELECT count(*) FROM runs"), "4");
  assert.equal(unexpected, 0);
});
