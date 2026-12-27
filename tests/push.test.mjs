import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

const repo = "org/repo";
const sha = "a".repeat(40),
  root = "b".repeat(40),
  blob = "c".repeat(40),
  tip = "d".repeat(40),
  other = "e".repeat(40),
  started = "f".repeat(40);
const hash = (s) => createHash("sha256").update(s).digest("hex");
const draft = JSON.stringify([
  { path: "Index.cs", before: "old", after: "new", source: hash("old") },
]);
const steps = (push) => [
  { id: "r", name: "Review", agent: "command", instructions: "x", no: "w" },
  { id: "w", name: "Fix", agent: "write", instructions: "Fix it", yes: "t" },
  { id: "t", name: "Test", agent: "command", instructions: "test", yes: "p" },
  { id: "p", name: "Deliver", agent: "proposal", pushToBranch: push },
];

async function start(t, { mode, push = true, refuse, base = "main" } = {}) {
  const github = { head: sha, writes: [], prs: [], reviews: [] };
  const mock = createServer(async (req, res) => {
    const path = decodeURIComponent(req.url.replace("/repos/" + repo, ""));
    const send = (data, status = 200) => {
      res.writeHead(status);
      res.end(JSON.stringify(data));
    };
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    if (path === "/v1/messages") {
      github.reviews.push(body);
      const text = JSON.stringify({ answer: true, report: "Fixed." });
      return send({
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      });
    }
    if (req.method !== "GET")
      github.writes.push([req.method + " " + path, body]);
    const pr = {
      number: 7,
      title: "Prices",
      state: "open",
      draft: false,
      changed_files: 1,
      user: { login: "dev" },
      head: { ref: "feature/x", sha: github.head, repo: { full_name: repo } },
      base: { ref: base, sha: "base", repo: { default_branch: "main" } },
    };
    if (path.startsWith("/pulls?state=open")) return send([pr]);
    if (path.startsWith("/pulls?state=all")) return send(github.prs);
    if (path === "/pulls/7") return send(pr);
    if (path.startsWith("/pulls/7/files"))
      return send([{ filename: "Index.cs", patch: "@@ -0,0 +1 @@\n+old" }]);
    if (path === "/git/commits/" + sha || path === "/git/commits/" + started)
      return send({ tree: { sha: root } });
    if (path === "/git/trees/" + root)
      return send({
        tree: [{ type: "blob", mode: "100644", path: "Index.cs", sha: blob }],
      });
    if (path === "/git/blobs/" + blob)
      return send({ content: Buffer.from("old").toString("base64") });
    if (path === "/git/trees") return send({ sha: root });
    if (path === "/git/commits") return send({ sha: tip });
    if (path === "/git/ref/heads/feature/x")
      return send({ object: { type: "commit", sha: github.head } });
    if (path.startsWith("/git/ref/heads/mergeyard/"))
      return send({ object: { type: "commit", sha: tip } });
    if (path === "/git/refs/heads/feature/x" && req.method === "PATCH") {
      if (refuse === "protected") return send({}, 422);
      if (refuse === "race") {
        github.head = other;
        return send({}, 422);
      }
      github.head = body.sha;
      return send({ object: { sha: body.sha } });
    }
    if (path.startsWith("/compare/"))
      return send({ status: github.compare ?? "diverged" });
    if (path === "/git/refs") return send({});
    if (path === "/pulls" && req.method === "POST") {
      github.prs.push({
        number: 77,
        body: body.body,
        head: { ref: body.head, sha: tip, repo: { full_name: repo } },
        base: { ref: body.base },
      });
      return send(github.prs.at(-1));
    }
    return send([]);
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_GITHUB_WRITE_TOKEN: "fixture",
    MERGEYARD_GITHUB_TOKEN: "fixture",
    MERGEYARD_NEW_RELIC_KEY: "fixture",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const sql = (q) =>
    execFileSync(
      "sqlite3",
      [api.options.env.MERGEYARD_HOME + "/mergeyard.db", ".timeout 2000", q],
      { encoding: "utf8" },
    ).trim();
  const state = (id = 4) => sql("select state from runs where id=" + id);
  const result = (id = 4) => sql("select result from runs where id=" + id);
  const wait = async (ready, what) => {
    for (let i = 0; i < 150; i++) {
      if (ready()) return;
      await delay(60);
    }
    assert.fail(what + ": " + sql("select id,state,result from runs"));
  };
  const flow = { entry: "r", steps: steps(push) };
  sql(`BEGIN;
    INSERT INTO projects VALUES('${repo}',1);
    UPDATE draft_policy SET paths=NULL WHERE repo='${repo}';
    INSERT INTO workflows VALUES('${repo}',1,'${JSON.stringify(flow)}');
    INSERT INTO seen VALUES('${repo}',7,'${sha}');
    ${mode === undefined ? "" : `INSERT INTO push_policy VALUES('${repo}',${mode});`}
    COMMIT;`);
  // The step before has passed its tests and holds the change.
  const ready = (extra = "") =>
    sql(`BEGIN;
      INSERT INTO policies(repo,enabled,seeded) VALUES('${repo}',1,1);
      INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES
        (4,'${repo}',7,'deliver','${sha}','Awaiting approval','Tests passed. Waiting');
      INSERT INTO automatic VALUES(4,'base',1,0);
      INSERT INTO drafts VALUES(4,'${draft}');
      INSERT INTO bindings(run,workflow,parent,step) VALUES(4,1,NULL,'p');
      ${extra}
      COMMIT;`);
  return { api, cookie, sql, state, result, wait, ready, github };
}

test("Push · a tested fix lands on the pull request branch and is reviewed again", async (t) => {
  const { sql, state, result, wait, ready, github } = await start(t, {
    mode: 2,
  });
  ready();
  await wait(() => state() === "Done", "push");
  assert.match(result(), /^Pushed commit ddddddd to feature\/x$/);
  const commit = github.writes.find(([p]) => p === "POST /git/commits")[1];
  assert.deepEqual(commit.parents, [sha]);
  assert.deepEqual(github.writes.at(-1), [
    "PATCH /git/refs/heads/feature/x",
    { sha: tip, force: false },
  ]);
  assert(!github.writes.some(([p]) => p === "POST /pulls"));
  assert.equal(sql("select remote is null from proposals"), "1");
  await wait(
    () => sql(`select count(*) from runs where sha='${tip}' and id<>4`) === "1",
    "second review",
  );
  assert.equal(
    sql(
      `select step from bindings join runs on id=run where sha='${tip}' and id<>4`,
    ),
    "r",
  );
});

test("Push · a newer commit wins and nothing is overwritten", async (t) => {
  const { sql, state, wait, ready, github } = await start(t, {
    mode: 2,
    refuse: "race",
  });
  ready();
  await wait(() => state() === "Superseded", "race");
  assert.equal(github.head, other);
  assert.equal(
    sql("select count(*) from problems where code like 'proposal-%'"),
    "0",
  );
  assert.equal(github.writes.filter(([p]) => p.startsWith("PATCH")).length, 1);
});

test("Push · a refused push reports the reason and only a person retries", async (t) => {
  const { api, cookie, state, result, wait, ready, github, sql } = await start(
    t,
    { mode: 2, refuse: "protected" },
  );
  ready();
  await wait(() => state() === "Blocked", "refused");
  assert.match(result(), /did not accept the push.*branch protection/);
  await delay(1500);
  const pushes = () =>
    github.writes.filter(([p]) => p.startsWith("PATCH")).length;
  assert.equal(pushes(), 1);
  // Someone fast-forwarded the branch over the same commit in the meantime.
  github.head = other;
  github.compare = "ahead";
  const res = await api.post(
    "/api/v1/runs/4/decision",
    { decision: "lookup" },
    cookie,
  );
  assert.equal(res.status, 204);
  await wait(() => sql("select stage from proposals") === "Published", "found");
  assert.equal(pushes(), 1);
});

test("Push · approval mode waits for a person, and revoking permission stops an approved push", async (t) => {
  const { api, cookie, state, wait, ready, github, sql } = await start(t, {
    mode: 1,
  });
  ready();
  await delay(1500);
  assert.equal(state(), "Awaiting approval");
  assert.equal(github.writes.length, 0);
  const answer = () =>
    api.post(
      "/api/v1/runs/4/answer",
      { sha, yes: true, proposal: true },
      cookie,
    );
  sql("update push_policy set mode=0");
  assert.equal((await answer()).status, 409);
  assert.equal(github.writes.length, 0);
  sql("update push_policy set mode=1");
  assert.equal((await answer()).status, 204);
  await wait(() => state() === "Done", "approved");
  assert.equal(github.head, tip);
});

test("Push · the default branch is never a target", async (t) => {
  const { state, result, wait, ready, github } = await start(t, {
    mode: 2,
    base: "feature/x",
  });
  ready();
  await wait(() => state() === "Skipped", "own base");
  assert.match(result(), /Cannot target this branch/);
  assert.equal(github.writes.length, 0);
});

test("Start branch · the draft PR is built on and targets the starting branch", async (t) => {
  const { sql, state, wait, ready, github } = await start(t, { push: false });
  sql(`INSERT INTO code_policy(repo,auto_publish) VALUES('${repo}',1)`);
  ready(`INSERT INTO starts VALUES(4,'release/2','${started}');`);
  await wait(() => state() === "Done", "draft");
  const body = (path) => github.writes.find(([p]) => p === path)[1];
  assert.deepEqual(body("POST /git/commits").parents, [started]);
  assert.equal(body("POST /pulls").base, "release/2");
  assert(!github.writes.some(([p]) => p.startsWith("PATCH")));
});

test("Push · project setting, fix limit and workflow rules", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body) =>
    (await api.post("/api/v1/" + path, body, cookie)).status;
  const snapshot = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  assert.equal(await post("projects", { repo }), 204);
  const setting = (version, extra) =>
    post("projects/drafts", { repo, version, all: true, paths: [], ...extra });
  assert.equal((await snapshot()).projects[0].branchPush, 0);
  const version = (await snapshot()).projects[0].draftVersion;
  assert.equal(await setting(version, { branchPush: "auto" }), 204);
  assert.equal(await setting(version + 1, {}), 204);
  assert.equal((await snapshot()).projects[0].branchPush, 2);
  assert.notEqual(await setting(version + 2, { branchPush: "force" }), 204);

  const agent = {
    provider: "server",
    model: "stub",
    expertise: "Developer",
    draftPaths: [],
    fullRepository: true,
  };
  const actor = "dev";
  execFileSync("sqlite3", [
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    ".timeout 2000",
    `INSERT INTO agents VALUES('${actor}','Dev',1,'${JSON.stringify(agent)}')`,
  ]);
  let at = 0;
  const save = async (change, status) => {
    const list = steps(true).map((s) => (s.id === "w" ? { ...s, actor } : s));
    change(Object.fromEntries(list.map((s) => [s.id, s])), list);
    const res = await api.post(
      "/api/v1/workflows",
      { repo, version: at, flow: { entry: "r", steps: list } },
      cookie,
    );
    const text = await res.text();
    assert.equal(res.status, status, text);
    if (res.ok) at++;
    return text;
  };
  await save(() => {}, 204);
  await save((s) => (s.w.startFrom = "@target"), 400);
  for (const bad of ["../x", "-x", "refs/heads/x", "a b", "x/", "a..b"])
    await save((s) => {
      s.w.startFrom = bad;
      s.p.pushToBranch = false;
    }, 400);
  await save((s) => (s.t.pushToBranch = true), 400);
  for (const good of ["@target", "release/2"])
    await save((s) => {
      s.w.startFrom = good;
      s.p.pushToBranch = false;
    }, 204);
  // Two coding steps on one path cannot work on different commits.
  const second = (startFrom) => (s, list) => {
    s.p.pushToBranch = false;
    s.w.startFrom = "main";
    s.w.yes = "w2";
    list.push({ ...s.w, id: "w2", name: "Polish", yes: "t", startFrom });
  };
  await save(second("release/2"), 400);
  await save(second("main"), 204);
});

test("Push · a review before the push sees the fix that is not on GitHub yet", async (t) => {
  const { state, wait, github, sql, api } = await start(t, { mode: 1 });
  const again = [
    { id: "r", name: "Review", agent: "read", instructions: "Look", no: "w" },
    { id: "w", name: "Fix", agent: "write", instructions: "Fix it", yes: "c" },
    { id: "c", name: "Check", agent: "read", instructions: "Fixed?", yes: "t" },
    ...steps(true).slice(2),
  ];
  sql(`BEGIN;
    UPDATE workflows SET body='${JSON.stringify({ entry: "r", steps: again })}';
    INSERT INTO policies(repo,enabled,seeded) VALUES('${repo}',1,1);
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES
      (3,'${repo}',7,'fix','${sha}','Done','Changed Index.cs'),
      (4,'${repo}',7,'check','${sha}','Queued',NULL);
    INSERT INTO automatic VALUES(3,'base',1,0),(4,'base',1,0);
    INSERT INTO drafts VALUES(3,'${draft}'),(4,'${draft}');
    INSERT INTO bindings(run,workflow,parent,step) VALUES(3,1,NULL,'w'),(4,1,3,'c');
    INSERT INTO commands VALUES(4,0);
    COMMIT;`);
  await wait(() => github.reviews.length > 0, "review");
  const seen = JSON.parse(github.reviews[0].messages[0].content);
  assert.equal(seen.pullRequest.diff[0].path, "Index.cs");
  // The reviewer gets the files with that fix, and knows which ones it is.
  assert.deepEqual(seen.changedByEarlierSteps, ["Index.cs"]);
  const { body, collect } = api.computer.ops.findLast((op) => op.op === "open");
  assert.equal(collect, false);
  assert.deepEqual(
    JSON.parse(body).map((c) => [c.path, c.before, c.after]),
    [["Index.cs", "old", "new"]],
  );
  await wait(() => ["Trial ready", "Done"].includes(state()), "answer");
});
