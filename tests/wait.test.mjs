import { server } from "./fixture.mjs";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

test("P21 · timer survives restart, follows its original route once and never calls a model", async (t) => {
  const repo = "org/queue",
    heads = new Map(),
    reads = [],
    unexpected = [];
  const pr = (number, ch) => ({
    number,
    title: "Pending change " + number,
    user: { login: "dev" },
    head: { sha: ch.repeat(40), repo: { full_name: repo } },
    base: { sha: "c".repeat(40) },
    state: "open",
    draft: false,
  });
  const mock = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (req.method === "GET" && pathname === "/repos/" + repo + "/pulls")
      return res.end(JSON.stringify([...heads.values()]));
    const number = Number(pathname.split("/").pop());
    if (
      req.method === "GET" &&
      pathname === "/repos/" + repo + "/pulls/" + number &&
      heads.has(number)
    ) {
      reads.push(number);
      if (reads.length === 1) return res.writeHead(503).end();
      return res.end(JSON.stringify(heads.get(number)));
    }
    unexpected.push(req.method + " " + req.url);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  let api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, data, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/" + path, data, cookie)).status,
      status,
      path,
    );
  const sql = (query) =>
    execFileSync(
      "sqlite3",
      [
        "-cmd",
        ".timeout 3000",
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        query,
      ],
      { encoding: "utf8" },
    ).trim();
  async function until(match, timeout = 10000) {
    const end = Date.now() + timeout;
    let s;
    do {
      const response = await fetch(api.origin + "/api/v1/snapshot", {
        headers: { cookie },
      });
      assert.equal(response.status, 200);
      s = await response.json();
      if (match(s)) return s.runs;
      await delay(100);
    } while (Date.now() < end);
    assert.fail(JSON.stringify([s.runs, s.problems, unexpected]));
  }
  const timer = {
      id: "pause",
      name: "Pause",
      agent: "wait",
      delayMinutes: 1,
      yes: "gate",
    },
    gate = {
      id: "gate",
      name: "Confirm",
      agent: "approval",
      instructions: "Still needed?",
    };
  const flow = { entry: timer.id, steps: [timer, gate] };
  await post("projects", { repo });
  for (const bad of [
    { delayMinutes: 0 },
    { delayMinutes: 10081 },
    { delayMinutes: undefined },
    { no: gate.id },
    { actor: "other" },
    { publish: true },
    { instructions: "anything" },
    { exclusive: true },
  ]) {
    const response = await api.post(
      "/api/v1/workflows",
      {
        repo,
        version: 0,
        flow: { ...flow, steps: [{ ...timer, ...bad }, gate] },
      },
      cookie,
    );
    assert.ok(
      [400, 409, 422].includes(response.status),
      JSON.stringify([bad, response.status]),
    );
  }
  await post("workflows", { repo, version: 0, flow });
  await post("policy", { repo, watch: true, publish: false });
  await until((s) => s.projects[0].seeded);
  heads.set(1, pr(1, "a"));
  heads.set(2, pr(2, "b"));
  heads.set(3, pr(3, "d"));
  const waiting = await until(
    (s) => s.runs.length === 3 && s.runs.every((r) => r.state === "Waiting"),
  );
  const one = waiting.find((r) => r.number === 1),
    two = waiting.find((r) => r.number === 2),
    three = waiting.find((r) => r.number === 3);
  assert.match(one.result, /Waiting until .* UTC/);
  const deadline = () =>
    Number(sql("SELECT due FROM checks WHERE run=" + one.id));
  const due = deadline();
  assert.ok(
    due * 1000 > Date.now() + 45000 && due * 1000 <= Date.now() + 61000,
  );
  assert.equal(sql("SELECT count(*) FROM reservations"), "0");
  assert.equal(sql("SELECT count(*) FROM first_trials"), "0");
  await post("runs/" + two.id + "/cancel", {});
  heads.set(3, pr(3, "e"));
  await until((s) =>
    s.runs.some((r) => r.id === three.id && r.state === "Superseded"),
  );
  const newer = (await until((s) => s.runs.length === 4)).find(
    (r) => r.number === 3 && r.id !== three.id,
  );
  await post("runs/" + newer.id + "/cancel", {});
  await post("workflows", {
    repo,
    version: 1,
    flow: {
      ...flow,
      steps: [timer, { ...gate, instructions: "New version?" }],
    },
  });
  api = await api.restart();
  await until((s) =>
    s.runs.some((r) => r.id === one.id && r.state === "Waiting"),
  );
  assert.equal(deadline(), due);
  assert.deepEqual(reads, []);
  if (!process.env.MERGEYARD_REAL_TIMER) sql("UPDATE checks SET due=0");
  await until(
    (s) =>
      s.runs.some(
        (r) =>
          r.id === one.id &&
          r.state === "Waiting" &&
          r.result.startsWith("Temporary"),
      ),
    80000,
  );
  assert.equal(
    sql("SELECT deadline FROM checks WHERE run=" + one.id),
    String(due + 86400),
  );
  assert.ok(deadline() * 1000 > Date.now() + 285000);
  assert.deepEqual(reads, [1]);
  // The timer elapsed. Bring the network retry forward in this fixture.
  sql("UPDATE checks SET due=0 WHERE run=" + one.id);
  const runs = await until((s) => s.runs.some((r) => r.step === "gate"));
  if (process.env.MERGEYARD_REAL_TIMER) assert.ok(Date.now() >= due * 1000);
  assert.equal(runs.length, 5);
  const child = runs.find((r) => r.step === "gate");
  assert.equal(child.state, "Awaiting approval");
  assert.equal(child.parent, one.id);
  assert.equal(child.version, 1);
  assert.equal(child.result, gate.instructions);
  assert.equal(child.sha, one.sha);
  assert.equal(runs.find((r) => r.id === two.id).state, "Cancelled");
  assert.equal(runs.find((r) => r.id === one.id).state, "Done");
  assert.deepEqual(reads, [1, 1]);
  heads.set(4, pr(4, "f"));
  await until((s) =>
    s.runs.some((r) => r.number === 4 && r.state === "Waiting"),
  );
  heads.delete(4);
  await until((s) =>
    s.runs.some((r) => r.number === 4 && r.state === "Superseded"),
  );
  assert.deepEqual(unexpected, []);
  assert.equal(sql("SELECT count(*) FROM effects"), "0");
});
