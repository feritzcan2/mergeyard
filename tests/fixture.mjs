import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function server(t, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mergeyard-"));
  const binary = join(
    process.env.CARGO_TARGET_DIR || "target",
    "debug",
    "mergeyard",
  );
  const options = {
    env: { HOME: dir, PATH: "/usr/bin:/bin", MERGEYARD_HOME: dir, ...env },
  };
  const probe = env.MERGEYARD_TEST_LIMA_HOME && process.env.MERGEYARD_KVM_TEST;
  const launch = () =>
    spawn(
      probe || binary,
      probe
        ? [
            "--ignored",
            "--exact",
            "runner::kvm_test::serve_small_guest",
            "--nocapture",
          ]
        : ["serve"],
      { ...options, stdio: "inherit" },
    );
  let proc = launch();
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exit = once(proc, "exit");
      proc.kill();
      await exit;
    }
    await rm(dir, { recursive: true });
  });
  async function restart() {
    const exit = once(proc, "exit");
    proc.kill("SIGKILL");
    await exit;
    proc = launch();
    return await connect();
  }
  return connect();
  async function connect() {
    for (let n = 0; n < 100; n++) {
      await delay(50);
      try {
        const [first, , code] = execFileSync(binary, ["pair"], {
          ...options,
          stdio: ["ignore", "pipe", "pipe"],
        })
          .toString()
          .trim()
          .split("\n");
        const origin = first.slice(5);
        const post = (path, body, cookie = "", source = origin) =>
          fetch(origin + path, {
            method: "POST",
            headers: {
              cookie,
              origin: source,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });
        return {
          restart,
          origin,
          code,
          post,
          binary,
          options,
          waitForExit: () =>
            proc.exitCode === null
              ? once(proc, "exit")
              : Promise.resolve([proc.exitCode]),
        };
      } catch (e) {
        if (n === 99) throw e;
      }
    }
  }
}

export async function serverWithModels(t) {
  const { createServer } = await import("node:http");
  const mock = createServer((req, res) => {
    if (!["/v1/models/test-model", "/v1/models/fixture"].includes(req.url))
      return res.writeHead(404).end();
    res.end(JSON.stringify({ type: "model", id: req.url.split("/").pop() }));
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  return server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_ANTHROPIC_KEY: "fixture-private-value",
  });
}
export async function approveDefinition(api, cookie, kind, input) {
  const preview = await api.post(
    "/api/v1/library/preview",
    { kind, ...input },
    cookie,
  );
  assert.equal(preview.status, 200);
  const { id } = await preview.json();
  return (
    await api.post("/api/v1/changes/apply", { id, acknowledge: true }, cookie)
  ).status;
}
export async function addAgent(api, cookie, draftPaths = []) {
  const res = await api.post(
    "/api/v1/agents",
    {
      version: 0,
      name: "Test agent",
      agent: { model: "fixture", expertise: "Review carefully", draftPaths },
    },
    cookie,
  );
  assert.equal(res.status, 204);
  const snapshot = await (
    await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
  ).json();
  return snapshot.agents.find((a) => a.name === "Test agent").id;
}

// An operator action exercised via the same HTTP route as the dashboard.
// Tests about trial safety use explicit decisions instead.
export async function acceptHeld(api, cookie, runs) {
  const pending = runs.find((r) => r.state === "Trial ready");
  if (!pending) return false;
  const { id, sha } = pending;
  const response = await api.post(
    "/api/v1/runs/" + id + "/accept-trial",
    { sha },
    cookie,
  );
  assert.equal(
    response.status,
    204,
    "Accept first result for " + pending.step + " at " + sha,
  );
  return true;
}

// A streamed Messages API response, as the coding agent requests it.
let replies = 0;
export function sse(res, content, stop = "tool_use") {
  const events = [
    {
      type: "message_start",
      // Clients join content that has the same message ID.
      message: { id: "msg_" + ++replies, usage: { input_tokens: 10 } },
    },
  ];
  content.forEach((block, index) => {
    const tool = block.type === "tool_use";
    const start = tool ? { ...block, input: {} } : { ...block, text: "" };
    const delta = tool
      ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
      : { type: "text_delta", text: block.text };
    events.push(
      { type: "content_block_start", index, content_block: start },
      { type: "content_block_delta", index, delta },
      { type: "content_block_stop", index },
    );
  });
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: stop },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  );
  res.setHeader("content-type", "text/event-stream");
  res.end(
    events
      .map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n")
      .join(""),
  );
}
export const tool = (name, input) => ({
  type: "tool_use",
  id: "toolu_" + Math.random().toString(36).slice(2),
  name,
  input,
});
