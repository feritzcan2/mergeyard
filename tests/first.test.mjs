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
  assert.equal(held.delivery, null);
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
  const s = await wait((s) => s.runs.at(-1)?.delivery === "Published");
  assert.equal(s.runs.length, 2);
  assert.equal(s.runs[0].parent, held.id);
  assert.equal(s.runs[0].state, "Awaiting approval");
  assert.equal(s.runs[1].answer, 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].commit_id, held.sha);
  assert.match(posts[0].body, /Evidence 1/);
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
    (s) =>
      s.runs[0]?.sha === commit("label") && s.runs[0].delivery === "Published",
  );
  assert.deepEqual((await snapshot()).runs[0].labels, labels);
  assert.equal(calls.length, 2);
  assert.equal(posts.length, 2);
  assert.equal(
    await updateAgent({
      id: actor,
      version: 1,
      name: "Team",
      agent: {
        model: "fixture",
        expertise: "Different expertise",
        draftPaths: [],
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
  assert.equal(posts.length, 2);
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
  assert.equal(posts.length, 2);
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
  assert.equal(
    await post("policy", { repo, watch: false, publish: false }),
    204,
  );
  assert.equal(await accept(s.runs[0]), 409);
  assert.equal(posts.length, 0);
  assert.equal(calls.length, 2);
});

test("P21 — a matching in-flight calculation may reuse the approval, a closed PR cannot", async (t) => {
  let resume;
  const { heads, posts, calls, wait, accept } = await firstTrial(
    t,
    async (n) => {
      if (n === 2)
        await new Promise((resolve) => {
          resume = resolve;
        });
    },
  );
  t.after(() => resume?.());
  heads.set(1, "a");
  heads.set(2, "b");
  const held = (
    await wait((s) => resume && s.runs.some((r) => r.state === "Trial ready"))
  ).runs.find((r) => r.state === "Trial ready");
  assert.equal(await accept(held), 204);
  resume();
  const after = await wait(
    (s) => s.runs.filter((r) => r.delivery === "Published").length === 2,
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
  assert.equal(posts.length, 2);
});
