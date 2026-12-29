import { server, commit } from "./fixture.mjs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
test("P06 — pinned helper, immediate idempotent entry, cancellation and standalone read", async (t) => {
  const repo = "org/help",
    calls = [];
  let held;
  let pause = true,
    reads = 0;
  const mock = createServer(async (req, res) => {
    const send = (data) => res.end(JSON.stringify(data));
    if (req.url === "/v1/messages") {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      calls.push(JSON.parse(raw));
      if (pause) {
        held = send;
        return;
      }
      return send({
        stop_reason: "end_turn",
        content: [{ text: "Answer" }],
      });
    }
    assert.equal(req.method, "GET");
    if (!req.url.includes("/pulls/"))
      return send({
        default_branch: "main",
        object: { sha: commit("main") },
      });
    reads++;
    if (req.url.includes("files"))
      return send([{ filename: "a", patch: "+diff" }]);
    send({
      head: { sha: commit("current"), repo: { full_name: repo } },
      base: { sha: "main" },
      changed_files: 1,
      title: "Report",
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => mock.close());
  let api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
  });
  let cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, data, status = 204) => {
    const r = await api.post("/api/v1/" + path, data, cookie);
    assert.equal(r.status, status, path);
    if (status === 200) return (await r.json()).id;
  };
  const wait = async (match) => {
    for (let i = 0; i < 80; i++) {
      const s = await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
      if (match(s)) return s;
      await delay(60);
    }
    assert.fail("missing task");
  };
  await post("projects", { repo });
  const save = (version, instructions) =>
    post("workflows", {
      repo,
      version,
      flow: {
        entry: "q",
        steps: [{ id: "q", type: "command", name: "QA", instructions }],
      },
    });
  await save(0, "test old");
  await save(1, "test new");
  const a = {
    repo,
    version: 1,
    step: "q",
    question: "Explain",
    number: 0,
    key: "helper-key",
  };
  const id = await post("assignments", a, 200);
  assert.equal(await post("assignments", a, 200), id);
  await post("assignments", { ...a, question: "changed" }, 409);
  await post("assignments", { ...a, version: 2 }, 409);
  await wait((s) => s.runs[0]?.id === id && calls.length === 1);
  assert.match(calls[0].messages[0].content, /test old/);
  assert.equal(reads, 0);
  await post("runs/" + id + "/cancel", {});
  pause = false;
  const manual = {
    repo,
    question: "Review requirements",
    number: 3,
    key: "manual-key",
  };
  await post("assignments", manual, 200);
  await post("trials", manual, 409);
  const s = await wait((s) => s.runs[0]?.state === "Done");
  assert.equal(s.runs.length, 2);
  assert.equal(s.runs[1].state, "Cancelled");
  assert.equal(s.runs[0].automatic, 0);
  assert.equal(s.runs[0].result, "Answer");
  assert.ok(calls[1].system.includes(manual.question));
  assert.ok(calls[1].messages[0].content.includes("+diff"));
  assert.equal(s.projects[0].workflow, 2);

  pause = true;
  await post("assignments", { ...a, key: "restart-task" }, 200);
  await wait(() => calls.length === 3);
  pause = false;
  api = await api.restart();
  cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  // The task starts again without anybody asking for it.
  const result = await wait((s) => s.runs[0].state === "Done");
  assert.match(result.runs[0].result, /Answer/);
  assert.equal(calls.length, 4);
  pause = true;
  await post("assignments", { ...a, key: "drain-test" }, 200);
  await wait(() => calls.length === 5);
  // The installer restarts nothing while a job runs.
  assert.throws(() => execFileSync(api.binary, ["idle"], api.options), {
    status: 1,
  });
  await post("drain", {});
  await post("assignments", { ...a, key: "after-drain" }, 503);
  // The job that is still running needs these to finish.
  for (const path of ["credential", "tools"])
    assert.equal((await api.post("/computers/" + path, {})).status, 401, path);
  const newCode = execFileSync(api.binary, ["pair"], api.options)
    .toString()
    .trim()
    .split("\n")
    .at(-1);
  assert.equal((await api.post("/api/v1/pair", { code: newCode })).status, 200);
  const { server: draining } = await wait((s) => s.server.draining);
  await delay(400);
  const health = await fetch(api.origin + "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    service: "mergeyard",
    version: draining.version,
  });
  held({ stop_reason: "end_turn", content: [{ text: "Finished" }] });
  assert.equal((await api.waitForExit())[0], 0);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    { readOnly: true },
  );
  assert.equal(
    db.prepare("SELECT result FROM runs ORDER BY id DESC LIMIT 1").get().result,
    "Finished",
  );
  db.close();
});
