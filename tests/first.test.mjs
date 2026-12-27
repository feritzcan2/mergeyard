import { commit } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { firstTrial } from "./first-fixture.mjs";

test("P06 P21 — promote the exact held No once, after crash, with no second model call", async (t) => {
  const {
    heads,
    posts,
    calls,
    wait,
    accept,
    snapshot,
    restart,
    updateAgent,
    post,
    repo,
    step,
    gate,
    actor,
  } = await firstTrial(t);
  heads.set(1, "original");
  const held = (await wait((s) => s.runs[0]?.state === "Trial ready")).runs[0];
  assert.equal(held.trialAnswer, 0);
  assert.equal(held.answer, null);
  assert.equal(held.canPublish, 1);
  assert.equal(held.result, "Evidence 1");
  assert.match(
    calls[0].system,
    /Success criteria: The task requirements above are satisfied/,
  );
  assert.doesNotMatch(calls[0].system, /No concrete bugs/);
  assert.equal(await accept(held, "different"), 409);
  assert.equal(
    await post("runs/" + held.id + "/answer", { sha: held.sha, yes: true }),
    409,
  );
  await restart();
  assert.deepEqual((await snapshot()).runs, [held]);
  assert.equal(posts.length, 0);
  assert.deepEqual(
    (await Promise.all([accept(held), accept(held)])).sort(),
    [204, 409],
  );
  const s = await wait((s) => s.runs.length === 2);
  assert.equal(s.runs.length, 2);
  assert.equal(s.runs[0].parent, held.id);
  assert.equal(s.runs[0].state, "Awaiting approval");
  assert.equal(s.runs[1].answer, 0);
  // The agent posts its review itself, before anyone accepts the result.
  assert.match(calls[0].system, /Post your report as one review on pull/);
  assert.equal(calls.length, 1);
  // Neither a name nor answer labels change what was accepted.
  const labels = { yes: "Safe", no: "Unsafe" };
  const renamed = { ...step, name: "Renamed", labels, no: null, yes: gate.id };
  for (const steps of [
    [{ ...renamed, labels: { yes: "Same", no: "Same" } }, gate],
    [{ ...renamed, labels: { yes: " ", no: "No" } }, gate],
    [{ ...renamed, labels: { yes: "x".repeat(25), no: "No" } }, gate],
    [renamed, { ...gate, labels }],
  ])
    assert.equal(
      await post("workflows", {
        repo,
        version: 1,
        flow: { entry: step.id, steps },
      }),
      400,
    );
  assert.equal(
    await post("workflows", {
      repo,
      version: 1,
      flow: { entry: step.id, steps: [renamed, gate] },
    }),
    204,
  );
  heads.set(1, "label");
  await wait(
    (s) => s.runs[0]?.sha === commit("label") && s.runs[0].state === "Done",
  );
  assert.deepEqual((await snapshot()).runs[0].labels, labels);
  assert.equal(calls.length, 2);
  assert.equal(
    await updateAgent({
      id: actor,
      version: 1,
      name: "Team",
      agent: {
        model: "fixture",
        expertise: "Different expertise",
      },
    }),
    204,
  );
  heads.set(1, "expertise");
  const next = (
    await wait(
      (s) =>
        s.runs[0].sha === commit("expertise") &&
        s.runs[0].state === "Trial ready",
    )
  ).runs[0];
  assert.notEqual(next.trialKey, held.trialKey);
  assert.equal(calls.length, 3);
  assert.equal(await post("runs/" + next.id + "/cancel", {}), 204);
  assert.equal(await accept(next), 409);
  assert.equal(
    await post("step-trials", {
      repo,
      version: 3,
      step: step.id,
      number: 1,
      key: "manual-trial",
      approve: true,
    }),
    200,
  );
  const manual = (
    await wait((s) => !s.runs[0].automatic && s.runs[0].state === "Done")
  ).runs[0];
  assert.equal(await accept(manual), 409);
  assert.equal(calls.length, 4);
});

test("P06 P09 — a superseded first trial cannot grant permission for the new head", async (t) => {
  const { heads, posts, calls, wait, accept, post, repo } = await firstTrial(t);
  heads.set(8, "one");
  const a = (await wait((s) => s.runs[0]?.state === "Trial ready")).runs[0];
  heads.set(8, "two");
  assert.equal(await accept(a), 409);
  const s = await wait(
    (s) =>
      s.runs[0]?.sha === commit("two") && s.runs[0].state === "Trial ready",
  );
  assert.equal(s.runs[1].state, "Superseded");
  assert.equal(s.runs[0].trialKey, a.trialKey);
  assert.equal(posts.length, 0);
  assert.equal(await post("policy", { repo, watch: false }), 204);
  assert.equal(await accept(s.runs[0]), 409);
  assert.equal(posts.length, 0);
  assert.equal(calls.length, 2);
});

test("P21 — a matching in-flight calculation may reuse the approval, a closed PR cannot", async (t) => {
  let resume;
  const { heads, calls, wait, accept } = await firstTrial(t, async (n) => {
    if (n === 2)
      await new Promise((resolve) => {
        resume = resolve;
      });
  });
  t.after(() => resume?.());
  heads.set(1, "a");
  heads.set(2, "b");
  const held = (
    await wait((s) => resume && s.runs.some((r) => r.state === "Trial ready"))
  ).runs.find((r) => r.state === "Trial ready");
  assert.equal(await accept(held), 204);
  resume();
  const after = await wait(
    (s) => s.runs.filter((r) => r.state === "Awaiting approval").length === 2,
  );
  assert.equal(
    after.runs.filter((r) => r.state === "Awaiting approval").length,
    2,
  );
  assert.equal(calls.length, 2);
  heads.clear();
  await wait(
    (s) =>
      s.runs.filter(
        (r) => r.state === "Superseded" && /no longer open/.test(r.result),
      ).length === 2,
  );
});

test("always accept covers changed settings and new steps until it is turned off", async (t) => {
  const { heads, calls, wait, snapshot, post, repo, step, gate, sql } =
    await firstTrial(t);
  const always = async () => (await snapshot()).projects[0].alwaysAccept;
  const save = (version, instructions) =>
    post("workflows", {
      repo,
      version,
      flow: { entry: step.id, steps: [{ ...step, instructions }, gate] },
    });
  const settled = (name, state) =>
    wait((s) => s.runs[0]?.sha === commit(name) && s.runs[0].state === state);
  heads.set(1, "one");
  const held = (await settled("one", "Trial ready")).runs[0];
  assert.equal(await always(), 0);
  // An acceptance that fails grants nothing.
  const accept = (sha) =>
    post("runs/" + held.id + "/accept-trial", { sha, always: true });
  assert.equal(await accept("different"), 409);
  assert.equal(await always(), 0);
  assert.equal(await accept(held.sha), 204);
  await settled("one", "Awaiting approval");
  assert.equal(await always(), 1);

  assert.equal(await save(1, "Something new"), 204);
  heads.set(1, "two");
  await settled("two", "Awaiting approval");
  assert.equal(calls.length, 2);
  assert.equal(sql("select count(*) from first_trials"), "1");

  const choose = (body) => post("projects/first-results", body);
  assert.equal(await choose({ repo: "org/unknown", always: true }), 409);
  assert.equal(await choose({ repo, always: false }), 204);
  assert.equal(await always(), 0);
  assert.equal(await save(2, "Something else"), 204);
  heads.set(1, "three");
  await settled("three", "Trial ready");
  // Turning it on in the settings leaves the waiting result to a person.
  assert.equal(await choose({ repo, always: true }), 204);
  assert.equal((await snapshot()).runs[0].state, "Trial ready");
});

test("always approve covers one approval step until its question changes", async (t) => {
  const { heads, wait, snapshot, post, repo, step, gate, accept } =
    await firstTrial(t);
  const ask = (id, more) => ({ ...gate, id, name: id, ...more });
  const save = (version, question) =>
    post("workflows", {
      repo,
      version,
      flow: {
        entry: step.id,
        steps: [
          { ...step, no: "fork" },
          {
            id: "fork",
            name: "Both",
            type: "parallel",
            branches: ["a", "b"],
            join: "last",
          },
          ask("a"),
          ask("b", { instructions: question }),
          ask("last"),
        ],
      },
    });
  // The steps that wait for a person at a commit.
  const waiting = async (name, expected) => {
    const s = await wait(
      (s) =>
        s.runs
          .filter(
            (r) => r.sha === commit(name) && r.state === "Awaiting approval",
          )
          .map((r) => r.step)
          .sort()
          .join() === expected.join(),
    );
    return s.runs.filter(
      (r) => r.sha === commit(name) && r.state === "Awaiting approval",
    );
  };
  const answer = (run, more) =>
    post("runs/" + run.id + "/answer", { sha: run.sha, yes: true, ...more });
  const always = async () =>
    JSON.parse((await snapshot()).projects[0].alwaysApprove).sort();
  assert.equal(await save(1, "Is b fine?"), 204);
  heads.set(1, "one");
  const held = (await wait((s) => s.runs[0]?.state === "Trial ready")).runs[0];
  assert.equal(await accept(held), 204);
  for (const run of await waiting("one", ["a", "b"]))
    assert.equal(await answer(run, { always: true }), 204);
  const [last] = await waiting("one", ["last"]);
  // Declining never turns it on.
  assert.equal(await answer(last, { yes: false, always: true }), 204);
  assert.deepEqual(await always(), ["a", "b"]);

  // Both branches finish at once, and their join starts exactly once.
  heads.set(1, "two");
  await waiting("two", ["last"]);
  const runs = (await snapshot()).runs.filter((r) => r.sha === commit("two"));
  assert.equal(runs.length, 5);
  const a = runs.find((r) => r.step === "a");
  assert.deepEqual([a.state, a.answer], ["Done", 1]);
  assert.match(a.result, /Always approved/);

  assert.equal(await save(2, "Is b still fine?"), 204);
  assert.deepEqual(await always(), ["a"]);
  heads.set(1, "three");
  await waiting("three", ["b"]);
  assert.equal(await post("projects/ask-again", { repo, step: "a" }), 204);
  assert.deepEqual(await always(), []);
  heads.set(1, "four");
  await waiting("four", ["a", "b"]);
});
