import { server } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
test("P11 — session requires one-time code and same origin", async (t) => {
  const { origin, code, post, binary, options } = await server(t);
  const me = async (cookie = "") =>
    (await fetch(origin + "/api/v1/me", { headers: { cookie } })).status;
  assert.equal(await me(), 401);
  assert.notEqual(
    spawnSync(binary, ["serve"], { ...options, timeout: 1500 }).status,
    0,
  );
  assert.equal(
    await new Promise((resolve) =>
      request(origin, { headers: { Host: "invalid.example" } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      }).end(),
    ),
    403,
  );
  assert.equal(
    (await fetch(origin + "/api/v1/pair", { method: "POST" })).status,
    403,
  );
  assert.equal(
    (await fetch(origin, { headers: { Origin: "https://invalid.example" } }))
      .status,
    403,
  );
  assert.equal(
    (await post("/api/v1/pair", { code }, "", "https://invalid.example"))
      .status,
    403,
  );
  // The time comes from the server, and it has no work yet.
  const said = spawnSync(binary, ["pair"], { ...options, encoding: "utf8" });
  assert.match(said.stdout, /expires in 15 minutes/);
  assert.equal(spawnSync(binary, ["idle"], options).status, 0);
  const paired = await post("/api/v1/pair", { code });
  assert.equal(paired.status, 200);
  assert.match(paired.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  const cookie = paired.headers.get("set-cookie").split(";")[0];
  assert.equal((await post("/api/v1/pair", { code })).status, 401);
  assert.equal(await me(cookie), 200);
  assert.equal((await post("/api/v1/logout", {}, cookie)).status, 204);
  assert.equal(await me(cookie), 401);
});
test("P08 — project scope, viewer denial and revocation of a live stream", async (t) => {
  const { origin, code, post, restart } = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:1",
  });
  const pair = async (code) =>
    (await post("/api/v1/pair", { code })).headers
      .get("set-cookie")
      .split(";")[0];
  const admin = await pair(code);
  for (const repo of ["org/a", "org/b"])
    await post(
      "/api/v1/trials",
      { repo, key: crypto.randomUUID(), number: 1 },
      admin,
    );
  const invite = await (
    await post(
      "/api/v1/devices/invite",
      { repo: "org/a", name: "test viewer" },
      admin,
    )
  ).json();
  await restart();
  const cookie = await pair(invite.code);
  assert.equal((await post("/api/v1/pair", { code: invite.code })).status, 401);
  await restart();
  const read = (path) =>
    fetch(origin + "/api/v1/" + path, { headers: { cookie } });
  const snapshot = await (await read("snapshot")).json();
  assert.deepEqual(
    snapshot.projects.map((p) => p.repo),
    ["org/a"],
  );
  assert.equal(snapshot.runs.length, 1);
  assert.equal(snapshot.devices, undefined);
  assert.equal(snapshot.runs[0].trialKey, undefined);
  assert.equal(snapshot.runs[0].canPublish, undefined);
  assert.equal(snapshot.projects[0].draftVersion, undefined);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "cursor",
    "me",
    "problems",
    "projects",
    "runs",
  ]);
  for (const path of [
    "assignments",
    "agents",
    "profiles",
    "developers",
    "developers/chosen",
    "slack/contacts",
    "slack/finder",
    "slack/searches/again",
    "slack/links",
    "slack/links/remove",
    "workflows",
    "workflows/preview",
    "step-trials",
    "connections",
    "connections/check",
    "runs/1/answer",
    "runs/1/accept-trial",
    "projects",
    "trials",
    "policy",
    "runs/1/cancel",
    "devices/invite",
    "devices/test/revoke",
    "limit",
    "runs/1/decision",
  ]) {
    assert.equal((await post("/api/v1/" + path, {}, cookie)).status, 403, path);
  }
  assert.equal((await read("runs/1/brief")).status, 403);
  assert.equal((await read("slack/directory")).status, 403);
  const stream = await read("events");
  const reader = stream.body.getReader();
  await reader.read();
  assert.equal(
    (await post("/api/v1/devices/" + snapshot.me.device + "/revoke", {}, admin))
      .status,
    204,
  );
  assert.equal((await read("snapshot")).status, 401);
  const timeout = AbortSignal.timeout(3000);
  for (;;) {
    timeout.throwIfAborted();
    if ((await reader.read()).done) break;
  }
  await restart();
  assert.equal((await read("snapshot")).status, 401);
});
