import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { computer } from "./computer-fixture.mjs";

// Most tests count and name their own agents. A database that already names the
// built-in agents as supplied starts without them.
function withoutBuiltInAgents(home) {
  const file = join(home, "mergeyard.db");
  const { agents } = JSON.parse(readFileSync("src/templates.json", "utf8"));
  execFileSync("sqlite3", [
    file,
    "CREATE TABLE IF NOT EXISTS supplied_agents(name TEXT PRIMARY KEY);" +
      agents
        .map(
          (a) => `INSERT OR IGNORE INTO supplied_agents VALUES('${a.name}');`,
        )
        .join(""),
  ]);
  chmodSync(file, 0o600);
}
const windows = process.platform === "win32";
/// The server only uses a folder that nobody else can open. On Windows a new
/// folder takes over the permissions of the one it is in.
export function onlyMine(dir) {
  if (windows) {
    execFileSync("icacls", [
      dir,
      "/inheritance:r",
      "/grant:r",
      `${process.env.USERNAME}:(OI)(CI)F`,
    ]);
  }
}

export async function server(
  t,
  env = {},
  attach = !!env.MERGEYARD_FIXTURE_URL,
  builtIn = false,
) {
  const dir = await mkdtemp(join(tmpdir(), "mergeyard-"));
  const binary = join(
    process.env.CARGO_TARGET_DIR || "target",
    "debug",
    "mergeyard",
  );
  onlyMine(dir);
  const options = {
    env: {
      ...(windows ? process.env : {}),
      HOME: dir,
      ...(windows ? { USERPROFILE: dir } : {}),
      PATH: windows ? process.env.PATH : "/usr/bin:/bin",
      MERGEYARD_HOME: dir,
      MERGEYARD_LOCAL: "0",
      // The server of a test never reaches the real GitHub or Slack. A test
      // that needs them brings its own stand-in. Nothing listens here.
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:9",
      ...env,
    },
  };
  if (!builtIn) withoutBuiltInAgents(options.env.MERGEYARD_HOME);
  const launch = () =>
    spawn(binary, ["serve"], { ...options, stdio: "inherit" });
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
    const earlier = api.computer?.checks();
    proc = launch();
    const next = await connect();
    for (let i = 0; api.computer?.checks() === earlier && earlier; i++) {
      assert(i < 200, "The computer did not come back");
      await delay(20);
    }
    return next;
  }
  const api = await connect();
  // Tests with a model have a computer that asks it.
  if (attach) api.computer = await computer(t, api);
  return api;
  async function connect() {
    for (let n = 0; n < 100; n++) {
      await delay(50);
      try {
        const said = execFileSync(binary, ["pair"], {
          ...options,
          stdio: ["ignore", "pipe", "pipe"],
        })
          .toString()
          .trim();
        // Without a screen it explains more, in the same order.
        const origin = said.match(/Open (http\S+)/)[1];
        const code = said.split("\n").at(-1);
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
export async function addAgent(api, cookie) {
  const res = await api.post(
    "/api/v1/agents",
    {
      version: 0,
      name: "Test agent",
      agent: { model: "fixture", expertise: "Review carefully" },
    },
    cookie,
  );
  assert.equal(res.status, 204);
  const snapshot = await (
    await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
  ).json();
  return snapshot.agents.find((a) => a.name === "Test agent").id;
}

// A computer only checks out complete commit IDs.
export const commit = (name) => createHash("sha1").update(name).digest("hex");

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
