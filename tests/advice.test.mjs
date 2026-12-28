// Assistant looks at a step that took long once it has ended, and suggests
// what would make the next runs faster.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const repo = "org/shop";
const step = {
  id: "unit",
  name: "Unit tests",
  type: "command",
  instructions: "npm test || exit 10",
};
const title = "Run the tests in UTC";
const text = "Twelve tests failed again. Add `TZ=UTC` in front of `npm test`.";
const looks = (payload) => payload.system.includes("has just ended after");

async function project(t, answer) {
  const api = await assistantServer(t, undefined, (payload) =>
    looks(payload) ? answer(payload) : undefined,
  );
  await api.call("projects", { repo });
  const flow = { entry: step.id, steps: [step] };
  await api.call("workflows", { repo, version: 0, flow });
  /** A run of the step that ended after so many seconds of work. */
  const run = (id, worked, version = 1) =>
    api.sql(`BEGIN;
      INSERT INTO runs(id,repo,number,request,sha,title,state,result,updated)
        VALUES(${id},'${repo}',${id},'r${id}','${"a".repeat(40)}','Round prices','Done','Passed',unixepoch());
      INSERT INTO bindings(run,workflow,step,answer) VALUES(${id},${version},'unit',1);
      INSERT OR REPLACE INTO run_work(run,worked) VALUES(${id},${worked});
      COMMIT;`);
  const ended = async (id) => {
    for (let i = 0; i < 400; i++) {
      const state = api.sql(`SELECT state FROM advice WHERE run=${id}`);
      if (state && state !== "Looking") return state;
      await delay(25);
    }
    assert.fail("Nobody looked at run " + id);
  };
  const open = async () =>
    (await api.snapshot()).problems.filter((p) => p.code === "advice-unit");
  return { ...api, run, ended, open, asked: () => api.requests.filter(looks) };
}

test("a long run brings a suggestion that a person can ask for", async (t) => {
  const api = await project(t, () => ({
    use: [
      ["read", { view: "run" }],
      ["read", { view: "step", name: "unit" }],
      ["read", { view: "agents" }],
      ["suggest", { title: "Two\nlines", text }],
      ["suggest", { title, text: text + " Not private-github-key." }],
    ],
  }));
  api.run(1, 599);
  api.run(2, 1500);
  assert.equal(await api.ended(2), "Looked");
  assert.equal(api.sql("SELECT group_concat(run) FROM advice"), "2");

  const [asked] = api.asked();
  assert.deepEqual(JSON.parse(asked.messages[0].content), {
    project: repo,
    run: 2,
    step: "unit",
    workedMinutes: 25,
  });
  // It can only read and suggest, and nothing beyond the project.
  assert.deepEqual(
    api.computer.tools.map((tool) => tool.name),
    ["read", "suggest"],
  );
  const [run, bound, agents, refused, kept] = api.computer.used;
  assert.equal(JSON.parse(run.text).id, 2);
  assert.match(bound.text, /npm test/);
  assert.ok(agents.failed);
  assert.ok(refused.failed);
  assert.ok(!kept.failed);

  const [problem] = await api.open();
  assert.equal(problem.run, 2);
  assert.match(problem.detail, /^Run the tests in UTC\n\nTwelve tests/);
  assert.doesNotMatch(problem.detail, /private-github-key/);
  const shown = (await api.snapshot()).runs.find((r) => r.id === 2);
  assert.equal(shown.advice, problem.detail);

  // The conversation about the run knows the suggestion.
  const message = "Prepare the change that you suggested for this run.";
  let seen;
  api.responses.set(message, () => {
    const data = assistantData(api.requests.at(-1));
    if (!data.results?.length) return { reads: [{ view: "run" }] };
    seen = data.results[0].data;
    return {
      reply: "Here it is.",
      action: {
        kind: "step",
        name: "unit",
        fields: { instructions: "TZ=UTC npm test || exit 10" },
      },
    };
  });
  const { preview } = await api.call(
    `projects/${repo}/assistant`,
    { message, run: 2 },
    200,
  );
  assert.equal(seen.suggestion, problem.detail);
  // Nothing changes before the person saves it. Then the suggestion is done.
  assert.equal((await api.open()).length, 1);
  await api.apply(preview);
  assert.deepEqual(await api.open(), []);
});

test("a step that did not change gets one look, also without a finding", async (t) => {
  const api = await project(t, () => ({ use: [["read", { view: "runs" }]] }));
  api.run(1, 700);
  assert.equal(await api.ended(1), "Looked");
  api.run(2, 700);
  assert.equal(await api.ended(2), "Skipped");
  assert.equal(api.asked().length, 1);
  assert.deepEqual(await api.open(), []);
  assert.equal((await api.snapshot()).runs[0].advice, null);
});

test("a look that fails leaves no trace, and the next long run gets one", async (t) => {
  const api = await project(t, () => 503);
  api.run(1, 700);
  assert.equal(await api.ended(1), "Skipped");
  assert.deepEqual(await api.open(), []);
  api.run(2, 700);
  await api.ended(2);
  assert.equal(api.asked().length, 2);
});
