// Whose pull requests start automation, for all projects at once.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { found, start } from "./people-fixture.mjs";

const list = (s) =>
  s.developers.map((d) => [
    d.login,
    d.bot,
    d.enabled,
    s.skipped.filter((p) => p.author === d.login && p.reason === "developer")
      .length,
  ]);

test("Developers — only those who are on start automation, and the agent saves who they are in Slack", async (t) => {
  const f = await start(t, { 1: "octo", 2: "mona", 3: "robot[bot]" });
  f.mock.answer = () => found("U10001");
  await f.call("developers", { login: "octo", enabled: true }, 409);
  await f.call("developers/chosen", { only: true });

  // Everybody is added, and nobody's work starts.
  for (const n of [1, 2, 3]) f.push(n, "a" + n);
  let s = await f.until((s) => s.skipped.length === 3);
  assert.deepEqual(list(s), [
    ["mona", 0, 0, 1],
    ["octo", 0, 0, 1],
    ["robot[bot]", 1, 0, 1],
  ]);
  assert.equal(s.chosenDevelopers.length, 1);
  assert.deepEqual(s.runs, []);

  // A newer commit replaces the one that waits. Turning octo on starts it.
  f.push(1, "b1");
  await delay(1500);
  await f.call("developers", { login: "OCTO", enabled: true });
  s = await f.ended("b1");
  assert.equal(s.runs.length, 1);
  assert.deepEqual(list(s)[1], ["octo", 0, 1, 0]);
  assert.deepEqual(
    s.contacts.map((c) => [c.login, c.member]),
    [["octo", "U10001"]],
  );

  // Off again: the next commit waits.
  await f.call("developers", { login: "octo", enabled: false });
  f.push(1, "c1");
  s = await f.until((s) => list(s)[1][3] === 1);
  assert.equal(s.runs.length, 1);

  // Everyone counts again. What waited stays, and the next commit starts.
  await f.call("developers/chosen", { only: false });
  await delay(1500);
  s = await f.until(() => true);
  assert.equal(s.runs.length, 1);
  assert.equal(list(s)[1][3], 1);
  f.push(1, "d1");
  s = await f.ended("d1");
  assert.deepEqual(
    s.skipped.map((p) => p.number),
    [3, 2],
  );
});

test("Skipped pull requests — the first scan lists what is open, and one of them can start for real", async (t) => {
  const f = await start(t, { 1: "octo", 2: "mona", 3: "robot[bot]" });
  f.mock.answer = () => found("U10001");
  const repo = "org/repo";
  const run = (number, status = 200) =>
    f.call(
      "workflow-trials",
      { repo, number, version: 1, key: crypto.randomUUID() },
      status,
    );
  const skipped = (s) => s.skipped.map((p) => [p.number, p.author, p.reason]);
  await f.call("projects", { repo, revision: 1, excluded: ["mona"] });
  // Automation starts again, so everything that is open now was there before.
  await f.call("policy", { repo, watch: false });
  for (const n of [1, 2]) f.push(n, "a" + n);
  await f.call("policy", { repo, watch: true });
  let s = await f.until((s) => s.skipped.length === 2);
  assert.deepEqual(skipped(s), [
    [2, "mona", "author"],
    [1, "octo", "earlier"],
  ]);
  assert.equal(s.skipped[0].title, "Change");
  assert.deepEqual(s.runs, []);

  // Without automation nothing may write, so nothing starts either.
  await f.call("policy", { repo, watch: false });
  await run(1, 409);
  await f.call("policy", { repo, watch: true });

  // The author stays skipped. Only this commit starts, once, and it is real.
  await run(2);
  s = await f.ended("a2");
  assert.equal(s.runs.length, 1);
  assert.equal(s.runs[0].automatic, 1);
  assert.match(f.run(s, "a2").result, /Sent to/);
  assert.deepEqual(skipped(s), [[1, "octo", "earlier"]]);
  f.push(2, "b2");
  s = await f.until((s) => s.skipped.length === 2);
  assert.equal(s.runs.length, 1);

  // A new commit starts by itself, and a closed one leaves the list.
  f.push(1, "b1");
  s = await f.ended("b1");
  assert.deepEqual(skipped(s), [[2, "mona", "author"]]);
  f.close(2);
  await f.until((s) => !s.skipped.length);

  // A server from before this list finds them with its next scan.
  f.push(3, "a3");
  await f.ended("a3");
  f.sql(
    `DELETE FROM automatic WHERE run IN(SELECT id FROM runs WHERE number=3)`,
  );
  s = await f.until((s) => s.skipped.length);
  assert.deepEqual(skipped(s), [[3, "robot[bot]", "earlier"]]);
});
