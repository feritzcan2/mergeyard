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
  const paired = await post("/api/v1/pair", { code });
  assert.equal(paired.status, 200);
  assert.match(paired.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  const cookie = paired.headers.get("set-cookie").split(";")[0];
  assert.equal((await post("/api/v1/pair", { code })).status, 401);
  assert.equal(await me(cookie), 200);
  assert.equal((await post("/api/v1/logout", {}, cookie)).status, 204);
  assert.equal(await me(cookie), 401);
});
