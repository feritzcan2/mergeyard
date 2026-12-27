import { server } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";

const SILENCE = "2";
async function until(what, ready, seconds = 10) {
  for (const end = Date.now() + seconds * 1000; ; await delay(50)) {
    const value = await ready();
    if (value) return value;
    assert(Date.now() < end, "Timed out: " + what);
  }
}
const binary = join(
  process.env.CARGO_TARGET_DIR || "target",
  "debug",
  "mergeyard",
);

test("the server drops a computer that has gone silent, and keeps a quiet one", async (t) => {
  const api = await server(t, { MERGEYARD_FIXTURE_SILENCE: SILENCE });
  const database = api.options.env.MERGEYARD_HOME + "/mergeyard.db";
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const online = async () =>
    (
      await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json()
    ).server.online;
  const link = (id, autoPong) => {
    const token = createHash("md5").update(id).digest("hex");
    const digest = createHash("sha256").update(token).digest("hex");
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      database,
      `INSERT INTO computers(id,name,digest,pending,expires) VALUES('${id}','${id}',x'${digest}',0,0)`,
    ]);
    const socket = new WebSocket(
      api.origin.replace("http", "ws") + "/computers/link",
      { headers: { authorization: "Bearer " + token }, autoPong },
    );
    t.after(() => socket.terminate());
    return socket;
  };
  // It takes everything that the server sends, but nothing comes back, as from
  // a computer whose network is gone.
  const silent = link("silent", false);
  const quiet = link("quiet", true);
  await until("both", async () => {
    const all = await online();
    return all.includes("silent") && all.includes("quiet");
  });
  await until("the end of the silent one", async () => {
    return !(await online()).includes("silent");
  });
  await delay(Number(SILENCE) * 1500);
  assert((await online()).includes("quiet"));
  assert.equal(quiet.readyState, WebSocket.OPEN);
  silent.terminate();
});

test("a computer leaves a server that has gone silent, also while a job is noisy", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const links = [];
  let accept = true;
  const http = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ token: "t".repeat(32) }));
  });
  const sockets = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    if (!accept)
      return socket.end(
        "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n",
      );
    sockets.handleUpgrade(req, socket, head, (link) => {
      const events = [];
      link.on("message", (data) => events.push(JSON.parse(data)));
      links.push({ link, events });
    });
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => {
    http.closeAllConnections();
    http.close();
    for (const { link } of links) link.terminate();
  });
  const origin = "http://127.0.0.1:" + http.address().port;
  const work = join(dir, "work-folder");
  const proc = spawn(binary, ["connect", origin, "code", "org/repo"], {
    env: {
      HOME: dir,
      SHELL: "/bin/sh",
      PATH: "/usr/bin:/bin",
      MERGEYARD_WORK: work,
      MERGEYARD_FIXTURE_SILENCE: SILENCE,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => proc.kill());
  let errors = "";
  proc.stderr.on("data", (d) => (errors += d));

  const first = await until("the connection", () => links[0]);
  const start = (call, op) =>
    first.link.send(JSON.stringify({ start: { call, op } }));
  start(1, { op: "open", key: "job", repo: "", commit: "" });
  await until("the folder", () => first.events.some((e) => e.done?.call === 1));
  const file = join(dir, "pid");
  start(2, {
    op: "shell",
    key: "job",
    script: `echo $$ > '${file}'; while :; do echo noise; sleep 0.1; done`,
    seconds: 600,
  });
  const pid = Number(
    await until(
      "the job",
      () => existsSync(file) && readFileSync(file, "utf8"),
    ),
  );
  await until("a second connection", () => links[1]);
  assert(first.events.filter((e) => e.line).length > 5);
  // The job ended with its connection, and nothing of it is left.
  assert.throws(() => process.kill(pid, 0));
  assert.deepEqual(
    execFileSync("find", [work, "-name", "job"]).toString().trim(),
    "",
  );

  // Only a new code helps now, so a service must not start it again.
  accept = false;
  links[1].link.terminate();
  if (proc.exitCode === null) await once(proc, "exit");
  assert.equal(proc.exitCode, 78);
  assert.match(errors, /no longer accepts/);
});
