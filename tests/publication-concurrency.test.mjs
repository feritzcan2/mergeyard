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
