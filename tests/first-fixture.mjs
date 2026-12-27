import { addAgent, server, approveDefinition, commit } from "./fixture.mjs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function firstTrial(t, beforeResponse, changes = {}) {
  const repo = "org/payments",
    heads = new Map(),
    posts = [],
    calls = [];
  function pr(number) {
    return {
      number,
      title: "Handle invoice " + number,
      user: { login: "dev", id: 12 },
      head: {
        sha: commit(heads.get(number)),
        ref: "feature/invoices",
        repo: { full_name: repo },
      },
      base: { sha: "base", ref: "main" },
      labels: changes.labels ?? [{ name: "billing" }],
      state: changes.state ?? "open",
      draft: false,
      changed_files: changes.count ?? 1,
    };
  }
  const mock = createServer(async (req, res) => {
    const send = (v) => res.end(JSON.stringify(v));
    const input = async () => {
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) raw += part;
      return JSON.parse(raw);
    };
    if (req.url === "/v1/models/fixture")
      return send({ type: "model", id: "fixture" });
    if (req.url === "/v1/messages") {
      const call = await input();
      const n = calls.push(call);
      await beforeResponse?.(n);
      return send({
        stop_reason: "end_turn",
        content: [
          {
            text: JSON.stringify({
              answer: false,
              report: "Evidence " + calls.length,
              ...changes.decision?.(n, call),
            }),
          },
        ],
      });
    }
    if (req.url === "/user") return send({ id: 42 });
    if (req.url.includes("/reviews")) {
      if (req.method === "GET") return send(posts);
      const review = {
        ...(await input()),
        id: posts.length + 1,
        user: { id: 42 },
      };
      posts.push(review);
      return send(review);
    }
    assert.equal(req.method, "GET");
    if (req.url.includes("/pulls?")) return send([...heads.keys()].map(pr));
    const n = Number(/\/pulls\/(\d+)/.exec(req.url)?.[1]);
    if (req.url.includes("/files"))
      return send(
        changes.files?.(req.url, n) ?? [{ filename: "a", patch: "+line " + n }],
      );
    if (!heads.has(n)) return res.writeHead(404).end();
    return send(pr(n));
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  let api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_SLACK_APP_TOKEN: "fixture-private-value",
    MERGEYARD_GITHUB_WRITE_TOKEN: "publisher",
    MERGEYARD_GITHUB_TOKEN: "reader",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body) =>
    (await api.post("/api/v1/" + path, body, cookie)).status;
  const snapshot = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const wait = async (predicate) => {
    let s;
    for (let i = 0; i < 150; i++) {
      s = await snapshot();
      if (predicate(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify({ runs: s.runs, problems: s.problems, posts }));
  };
  assert.equal(await post("projects", { repo }), 204);
  const actor = await addAgent(api, cookie);
  const step = {
    id: "policy",
    name: "Check invoices",
    type: "read",
    actor,
    instructions: "No hard-coded secrets",
    publish: true,
    no: "gate",
  };
  const gate = {
    id: "gate",
    name: "Manual check",
    type: "approval",
    instructions: "Resolve this issue?",
  };
  const flow = { entry: step.id, steps: [step, gate] };
  assert.equal(await post("workflows", { repo, version: 0, flow }), 204);
  assert.equal(await post("policy", { repo, watch: true, publish: true }), 204);
  await wait((s) => s.projects[0].seeded);
  const sql = (q) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      q,
    ])
      .toString()
      .trim();
  return {
    repo,
    sql,
    actor,
    step,
    gate,
    flow,
    heads,
    posts,
    calls,
    wait,
    snapshot,
    updateAgent: (input) => approveDefinition(api, cookie, "agent", input),
    post,
    cookie,
    origin: api.origin,
    restart: async () => {
      api = await api.restart();
    },
    sql: (statement) =>
      execFileSync("sqlite3", [
        "-cmd",
        ".timeout 3000",
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        statement,
      ])
        .toString()
        .trim(),
    accept: (r, sha = r.sha) => post("runs/" + r.id + "/accept-trial", { sha }),
  };
}
