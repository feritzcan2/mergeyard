import { acceptHeld, server } from "./fixture.mjs";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
test("P05 — merge commit, deployments, durable wait and operator branches", async (t) => {
  const repo = "org/metrics",
    sha = "a".repeat(40);
  let closed = [],
    usage = "pending",
    queries = 0,
    status = "pending",
    polls = 0;
  const pr = {
    number: 8,
    merged: true,
    title: "change",
    state: "closed",
    draft: false,
    user: { login: "dev" },
    head: { sha: "b".repeat(40), repo: { full_name: repo } },
    base: { ref: "staging", sha: "c".repeat(40) },
    merge_commit_sha: sha,
    merged_at: "2020-01-01T00:00:00Z",
  };
  const mock = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost"),
      send = (data) => res.end(JSON.stringify(data));
    assert.equal(req.method, "GET");
    if (url.pathname.endsWith("/pulls")) {
      if (url.searchParams.get("state") === "open")
        return send([{ ...pr, number: 9, state: "open", merged: false }]);
      assert.equal(url.searchParams.get("base"), "staging");
      polls++;
      return send([pr, ...closed]);
    }
    if (url.pathname.endsWith("/deployments")) {
      assert.equal(url.searchParams.get("sha"), sha);
      const environment = url.searchParams.get("environment");
      assert.ok(["blue", "green"].includes(environment));
      return send([{ id: environment === "blue" ? 88 : 89, environment, sha }]);
    }
    if (url.pathname.endsWith("/89/statuses")) {
      queries++;
      if (usage === "outage") {
        res.writeHead(503);
        return res.end();
      }
      if (usage === "hang") {
        usage = "pending";
        return;
      }
      return send([{ state: usage }]);
    }
    if (url.pathname.endsWith("/88/statuses"))
      return send(
        status === "inactive"
          ? [{ state: "inactive" }, { state: "success" }]
          : [{ state: status }],
      );
    if (url.pathname.endsWith("/9"))
      return send({
        ...pr,
        number: 9,
        state: "open",
        merged: false,
        head: { ...pr.head, sha },
      });
    return send(
      closed.find((p) => url.pathname.endsWith("/" + p.number)) ?? pr,
    );
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => mock.close());
  let api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
  });
  const pair = async () =>
    (await api.post("/api/v1/pair", { code: api.code })).headers
      .get("set-cookie")
      .split(";")[0];
  let cookie = await pair();
  const post = async (path, data, expected = 204) =>
    assert.equal(
      (await api.post("/api/v1/" + path, data, cookie)).status,
      expected,
      path,
    );
  const wait = async (match) => {
    let s;
    for (let i = 0; i < 100; i++) {
      s = await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
      if (await acceptHeld(api, cookie, s.runs)) continue;
      if (match(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify([s.runs, s.problems, s.projects]));
  };
  const due = (expire = false) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      "UPDATE checks SET due=0" +
        (expire ? ",deadline=0" : "") +
        " WHERE run IN(SELECT id FROM runs WHERE state='Waiting')",
    ]);
  const check = { interval: 5, timeout: 30 };
  const flow = {
    entry: "",
    merged: { entry: "deploy", branch: "staging" },
    steps: [
      {
        id: "deploy",
        name: "Live?",
        type: "deployment",
        instructions: "blue",
        check,
        yes: "usage",
        no: "manual",
      },
      {
        id: "usage",
        name: "Used?",
        type: "deployment",
        instructions: "green",
        check,
        yes: "confirm",
        no: "manual",
      },
      {
        id: "manual",
        name: "Investigate",
        type: "approval",
        instructions: "Check manually",
      },
      {
        id: "confirm",
        name: "Ready",
        type: "approval",
        instructions: "Proceed?",
      },
    ],
  };
  await post("projects", { repo });
  await post(
    "workflows",
    {
      repo,
      version: 0,
      flow: { ...flow, merged: { ...flow.merged, entry: "unknown" } },
    },
    400,
  );
  await post("workflows", { repo, version: 0, flow });
  await post("policy", { repo, watch: true, publish: true });
  const initial = await wait((s) => s.projects[0].seeded && polls > 0);
  assert.equal(initial.runs.length, 0);
  const merged_at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  closed = [{ ...pr, number: 10, merged_at }];
  let s = await wait((s) => s.runs[0]?.state === "Waiting");
  assert.equal(s.runs[0].sha, sha);
  assert.equal(s.runs[0].merged, "staging");
  await post("workflows", {
    repo,
    version: 1,
    flow: {
      ...flow,
      steps: flow.steps.map((x) =>
        x.id === "usage" ? { ...x, yes: "manual", no: "confirm" } : x,
      ),
    },
  });
  await post("policy", { repo, watch: true, publish: false });
  status = "inactive";
  due();
  await wait(
    (s) => s.runs[0].step === "usage" && s.runs[0].state === "Waiting",
  );
  assert.equal(queries, 1);
  api = await api.restart();
  cookie = await pair();
  s = await wait((s) => s.runs[0].state === "Waiting");
  assert.equal(s.runs.length, 2);
  const deadline = () =>
    execFileSync(
      "sqlite3",
      [
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        "SELECT deadline FROM checks ORDER BY run DESC LIMIT 1",
      ],
      { encoding: "utf8" },
    );
  const before = deadline();
  usage = "outage";
  due();
  await wait(
    (s) =>
      queries === 2 &&
      s.runs[0].state === "Waiting" &&
      s.runs[0].result.startsWith("Temporary"),
  );
  usage = "hang";
  due();
  await wait((s) => queries === 3 && s.runs[0].state === "Reviewing");
  api = await api.restart();
  cookie = await pair();
  await wait((s) => queries === 4 && s.runs[0].state === "Waiting");
  assert.equal(deadline(), before);
  usage = "success";
  due();
  s = await wait((s) => s.runs[0].step === "confirm");
  assert.equal(queries, 5);
  assert.equal(s.runs[0].version, 1);
  assert.equal(s.runs.length, 3);
  assert.ok(s.runs.every((r) => r.sha === sha && r.delivery === null));
  await post("runs/" + s.runs[0].id + "/answer", { sha, yes: true });
  status = "pending";
  closed.push({ ...pr, number: 11, merged_at });
  await wait((s) => s.runs[0].number === 11 && s.runs[0].state === "Waiting");
  due(true);
  s = await wait((s) => s.runs[0].step === "manual");
  assert.equal(s.runs.length, 5);
  assert.equal(s.runs[1].answer, 0);
  await post(
    "step-trials",
    { repo, version: 2, number: 9, key: "wait-trial", step: "deploy" },
    200,
  );
  await wait((s) => s.runs[0].number === 9 && s.runs[0].state === "Waiting");
  status = "success";
  due();
  s = await wait((s) => s.runs[0].state === "Done");
  assert.equal(s.runs.length, 6);
  assert.equal(s.runs[0].automatic, 0);
  assert.equal(s.runs[0].answer, 1);
});
