import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

test("P02/P09 — restart after draft PR request, uncertain lookup and no blind resend", async (t) => {
  let visible = false,
    writes = 0,
    lookups = 0,
    hold = true;
  const remote = {
    number: 25,
    head: {
      sha: "tip",
      ref: "mergeyard/1-test",
      repo: { full_name: "org/repo" },
    },
    base: { ref: "feature" },
    body: "<!-- mergeyard/1-test -->",
  };
  const mock = createServer((req, res) => {
    if (req.method !== "GET") writes++;
    if (req.url.includes("state=all")) {
      lookups++;
      if (hold) return;
      return res.end(JSON.stringify(visible ? [remote] : []));
    }
    res.end("[]");
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_GITHUB_WRITE_TOKEN: "fixture",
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
  const wait = async (f) => {
    for (let i = 0; i < 120; i++) {
      if (f()) return;
      await delay(60);
    }
    assert.fail(
      sql("select stage,state,result from proposals join runs on id=run"),
    );
  };
  sql(`BEGIN;
 INSERT INTO projects VALUES('org/repo',1);
 INSERT INTO policies(repo,enabled,seeded) VALUES('org/repo',1,1);
 INSERT INTO runs(id,repo,number,request,sha,state) VALUES(1,'org/repo',1,'publish','head','Publishing');
 INSERT INTO drafts VALUES(1,'[]');
 INSERT INTO automatic VALUES(1,'base',1,0);
 INSERT INTO proposals(run,repo,number,sha,branch,target,stage,tip) VALUES(1,'org/repo',1,'head','mergeyard/1-test','feature','Pull','tip');
 COMMIT;`);
  await wait(() => lookups === 1);
  hold = false;
  await api.restart();
  await wait(() => sql("select state from runs where id=1") === "Blocked");
  assert.equal(sql("select count(*) from problems where run=1"), "1");
  const decide = async (decision) =>
    (await api.post("/api/v1/runs/1/decision", { decision }, cookie)).status;
  assert.equal(await decide("resume"), 409);
  assert.equal(await decide("retry"), 409);
  visible = true;
  assert.equal(await decide("lookup"), 204);
  await wait(() => sql("select stage from proposals") === "Published");
  assert.equal(sql("select remote from proposals"), "25");
  assert.equal(sql("select count(*) from problems where run=1"), "0");
  assert.equal(writes, 0);
});

import { createHash } from "node:crypto";
for (const stage of ["Pending", "Ref", "Pull"])
  test(
    "P09 — restart at " + stage + " and resume the same approved draft",
    async (t) => {
      const hash = (s) => createHash("sha256").update(s).digest("hex");
      const sha = "a".repeat(40),
        root = "b".repeat(40),
        blob = "c".repeat(40),
        tip = "d".repeat(40);
      const draft = JSON.stringify([
        { path: "Index.cs", before: "old", after: "new", source: hash("old") },
      ]);
      const branch = "mergeyard/1-test";
      let suspended = false,
        ref = stage === "Pull",
        prs = [],
        refPosts = 0,
        pullPosts = 0,
        networkError = true;
      const mock = createServer(async (req, res) => {
        const send = (data) => res.end(JSON.stringify(data));
        const path = req.url.replace("/repos/org/repo", "");
        if (path === "/pulls?state=open&per_page=100&page=1") return send([]);
        if (
          req.method === "GET" &&
          !path.includes("state=open") &&
          !suspended
        ) {
          suspended = true;
          return;
        }
        if (path.includes("state=all")) return send(prs);
        if (path === "/pulls/1") {
          if (networkError) {
            res.writeHead(503);
            return res.end();
          }
          return send({
            draft: false,
            state: "open",
            head: { ref: "feature", sha, repo: { full_name: "org/repo" } },
            base: { sha: "base" },
          });
        }
        if (path === "/git/commits/" + sha)
          return send({ tree: { sha: root } });
        if (path === "/git/trees/" + root)
          return send({
            tree: [
              { type: "blob", mode: "100644", path: "Index.cs", sha: blob },
            ],
          });
        if (path === "/git/blobs/" + blob)
          return send({ content: Buffer.from("old").toString("base64") });
        if (path === "/git/trees") return send({ sha: root });
        if (path === "/git/commits") return send({ sha: tip });
        if (path === "/git/ref/heads/" + branch) {
          if (!ref) {
            res.writeHead(404);
            return res.end();
          }
          return send({ object: { type: "commit", sha: tip } });
        }
        if (path === "/git/refs") {
          refPosts++;
          ref = true;
          return send({});
        }
        if (path === "/pulls" && req.method === "POST") {
          pullPosts++;
          const pr = {
            number: 77,
            body: "<!-- " + branch + " -->",
            head: { ref: branch, sha: tip, repo: { full_name: "org/repo" } },
            base: { ref: "feature" },
          };
          prs.push(pr);
          return send(pr);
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
      });
      const cookie = (
        await api.post("/api/v1/pair", { code: api.code })
      ).headers
        .get("set-cookie")
        .split(";")[0];
      const sql = (q) =>
        execFileSync(
          "sqlite3",
          [
            api.options.env.MERGEYARD_HOME + "/mergeyard.db",
            ".timeout 2000",
            q,
          ],
          { encoding: "utf8" },
        ).trim();
      const wait = async (f) => {
        for (let i = 0; i < 100; i++) {
          if (f()) return;
          await delay(60);
        }
        assert.fail(
          sql("select stage,state,result from proposals join runs on id=run"),
        );
      };
      sql(`BEGIN;
  INSERT INTO projects VALUES('org/repo',1);
  UPDATE draft_policy SET paths=NULL,version=1 WHERE repo='org/repo';
  INSERT INTO policies(repo,enabled,seeded) VALUES('org/repo',1,1);
  INSERT INTO runs(id,repo,number,request,sha,state) VALUES(1,'org/repo',1,'publish','${sha}','Publishing');
  INSERT INTO approvals(run,device,sha,answer) SELECT 1,device,'${sha}',1 FROM devices WHERE role='admin' LIMIT 1;
  INSERT INTO automatic VALUES(1,'base',1,0);
  INSERT INTO drafts VALUES(1,'${draft}');
  INSERT INTO proposals(run,repo,number,sha,branch,target,stage,tip,digest) VALUES(1,'org/repo',1,'${sha}','${branch}','feature','${stage}',${stage === "Pending" ? "NULL" : "'" + tip + "'"},'${hash(draft)}');
  COMMIT;`);
      await wait(() => suspended);
      await api.restart();
      await wait(() => sql("select stage from proposals") === "Check");
      networkError = false;
      if (stage === "Ref" || stage === "Pull") {
        const change = async (version, all) =>
          assert.equal(
            (
              await api.post(
                "/api/v1/projects/drafts",
                { repo: "org/repo", version, all, paths: [] },
                cookie,
              )
            ).status,
            204,
          );
        await change(1, false);
        await api.restart();
        assert.equal(
          (
            await api.post(
              "/api/v1/runs/1/decision",
              { decision: "retry-proposal" },
              cookie,
            )
          ).status,
          204,
        );
        await wait(() => sql("select stage from proposals") === "Check");
        assert.match(
          sql("select result from runs where id=1"),
          /no longer allows drafts/,
        );
        assert.equal(refPosts + pullPosts, 0);
        await change(2, true);
      }
      if (stage === "Pending") {
        sql("UPDATE drafts SET body='[]'");
        assert.equal(
          (
            await api.post(
              "/api/v1/runs/1/decision",
              { decision: "retry-proposal" },
              cookie,
            )
          ).status,
          204,
        );
        await wait(() => sql("select stage from proposals") === "Check");
        assert.match(
          sql("select result from runs where id=1"),
          /approved draft has changed/,
        );
        assert.equal(refPosts + pullPosts, 0);
        sql("UPDATE drafts SET body='" + draft + "'");
      }
      assert.equal(
        (
          await api.post(
            "/api/v1/runs/1/decision",
            { decision: "retry-proposal" },
            cookie,
          )
        ).status,
        204,
      );
      await wait(() => sql("select stage from proposals") === "Published");
      assert.equal(refPosts, stage === "Pull" ? 0 : 1);
      assert.equal(pullPosts, 1);
      assert.equal(sql("select remote from proposals"), "77");
    },
  );

test("P18 · publishing to the same target serializes writers and checks the waiting head again", async (t) => {
  const sha = "a".repeat(40),
    tip = "d".repeat(40);
  const repo = "org/repo";
  const hash = (s) => createHash("sha256").update(s).digest("hex");
  const draft = JSON.stringify([
    { path: "Index.cs", before: "old", after: "new", source: hash("old") },
  ]);
  let release,
    moved = false;
  const events = [];
  const mock = createServer(async (req, res) => {
    const path = req.url.replace("/repos/" + repo, "");
    const send = (data) => res.end(JSON.stringify(data));
    if (path.startsWith("/pulls?")) return send([]);
    events.push(req.method + " " + path);
    if (path.startsWith("/git/ref/heads/"))
      return send({ object: { type: "commit", sha: tip } });
    if (path === "/pulls/1" || path === "/pulls/2")
      return send({
        draft: false,
        state: "open",
        head: {
          ref: "feature",
          sha: moved ? "e".repeat(40) : sha,
          repo: { full_name: repo },
        },
        base: { sha: "base" },
      });
    if (req.method === "POST" && path === "/pulls") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(body.base, "feature");
      assert.equal(body.head, "mergeyard/1-test");
      assert.equal(body.draft, true);
      release = () => {
        moved = true;
        send({
          number: 55,
          body: body.body,
          head: { ref: body.head, sha: tip, repo: { full_name: repo } },
          base: { ref: body.base },
        });
      };
      return;
    }
    res.writeHead(400).end();
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_GITHUB_WRITE_TOKEN: "fixture",
  });
  assert.equal(
    (await api.post("/api/v1/pair", { code: api.code })).status,
    200,
  );
  const sql = (q) =>
    execFileSync(
      "sqlite3",
      [api.options.env.MERGEYARD_HOME + "/mergeyard.db", ".timeout 2000", q],
      { encoding: "utf8" },
    ).trim();
  const states = () =>
    sql(
      "SELECT p.stage||'/'||r.state FROM proposals p JOIN runs r ON r.id=p.run ORDER BY p.run",
    );
  // The first has a verified ref to post. A second approved writer with the
  // same source branch has not started building its commit yet.
  sql(
    "BEGIN; INSERT INTO projects VALUES('org/repo',1); UPDATE draft_policy SET paths=NULL,version=1 WHERE repo='org/repo'; INSERT INTO policies(repo,enabled,seeded) VALUES('org/repo',1,1);" +
      [1, 2]
        .map(
          (n) => `
       INSERT INTO runs(id,repo,number,request,sha,state) VALUES(${n},'org/repo',${n},'publish-${n}','${sha}','Publishing');
       INSERT INTO approvals(run,device,sha,answer) SELECT ${n},device,'${sha}',1 FROM devices WHERE role='admin' LIMIT 1;
       INSERT INTO automatic VALUES(${n},'base',1,0);
       INSERT INTO drafts VALUES(${n},'${draft}');
       INSERT INTO proposals(run,repo,number,sha,branch,target,stage,tip,digest) VALUES(${n},'org/repo',${n},'${sha}','mergeyard/${n}-test','feature','${n === 1 ? "Ref" : "Pending"}',${n === 1 ? "'" + tip + "'" : "NULL"},'${hash(draft)}');
    `,
        )
        .join("") +
      " COMMIT;",
  );
  const wait = async (ready) => {
    for (let i = 0; i < 120; i++) {
      if (ready()) return;
      await delay(65);
    }
    assert.fail(JSON.stringify({ events, states: states() }));
  };
  await wait(() => release);
  assert.equal(states(), "Pull/Publishing\nPending/Publishing");
  assert.equal(sql("select count(*) from reservations"), "0");
  assert(!events.some((e) => e.endsWith("/pulls/2")));
  release();
  await wait(() => states() === "Published/Done\nCheck/Blocked");
  assert.match(
    sql("select result from runs where id=2"),
    /original pull request changed/,
  );
  assert.deepEqual(events, [
    "GET /git/ref/heads/mergeyard/1-test",
    "GET /pulls/1",
    "POST /pulls",
    "GET /pulls/2",
  ]);
  assert.equal(sql("select remote from proposals where run=1"), "55");
  assert.equal(sql("select count(*) from reservations"), "0");
});
