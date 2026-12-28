// A project's own files name its private package feeds. A person only enters
// the token, and each job gets it.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ADDRESS, setup, VARIABLE } from "./feeds-fixture.mjs";

const repo = "org/repo";
async function ready(t) {
  const it = await setup(t);
  let { api } = it;
  const post = async (path, body, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, it.cookie);
    const text = await res.text();
    assert.equal(res.status, status, path + ": " + text);
    return text && JSON.parse(text);
  };
  const snapshot = async () => {
    const headers = { cookie: it.cookie };
    return (await fetch(api.origin + "/api/v1/snapshot", { headers })).json();
  };
  const wait = async (what, check) => {
    for (let i = 0; i < 200; i++) {
      const value = await check(await snapshot());
      if (value) return value;
      await delay(50);
    }
    const { projects, runs } = await snapshot();
    assert.fail("Stopped: " + what + JSON.stringify([projects, runs]));
  };
  const states = (s) => JSON.parse(s.projects[0].feeds).map((f) => f.state);
  const state = (expected) =>
    wait("state " + expected, (s) => states(s).join() === expected);
  const feed = (more, status) =>
    post("projects/feed", { repo, name: "Acme", ...more }, status);
  /** The server looks at every project when it starts. */
  const again = async () => {
    it.asked.length = 0;
    api = Object.assign(await api.restart(), { computer: it.api.computer });
  };
  await post("projects/setup", { name: "Repo", repo });
  const run = async () => {
    const before = (await snapshot()).runs.length;
    const body = { key: crypto.randomUUID(), repo, number: 1, version: 1 };
    await post("step-trials", { ...body, step: "check", approve: true }, 200);
    return before + 1;
  };
  const step = { id: "check", type: "command", name: "Check" };
  const steps = [{ ...step, instructions: "true" }];
  await post("workflows", {
    repo,
    version: 0,
    flow: { entry: "check", steps },
  });
  const { computer } = it.api;
  computer.check = () => ({
    code: 0,
    out: "{}",
    agents: [],
    ways: [{ id: "folder", name: "Folder", agents: false, fields: [] }],
  });
  computer.disconnect();
  await wait("the computer", (s) => s.computers[0].ways);
  const opened = () => computer.ops.filter((o) => o.op === "open");
  return { it, again, feed, opened, post, run, snapshot, state, wait };
}

test("a feed is found, its token is tried and each job gets it", async (t) => {
  const { it, feed, opened, run, snapshot, state, wait } = await ready(t);
  await state("missing");
  const [found] = JSON.parse((await snapshot()).projects[0].feeds);
  assert.deepEqual([found.name, found.url], ["Acme", ADDRESS]);

  // Without a token the work goes on as before.
  await run();
  await wait("the first job", () => opened().length === 1);
  assert.equal(opened()[0].values, undefined);

  const { error } = await feed({ token: "wrong-token" }, 422);
  assert.match(error, /pkgs\.dev\.azure\.com does not accept this token/);
  await feed({ token: "two words" }, 400);
  await feed({ token: "good-token-1", user: "a:b" }, 400);
  it.down = true;
  await feed({ token: "good-token-1" }, 502);
  it.down = false;
  await feed({ name: "Other", token: "good-token-1" }, 409);
  await state("missing");
  assert.equal((await snapshot()).projects[0].vars, "[]");

  await feed({ token: "good-token-1" });
  await state("ok");
  assert.doesNotMatch(JSON.stringify(await snapshot()), /good-token-1/);
  await run();
  await wait("the second job", () => opened().length === 2);
  assert.deepEqual(opened()[1].values, {
    [VARIABLE]:
      "Username=mergeyard;Password=good-token-1;ValidAuthenticationTypes=Basic",
  });

  await feed({});
  await state("missing");
  assert.equal((await snapshot()).projects[0].vars, "[]");
  await feed({ skip: true });
  await state("skipped");
});

test("work waits for a new token once the feed refuses the saved one", async (t) => {
  const { it, again, feed, opened, run, state, wait } = await ready(t);
  await state("missing");
  await feed({ token: "good-token-1" });
  // A feed that is away says nothing about the token.
  it.down = true;
  await again();
  await wait("a look", () => it.asked.length);
  await delay(300);
  await state("ok");

  it.down = false;
  it.accepts = "good-token-2";
  await again();
  await state("rejected");
  const id = await run();
  const reason = /package feed Acme does not accept its token any more/;
  await wait("the reason", (s) =>
    reason.test(s.runs.find((r) => r.id === id).result ?? ""),
  );
  await wait("the problem", (s) =>
    s.problems.some((p) => reason.test(p.detail)),
  );
  assert.equal(opened().length, 0);
  await feed({ token: "good-token-2" });
  await wait("the job", () => opened().length === 1);
  await wait(
    "no problem",
    (s) => !s.problems.some((p) => reason.test(p.detail)),
  );
});

test("another address never gets the token, and a variable by hand is enough", async (t) => {
  const { it, again, feed, post, snapshot, state, wait } = await ready(t);
  await state("missing");
  await feed({ token: "good-token-1" });
  it.moves("https://elsewhere.example/v3/index.json");
  await again();
  await state("missing");
  assert.deepEqual(it.asked, [["/v3/index.json", undefined]]);
  assert.equal((await snapshot()).projects[0].vars, "[]");

  await post("projects/value", { repo, name: VARIABLE, value: "by hand" });
  await state("");
  await again();
  await delay(300);
  await state("");
  await post("projects/value", { repo, name: VARIABLE });
  it.moves(undefined);
  await again();
  await wait("a look", (s) => s.projects[0].feeds === "[]");
});
