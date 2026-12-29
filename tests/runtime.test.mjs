// What the server keeps about the test of a project's way, for the steps on
// its Runtime page.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

const repo = "org/repo";
const folder = { id: "folder", name: "Local folder", about: "", fields: [] };
const box = {
  ...folder,
  id: "box",
  name: "Container",
  agents: true,
  fields: [
    { id: "image", name: "Image", about: "", kind: "text", example: "" },
  ],
};
async function setup(t) {
  const api = await server(t, {}, true);
  const { computer } = api;
  const state = { ways: [{ ...folder, agents: false }, box] };
  computer.check = () => ({
    code: 0,
    out: "{}",
    agents: [{ id: "claude", version: "1", signedIn: true }],
    ways: state.ways,
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = (path, body) => api.post("/api/v1/" + path, body, cookie);
  await post("projects/setup", { name: "Repo", repo });
  const get = async (path) =>
    (
      await fetch(api.origin + "/api/v1/" + path, { headers: { cookie } })
    ).json();
  const snapshot = () => get("snapshot");
  const wait = async (what, is) => {
    for (let i = 0; i < 200; i++) {
      const found = await is();
      if (found) return found;
      await delay(50);
    }
    assert.fail("No " + what);
  };
  const connected = (problem = "") =>
    wait("check", async () => {
      const ways = JSON.parse((await snapshot()).computers[0].ways ?? "[]");
      return ways.length && (ways[1].problem ?? "") === problem;
    });
  computer.disconnect();
  await connected();
  const tried = async () =>
    JSON.parse((await snapshot()).projects[0].tried ?? "{}");
  let last;
  const ended = () =>
    wait("end of the test", async () => {
      const now = await tried();
      if (!now.id || now.id === last) return;
      last = now.id;
      return now;
    });
  const sql = (text) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      text,
    ]);
  return { api, computer, connected, ended, post, sql, state, tried };
}
const choose = (it, settings = {}) =>
  it.post("projects/way", { repo, choice: { way: "box", settings } });

test("a failed test says whether the computer had a problem then", async (t) => {
  const it = await setup(t);
  it.computer.try = () => ({ code: 1, out: "No such image." });
  await choose(it);
  const wrong = await it.ended();
  assert.equal(wrong.state, "failed");
  assert(!("blocked" in wrong));
  // The computer finds out about it only during the test.
  const problem = "It does not run. Start it.";
  it.computer.try = () => {
    it.state.ways = [folder, { ...box, problem }];
    return { code: 1, out: "It does not run." };
  };
  await it.post("projects/way/test", { repo });
  const blocked = await it.ended();
  assert.equal(blocked.blocked, true);

  // A suggestion that failed for this reason is tried once more, and counts.
  const suggested = { way: "box", settings: { image: "debian:13" } };
  it.sql(
    `UPDATE project_ways SET tried='${JSON.stringify({ ...blocked, suggested })}'`,
  );
  it.state.ways = [folder, box];
  it.computer.disconnect();
  await it.connected();
  it.computer.try = () => ({ code: 0, out: "Fine", agents: [] });
  await it.post("projects/way/test", { repo });
  const passed = await it.ended();
  assert.equal(passed.state, "passed");
  const op = it.computer.ops.findLast((o) => o.op === "try");
  assert.deepEqual(op.choice, suggested);
});

test("a computer that goes away during a test had the problem", async (t) => {
  const it = await setup(t);
  it.computer.try = () => {
    it.computer.disconnect();
    return new Promise(() => {});
  };
  await choose(it);
  const lost = await it.ended();
  assert.deepEqual([lost.state, lost.blocked], ["failed", true]);
});

test("a missing sign-in where the work runs is known afterwards", async (t) => {
  const it = await setup(t);
  it.computer.try = () => ({
    code: 0,
    out: "Fine",
    agents: [{ id: "claude", version: "1", signedIn: true }],
  });
  await choose(it);
  await it.ended();
  it.computer.signedOut = true;
  it.computer.advice = "Sign in there.";
  const reply = await it.post(`projects/${repo}/assistant`, {
    message: "Hello",
  });
  assert.equal(reply.ok, false);
  assert.equal(
    (await reply.json()).error,
    "Claude Code could not finish on Desk (container). Not logged in · Please run /login. Sign in there.",
  );
  const { state, agents } = await it.tried();
  assert.equal(state, "passed");
  assert.deepEqual(agents, [
    { id: "claude", signedOut: true, signedIn: false },
  ]);
});
