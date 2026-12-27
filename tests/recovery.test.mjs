// A database of a version that ran jobs in virtual machines, on accounts of
// this Mac or with an API key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { server } from "./fixture.mjs";

test("P19 — an update keeps the history and lets waiting work go on without a virtual machine", async (t) => {
  let api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const sql = (query) =>
    execFileSync(
      "sqlite3",
      [
        "-cmd",
        ".timeout 3000",
        join(api.options.env.MERGEYARD_HOME, "mergeyard.db"),
        query,
      ],
      { encoding: "utf8" },
    ).trim();
  const agent = (provider) =>
    `{"provider":"${provider}","model":"opus","expertise":"x","draftPaths":[]}`;
  const run = (id, state, step) => `
    INSERT INTO runs(id,repo,number,request,state,sha) VALUES(${id},'org/a',${id},'r${id}','${state}','${"a".repeat(40)}');
    INSERT INTO bindings(run,workflow,step) VALUES(${id},1,'${step}');`;
  sql(`BEGIN;
    DROP TABLE computers; DROP TABLE project_computers; DROP TABLE leases;
    CREATE TABLE runners(repo TEXT PRIMARY KEY,vm TEXT NOT NULL UNIQUE,state TEXT NOT NULL);
    CREATE TABLE reservations(run INTEGER PRIMARY KEY,memory INTEGER NOT NULL,cpu INTEGER NOT NULL,exclusive INTEGER NOT NULL);
    CREATE TABLE docker_jobs(run INTEGER PRIMARY KEY);
    CREATE TABLE limits(repo TEXT PRIMARY KEY,maximum INTEGER);
    CREATE TABLE personal_runs(run INTEGER PRIMARY KEY REFERENCES runs, device TEXT NOT NULL REFERENCES devices, choice TEXT NOT NULL);
    CREATE TABLE local_watches(repo TEXT PRIMARY KEY);
    CREATE TABLE slack_agents(team TEXT,channel TEXT,device TEXT,choice TEXT);
    CREATE TABLE environments(repo TEXT PRIMARY KEY REFERENCES projects,version INTEGER NOT NULL,
      setup TEXT NOT NULL,test TEXT NOT NULL,docker INTEGER NOT NULL,run INTEGER NOT NULL,updated INTEGER NOT NULL,
      vm TEXT NOT NULL,applied INTEGER NOT NULL);
    ALTER TABLE projects ADD COLUMN publish INTEGER NOT NULL DEFAULT 0;
    INSERT INTO projects(repo,publish) VALUES('org/a',1),('org/b',1);
    INSERT INTO runners VALUES('org/a','vm-a','Busy'),('org/b','vm-b','Failed');
    INSERT INTO limits VALUES('org/a',2);
    INSERT INTO local_watches VALUES('org/b');
    INSERT INTO policies(repo,enabled,seeded) VALUES('org/a',1,1),('org/b',1,1);
    INSERT INTO agents VALUES('s','Reviewer',1,'${agent("server")}'),('c','Codex',1,'${agent("codex")}');
    INSERT INTO workflows VALUES('org/a',1,'{"entry":"review","steps":[
      {"id":"review","name":"Review","agent":"read","actor":"s","identity":{"name":"Reviewer","version":1,"config":${agent("server")}},"yes":"test"},
      {"id":"test","name":"Test","agent":"command","instructions":"@check"}]}');
    ${run(1, "Done", "review")}
    ${run(2, "Queued", "review")}
    ${run(3, "Waiting", "test")}
    INSERT INTO commands VALUES(3,0);
    INSERT INTO docker_jobs VALUES(3);
    INSERT INTO reservations VALUES(3,2048,1,0);
    INSERT INTO runs(id,repo,number,request,state) VALUES(4,'org/b',0,'setup','Preparing');
    INSERT INTO commands VALUES(4,1);
    CREATE TABLE preparations(run INTEGER PRIMARY KEY REFERENCES runs,note TEXT NOT NULL);
    INSERT INTO runs(id,repo,number,request,state,title) VALUES(5,'org/a',0,'prep','Queued','Prepare environment');
    INSERT INTO commands VALUES(5,0);
    INSERT INTO preparations VALUES(5,'');
    INSERT INTO environments VALUES('org/a',3,'apt install','npm test || exit 10',1,1,5,'vm-a',3);
    INSERT INTO problems(repo,code,detail) VALUES('org/b','runner-quarantine','x'),('org/a','network','Stays');
    COMMIT;`);
  api = await api.restart();
  const state = (id) => sql("SELECT state FROM runs WHERE id=" + id);
  assert.deepEqual([1, 4, 5].map(state), ["Done", "Superseded", "Superseded"]);
  // Nothing runs before a computer is connected. The jobs say so.
  for (let i = 0; i < 60 && !sql("SELECT result FROM runs WHERE id=3"); i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([2, 3].map(state), ["Queued", "Queued"]);
  for (const id of [2, 3])
    assert.match(sql("SELECT result FROM runs WHERE id=" + id), /computer/);
  assert.equal(
    sql("SELECT json_extract(body,'$.steps[1].instructions') FROM workflows"),
    "npm test || exit 10",
  );
  assert.equal(
    sql("SELECT repo,enabled FROM policies ORDER BY repo"),
    "org/a|1\norg/b|0",
  );
  assert.equal(
    sql(
      "SELECT count(*) FROM sqlite_master WHERE name IN ('runners','reservations','docker_jobs','limits','personal_runs','local_watches','slack_agents','environments','preparations')",
    ),
    "0",
  );
  const snapshot = await (
    await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
  ).json();
  assert.deepEqual(snapshot.problems.map((p) => p.code).sort(), [
    "computer",
    "network",
  ]);
  // A second start changes nothing more.
  api = await api.restart();
  assert.deepEqual([1, 2, 3, 4].map(state), [
    "Done",
    "Queued",
    "Queued",
    "Superseded",
  ]);
});

test("An update turns automation off where publication was off, and keeps it where it was on", async (t) => {
  let api = await server(t);
  const sql = (query) =>
    execFileSync(
      "sqlite3",
      [
        "-cmd",
        ".timeout 3000",
        join(api.options.env.MERGEYARD_HOME, "mergeyard.db"),
        query,
      ],
      { encoding: "utf8" },
    ).trim();
  // Earlier versions had a switch for publication next to automation.
  sql(`BEGIN;
    ALTER TABLE projects ADD COLUMN publish INTEGER NOT NULL DEFAULT 0;
    INSERT INTO projects(repo,publish) VALUES('org/on',1),('org/dry',0),('org/manual',0);
    INSERT INTO policies(repo,enabled,seeded) VALUES('org/on',1,1),('org/dry',1,1),('org/manual',0,0);
    INSERT INTO runs(id,repo,number,request,state) VALUES
      (1,'org/on',1,'a','Queued'),(2,'org/dry',1,'b','Queued'),
      (3,'org/dry',2,'c','Done'),(4,'org/dry',3,'d','Queued');
    INSERT INTO automatic VALUES(1,'base',1,1),(2,'base',1,0),(3,'base',1,0);
    COMMIT;`);
  api = await api.restart();
  assert.equal(
    sql("SELECT repo,enabled,error IS NOT NULL FROM policies ORDER BY repo"),
    "org/dry|0|1\norg/manual|0|0\norg/on|1|0",
  );
  assert.match(
    sql("SELECT error FROM policies WHERE repo='org/dry'"),
    /write to GitHub.*Turn it on again/,
  );
  // Work that would now write stops. Finished work and trials stay.
  assert.equal(
    sql("SELECT group_concat(id) FROM runs WHERE state='Superseded'"),
    "2",
  );
  assert.match(
    sql("SELECT result FROM runs WHERE id=2"),
    /start this work again/,
  );
  assert.equal(
    sql(
      "SELECT count(*) FROM pragma_table_info('projects') WHERE name='publish'",
    ),
    "0",
  );
  // A second start changes nothing more.
  sql("UPDATE policies SET enabled=1,error=NULL WHERE repo='org/dry'");
  api = await api.restart();
  assert.equal(sql("SELECT enabled FROM policies WHERE repo='org/dry'"), "1");
});
