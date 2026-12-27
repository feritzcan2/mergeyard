import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

async function fixture(t, handle, timeoutMs, env) {
  const active = new Set(),
    calls = [];
  const mock = createServer(async (req, res) => {
    const reply = (value, status = 200) =>
      res.writeHead(status).end(JSON.stringify(value));
    if (req.url === "/user") return reply({ id: 42 });
    const url = new URL(req.url, "http://localhost");
    const [, repo, path] = /^\/repos\/(org\/[^/]+)\/(.+)$/.exec(url.pathname);
    assert(!active.has(repo), "overlapping GitHub calls for " + repo);
    active.add(repo);
    assert(active.size <= 4, "global project limit");
    res.once("close", () => active.delete(repo));
    calls.push(repo);
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) raw += part;
    handle({
      repo,
      path,
      query: url.searchParams,
      body: raw && JSON.parse(raw),
      reply,
    });
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_GITHUB_TOKEN: "reader",
    MERGEYARD_GITHUB_WRITE_TOKEN: "publisher",
    MERGEYARD_FIXTURE_GITHUB_TIMEOUT_MS: timeoutMs,
    ...env,
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body = {}) =>
    assert.equal((await api.post("/api/v1/" + path, body, cookie)).status, 204);
  const snapshot = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const sql = (q) =>
    execFileSync(
      "sqlite3",
      [api.options.env.MERGEYARD_HOME + "/mergeyard.db", ".timeout 2000", q],
      { encoding: "utf8" },
    ).trim();
  const wait = async (matches) => {
    for (let i = 0; i < 160; i++) {
      if (matches()) return;
      await delay(50);
    }
    assert.fail(
      JSON.stringify({
        calls,
        active: [...active],
        states: sql("SELECT repo,seeded,error FROM policies"),
      }),
    );
  };
  return { ...api, sql, post, wait, snapshot, calls, cookie, send: api.post };
}

// Insert a complete queue in a single transaction, before the next scan.
const project = (repo, watch = false) => `
  INSERT INTO projects VALUES('${repo}',1);
  INSERT INTO policies(repo,enabled) VALUES('${repo}',1);
  ${watch ? `INSERT INTO workflows VALUES('${repo}',1,'{"entry":"gate","steps":[{"id":"gate","name":"Gate","agent":"approval","instructions":"Continue?"}]}');` : ""}`;
const pr = (repo, number) => ({
  number,
  title: "Review",
  state: "open",
  draft: false,
  head: { sha: "head" + number, repo: { full_name: repo } },
  base: { sha: "base" },
});

test("An administrator can scan a project now instead of waiting for the next regular scan", async (t) => {
  let pulls = [pr("org/a", 1)];
  let hold;
  const api = await fixture(
    t,
    ({ query, reply }) => {
      if (query.get("state") !== "open") return reply({});
      const answer = pulls;
      if (hold) return hold(() => reply(answer));
      if (!answer) return reply({}, 503);
      reply(answer);
    },
    undefined,
    { MERGEYARD_FIXTURE_SCAN_SECONDS: "600" },
  );
  const scan = async (repo = "org/a") => {
    const response = await api.send(
      "/api/v1/projects/scan",
      { repo },
      api.cookie,
    );
    return [response.status, await response.json()];
  };
  assert.equal((await scan())[0], 409);
  api.sql("BEGIN;" + project("org/a", true) + "COMMIT;");
  await api.wait(() => api.sql("SELECT seeded FROM policies") === "1");
  const quiet = api.calls.length;
  assert.deepEqual(await scan(), [
    200,
    { started: 0, error: null, first: false },
  ]);
  pulls = [{ ...pr("org/a", 1), head: { ...pr("org/a", 1).head, sha: "new" } }];
  assert.equal(api.calls.length, quiet + 1, "no regular scan in between");
  assert.equal((await scan())[1].started, 1);
  assert.equal(api.sql("SELECT sha FROM runs"), "new");

  // A commit that arrives during a scan needs a scan that starts after it.
  let release;
  hold = (answer) => (release = answer);
  const early = scan();
  await api.wait(() => release);
  pulls = [pr("org/a", 2)];
  const late = scan();
  hold = undefined;
  release();
  assert.equal((await early)[1].started, 0);
  assert.equal((await late)[1].started, 1);

  pulls = undefined;
  const [status, failed] = await scan();
  assert.equal(status, 200);
  assert.match(failed.error, /Check GitHub access/);
});

test("A free slot reaches new projects and retries failed polls while three others are still waiting", async (t) => {
  const held = new Map();
  let recovered = false;
  const api = await fixture(t, ({ repo, path, query, reply }) => {
    assert.equal(path, "pulls");
    assert.equal(query.get("state"), "open");
    if (recovered && repo !== "org/a") return reply([]);
    held.set(repo, reply);
  });
  const release = (repo, data = [], status = 200) => {
    held.get(repo)(data, status);
    held.delete(repo);
  };
  api.sql(
    "BEGIN;" +
      [..."abcdefg"].map((c) => project("org/" + c, true)).join("") +
      "COMMIT;",
  );
  await api.wait(() => held.size === 4);
  assert.deepEqual([...held.keys()].sort(), [
    "org/a",
    "org/b",
    "org/c",
    "org/d",
  ]);
  const policy = (repo, watch) =>
    api.post("policy", { repo, watch, publish: false });
  await policy("org/f", false); // queued, never issued
  await policy("org/a", false);
  await policy("org/a", true); // the held reply belongs to an obsolete version
  release("org/c", {}, 503);
  await api.wait(() => held.has("org/e"));
  assert.match(
    api.sql("SELECT error FROM policies WHERE repo='org/c'"),
    /Cannot sync/,
  );
  release("org/e");
  await api.wait(() => held.has("org/g"));
  release("org/g");
  await api.wait(() => held.has("org/c"));
  recovered = true;
  release("org/c");
  await api.wait(
    () =>
      api.sql(
        "SELECT count(*) FROM policies WHERE seeded AND error IS NULL",
      ) === "3",
  );
  assert(!api.calls.includes("org/f"));
  assert.deepEqual(api.calls.slice(4, 7), ["org/e", "org/g", "org/c"]);
  assert.equal(api.calls.filter((repo) => repo === "org/b").length, 1);
  release("org/a", [pr("org/a", 99)]);
  await api.wait(() => held.has("org/a"));
  release("org/a", [pr("org/a", 1)]);
  await api.wait(
    () => api.sql("SELECT seeded FROM policies WHERE repo='org/a'") === "1",
  );
  assert.equal(api.sql("SELECT number FROM seen WHERE repo='org/a'"), "1");
  assert.equal(api.sql("SELECT count(*) FROM runs"), "0");
});

test("A timed-out scan waits a full interval and gives every merge branch the first read", async (t) => {
  const calls = [],
    times = [];
  const api = await fixture(
    t,
    ({ query, reply }) => {
      calls.push(query.get("base") ?? query.get("state"));
      times.push(performance.now());
      // Let each of the first two reads exhaust the entire scan budget.
      if (calls.length > 2) reply([]);
    },
    1100,
  );
  api.sql(`BEGIN;
      ${project("org/a", true)}
      INSERT INTO merge_watch VALUES('org/a','alpha',1),('org/a','zulu',1);
      COMMIT;`);
  await api.wait(() => calls.length >= 2);
  const failed = (await api.snapshot()).projects[0];
  assert.match(failed.error, /Cannot sync/);
  assert.equal(failed.seeded, 0);
  assert.equal(api.sql("SELECT max(since) FROM merge_watch"), "1");
  assert.equal(api.sql("SELECT count(*) FROM github_sync"), "0");
  await api.wait(
    () =>
      calls.length >= 5 && api.sql("SELECT count(*) FROM github_sync") === "1",
  );
  assert.deepEqual(calls.slice(0, 5), [
    "open",
    "alpha",
    "zulu",
    "open",
    "alpha",
  ]);
  // 1100 ms per timeout + a one-second fixture polling period.
  for (const i of [1, 2])
    assert.ok(times[i] - times[i - 1] >= 2000, JSON.stringify(times));
  assert.equal(api.sql("SELECT count(*) FROM merge_watch WHERE since>1"), "2");
  assert.equal((await api.snapshot()).projects[0].error, null);
});

test("A timed-out draft read can be retried explicitly and a timed-out POST is never resent automatically", async (t) => {
  const root = "a".repeat(40),
    blob = "b".repeat(40);
  let reads = 0,
    writes = 0;
  const api = await fixture(
    t,
    ({ repo, path, body, reply }) => {
      if (body) {
        assert.equal(path, "git/trees");
        writes++;
        return;
      }
      if (path === "pulls/1") {
        if (++reads === 1) return;
        const current = pr(repo, 1);
        current.head.ref = "feature";
        return reply(current);
      }
      if (path === "git/commits/head1") return reply({ tree: { sha: root } });
      if (path === "git/trees/" + root)
        return reply({
          tree: [{ type: "blob", mode: "100644", path: "Index.cs", sha: blob }],
        });
      assert.equal(path, "git/blobs/" + blob);
      reply({ content: Buffer.from("old").toString("base64") });
    },
    1200,
  );
  const hash = (s) => createHash("sha256").update(s).digest("hex");
  const draft = JSON.stringify([
    { path: "Index.cs", before: "old", after: "new", source: hash("old") },
  ]);
  api.sql(`BEGIN;
    ${project("org/a")}${proposal(1, "org/a")}
    UPDATE draft_policy SET paths=NULL WHERE repo='org/a';
    UPDATE drafts SET body='${draft}';
    UPDATE proposals SET tip=NULL,stage='Pending',digest='${hash(draft)}';
    INSERT INTO approvals(run,device,sha,answer) SELECT 1,device,'head1',1 FROM devices WHERE role='admin' LIMIT 1;
    COMMIT;`);
  const blocked = () => api.sql("SELECT stage FROM proposals") === "Check";
  await api.wait(blocked);
  assert.equal(writes, 0);
  assert.match(
    api.sql("SELECT detail FROM problems"),
    /Retry the approved draft/,
  );
  await api.post("runs/1/decision", { decision: "retry-proposal" });
  await api.wait(() => writes > 0 && blocked());
  assert.match(api.sql("SELECT detail FROM problems"), /No automatic resend/);
  assert.equal(writes, 1);
  // Kill a second, explicitly authorized attempt during the POST itself.
  await api.post("runs/1/decision", { decision: "retry-proposal" });
  await api.wait(() => writes === 2);
  assert.equal(api.sql("SELECT stage FROM proposals"), "Commit");
  await api.restart();
  await api.wait(blocked);
  assert.match(api.sql("SELECT detail FROM problems"), /interrupted/);
  assert.equal(reads, 3);
  assert.equal(writes, 2);
});

const review = (id, repo) => `
  INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES(${id},'${repo}',${id},'r${id}','head${id}','Done','Report');
  INSERT INTO automatic VALUES(${id},'base',1,1);
  INSERT INTO effects VALUES(${id},'marker-${id}','Pending',NULL);`;
const proposal = (id, repo) => `
  INSERT INTO runs(id,repo,number,request,sha,state) VALUES(${id},'${repo}',${id},'r${id}','head${id}','Publishing');
  INSERT INTO automatic VALUES(${id},'base',1,0);
  INSERT INTO drafts VALUES(${id},'[]');
  INSERT INTO proposals(run,repo,number,sha,branch,target,stage,tip)
    VALUES(${id},'${repo}',${id},'head${id}','mergeyard/${id}','feature','Pull','tip');`;
const remote = (id, repo) => ({
  number: id + 100,
  head: { sha: "tip", ref: "mergeyard/" + id, repo: { full_name: repo } },
  base: { ref: "feature" },
  body: "<!-- mergeyard/" + id + " -->",
});

test("Draft lookups and review sends run in project order without duplicating a lost response", async (t) => {
  const writes = [],
    held = new Map();
  const api = await fixture(t, ({ repo, path, query, body, reply }) => {
    if (query.get("state") === "all") {
      const id = repo === "org/a" ? 3 : 5;
      held.set(repo, () => reply([remote(id, repo)]));
      return;
    }
    const number = Number(path.split("/")[1]);
    if (!path.endsWith("/reviews")) return reply(pr(repo, number));
    if (!body)
      return reply(writes.filter((w) => w.commit_id === "head" + number));
    assert.equal(body.commit_id, "head" + number);
    assert(body.body.endsWith("marker-" + number));
    const review = { ...body, id: 100 + number, user: { id: 42 } };
    writes.push(review);
    if (number === 1) held.set(repo, () => reply(review));
    else if (number === 2)
      reply({}, 503); // persisted remotely, response lost
    else reply(review);
  });
  api.sql(`BEGIN;
    ${["org/a", "org/b", "org/c"].map((repo) => project(repo)).join("")}
    ${review(1, "org/a")}${review(2, "org/b")}${proposal(3, "org/a")}
    ${review(4, "org/a")}${proposal(5, "org/c")}
    COMMIT;`);
  const effects = () => api.sql("SELECT state FROM effects ORDER BY run");
  await api.wait(
    () => held.size === 2 && effects() === "Sending\nPublished\nPending",
  );
  assert.equal(
    api.sql("SELECT count(*) FROM proposals WHERE stage='Pull'"),
    "2",
  );
  const release = (repo) => {
    held.get(repo)();
    held.delete(repo);
  };
  release("org/a");
  await api.wait(() => held.has("org/a"));
  assert.equal(effects(), "Published\nPublished\nPending");
  release("org/a");
  await api.wait(() => effects() === "Published\nPublished\nPublished");
  release("org/c");
  await api.wait(
    () => api.sql("SELECT remote FROM proposals ORDER BY run") === "103\n105",
  );
  assert.deepEqual(writes.map((r) => r.commit_id).sort(), [
    "head1",
    "head2",
    "head4",
  ]);
  assert.equal(
    api.sql("SELECT remote FROM effects ORDER BY run"),
    "101\n102\n104",
  );
});

test("A policy change, new head or new base invalidates only the affected preflight", async (t) => {
  const held = new Map(),
    posts = [];
  const api = await fixture(t, ({ repo, path, body, reply }) => {
    if (body) {
      posts.push(repo);
      return reply({ id: 40 });
    }
    const current = pr(repo, Number(path.split("/")[1]));
    if (repo === "org/b") current.head.sha = "changed";
    if (repo === "org/c") current.base.sha = "changed";
    held.set(repo, () => reply(current));
  });
  api.sql(
    "BEGIN;" +
      ["org/a", "org/b", "org/c", "org/d"]
        .map((repo, i) => project(repo) + review(i + 1, repo))
        .join("") +
      "COMMIT;",
  );
  await api.wait(() => held.size === 4);
  await api.post("policy", { repo: "org/a", watch: false, publish: false });
  held.forEach((release) => release());
  await api.wait(
    () =>
      api.sql("SELECT state FROM effects ORDER BY run") ===
      "Skipped\nSkipped\nSkipped\nPublished",
  );
  assert.deepEqual(posts, ["org/d"]);
});

test(
  "Drain finishes an issued send, leaves pending writes durable and stops admitting projects",
  { timeout: 12000 },
  async (t) => {
    const held = new Map(),
      posts = [];
    const api = await fixture(t, ({ repo, path, body, reply }) => {
      if (body) posts.push(repo);
      if (repo === "org/a" && !body) return reply(pr(repo, 1));
      held.set(repo, () =>
        reply(body ? { id: 52 } : path === "pulls" ? [] : pr(repo, 2)),
      );
    });
    api.sql(`BEGIN;
    ${[..."abcde"].map((c) => project("org/" + c, c === "c" || c === "d")).join("")}
    ${review(1, "org/a")}${review(2, "org/b")}${review(3, "org/e")}
    COMMIT;`);
    await api.wait(() => held.size === 4);
    assert.deepEqual(posts, ["org/a"]);
    await api.post("drain");
    const exit = api.waitForExit();
    held.forEach((release) => release());
    assert.equal((await exit)[0], 0);
    assert.deepEqual(posts, ["org/a"]);
    assert(!api.calls.includes("org/e"));
    assert.equal(
      api.sql("SELECT state FROM effects ORDER BY run"),
      "Published\nPending\nPending",
    );
    assert.equal(api.sql("SELECT count(*) FROM policies WHERE seeded"), "0");
  },
);
