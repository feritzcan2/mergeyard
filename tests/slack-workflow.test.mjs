// A Slack request starts a path of the workflow: Assistant edits it like the
// others, and its steps run for the request. Slack, GitHub and the model are
// local. tests/slack-coder.mjs covers code and its tests on a real VM.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acceptHeld, addAgent } from "./fixture.mjs";
import { change, channel, project, repo } from "./slack-fixture.mjs";

const commit = "c".repeat(40);
const people = {
  channel: "billing",
  ask: { add: ["ada"] },
  approve: { add: ["alan"] },
  reply: true,
};
const names = (graph) => graph.steps.map((s) => s.name);

async function linked(t) {
  const f = await project(t, { MERGEYARD_GITHUB_WRITE_TOKEN: "write-token" });
  const { mock, api, call, snap, apply, propose } = f;
  const cookie = f.cookie;
  mock.files = { "src/export.js": "old" };
  mock.answer = { kind: "definition", text: "Export @team invoices as CSV." };
  await apply(await propose(channel(people)));
  const sql = (q) =>
    execFileSync(
      "sqlite3",
      [api.options.env.MERGEYARD_HOME + "/mergeyard.db", ".timeout 2000", q],
      { encoding: "utf8" },
    ).trim();
  const graph = async () => JSON.parse((await snap()).projects[0].graph);
  const posted = async (text) => {
    for (let i = 0; i < 160; i++) {
      const found = mock.posted.findLast((m) => m.text.includes(text));
      if (found) return found;
      await delay(50);
    }
    assert.fail(
      text +
        " not in " +
        JSON.stringify(mock.posted.map((m) => m.text)) +
        sql("SELECT id,state,result FROM runs") +
        sql("SELECT * FROM request_work") +
        sql("SELECT code,detail FROM problems"),
    );
  };
  // Asks for work and gives the approval under its definition.
  const approve = async (ts, name = "Approve") => {
    const before = mock.posted.length;
    await f.say(ts, "Export the *invoices* of a month");
    for (let i = 0; mock.posted.length === before && i < 100; i++)
      await delay(50);
    const message = mock.posted.at(-1);
    await f.press(message, name);
    return message;
  };
  const automation = async (watch, publish = false) => {
    await call("policy", { repo, watch, publish });
    if (watch) await f.until((s) => s.projects[0].seeded);
  };
  const accept = () =>
    f.until((s) => s.runs.some((r) => r.state === "Trial ready")).then((s) =>
      acceptHeld(api, cookie, s.runs),
    );
  return { ...f, sql, graph, posted, approve, automation, accept };
}

test("The Slack path is part of the workflow, and Assistant edits it with the same operations", async (t) => {
  const f = await linked(t);
  const { api, ask, apply, propose, snap, graph, until, approve } = f;
  // The channel brings its two steps, before any workflow is saved.
  assert.deepEqual(names(await graph()), ["Define", "Approve"]);
  assert.equal((await snap()).projects[0].workflow, 0);
  await ask("What happens here?", []);
  const map = JSON.stringify(f.data());
  assert.match(map, /"slack":"define"/);
  assert.match(map, /"agent":"define"/);

  // Without steps behind it, an approval ends the request as before.
  await approve("100.001");
  await until((s) => s.requests[0].state === "Approved");
  await delay(700);
  assert.equal(f.sql("SELECT count(*) FROM request_work"), "0");
  assert.equal(f.sql("SELECT count(*) FROM request_notes"), "0");

  // The sentence of the operator: write the code, test it and open a PR.
  await addAgent(api, f.cookie, ["src/"]);
  let plan = await propose(
    {
      kind: "addStep",
      after: "Approve",
      branch: "yes",
      step: { id: "code", name: "Write code", agent: "write", actor: "@only" },
    },
    {
      kind: "addStep",
      after: "Write code",
      branch: "yes",
      step: {
        id: "test",
        name: "Test",
        agent: "command",
        instructions: "npm test",
      },
    },
    {
      kind: "addStep",
      after: "Test",
      branch: "yes",
      step: { id: "pr", name: "Open PR", agent: "proposal" },
    },
  );
  let warnings = plan.impact.warnings.join("\n");
  assert.match(
    warnings,
    /“Write code” starts once the definition of a Slack request is approved/,
  );
  assert.doesNotMatch(warnings, /Nobody approves/);
  assert.deepEqual(
    plan.impact.projects[0].steps.filter((s) => s.startsWith("Approve")),
    ["Approve", "Approve · Yes: End → Write code"],
  );
  await apply(plan);
  let now = await graph();
  assert.deepEqual(names(now).toSorted(), [
    "Approve",
    "Define",
    "Open PR",
    "Test",
    "Write code",
  ]);
  assert.equal((await snap()).projects[0].workflow, 1);

  // Steps go between Define and the approval as well. A later approval is a
  // separate step, so the first work would start for everyone who can ask.
  plan = await propose({
    kind: "addStep",
    after: "Define",
    branch: "yes",
    step: { id: "size", name: "Estimate", agent: "read", actor: "@only" },
  });
  warnings = plan.impact.warnings.join("\n");
  assert.match(warnings, /Everyone who can ask in the channel can start/);
  assert.match(warnings, /“Estimate” starts once/);
  // Names and questions change like those of any step.
  await apply(
    await propose(
      { kind: "step", name: "Define", fields: { name: "Clarify" } },
      {
        kind: "step",
        name: "Approve",
        fields: { instructions: "Build this now?" },
      },
    ),
  );
  now = await graph();
  assert.deepEqual(names(now).slice(-5).includes("Clarify"), true);

  // What a request cannot do is explained, and nothing is saved.
  for (const [action, reason] of [
    [
      { kind: "removeStep", name: "Clarify", keep: "yes" },
      /Every Slack request starts with “Clarify”/,
    ],
    [
      { kind: "step", name: "Open PR", fields: { pushToBranch: true } },
      /no pull request branch/,
    ],
    [
      { kind: "step", name: "Clarify", fields: { instructions: "Be brief" } },
      /takes its instructions, model and code access from the Slack channel/,
    ],
    [
      { kind: "step", name: "Write code", fields: { inputs: ["Approve"] } },
      /./,
    ],
    [{ kind: "trigger", entry: "Clarify" }, /only starts Slack requests/],
  ]) {
    const res = await ask("Change it", [action], undefined);
    assert.equal(res.preview, undefined, JSON.stringify(action));
    assert.match(res.reply ?? "", reason);
  }
  // Pull requests get a path of their own and share nothing by accident.
  await apply(
    await propose(
      {
        kind: "newStep",
        step: { id: "review", name: "Review", agent: "read", actor: "@only" },
      },
      { kind: "trigger", entry: "Review" },
    ),
  );
  now = await graph();
  assert.deepEqual([now.entry, now.slack], ["review", "define"]);

  // The question of the approval is asked in Slack with the next definition.
  await f.say("200.001", "Export credit notes");
  const asked = await f.posted("Build this now?");
  assert.match(JSON.stringify(asked.blocks), /Export @team invoices as CSV/);
});
