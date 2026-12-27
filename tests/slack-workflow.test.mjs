// A Slack request starts a path of the workflow: Assistant edits it like the
// others, and its steps run for the request. Slack, GitHub and the model are
// local. tests/slack-coder.mjs covers code and its tests on a real VM.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acceptHeld, addAgent } from "./fixture.mjs";
import { channel, repo, workspace } from "./slack-fixture.mjs";

const commit = "c".repeat(40);
const people = {
  channel: "billing",
  ask: { add: ["ada"] },
  approve: { add: ["alan"] },
  reply: true,
};
const names = (graph) => graph.steps.map((s) => s.name);

async function linked(t) {
  const f = await workspace(t, { MERGEYARD_GITHUB_WRITE_TOKEN: "write-token" });
  const { mock, api, call, snap, apply, propose } = f;
  const cookie = f.cookie;
  mock.files = { "export.js": "old" };
  mock.answer = { kind: "definition", text: "Export @team invoices as CSV." };
  await apply(await propose(channel(people)));
  const sql = (q) =>
    execFileSync(
      "sqlite3",
      [api.options.env.MERGEYARD_HOME + "/mergeyard.db", ".timeout 2000", q],
      { encoding: "utf8" },
    ).trim();
  const row = (s) => s.projects.find((p) => p.repo === repo);
  const graph = async () => JSON.parse(row(await snap()).graph);
  const posted = async (text) => {
    for (let i = 0; i < 160; i++) {
      const found = mock.posted.findLast(
        (m) =>
          m.text.includes(text) ||
          m.blocks.some((b) => b.text?.text?.includes(text)),
      );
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
    if (watch) await f.until((s) => row(s).seeded);
  };
  const drafts = () =>
    call("projects/drafts", {
      repo,
      version: 0,
      all: true,
      paths: [],
      branchPush: "off",
    });
  const accept = () =>
    f
      .until((s) => s.runs.some((r) => r.state === "Trial ready"))
      .then((s) => acceptHeld(api, cookie, s.runs));
  return { ...f, sql, row, graph, posted, approve, automation, accept, drafts };
}

test("The Slack path is part of the workflow, and Assistant edits it with the same operations", async (t) => {
  const f = await linked(t);
  const { api, ask, apply, propose, snap, row, graph, until, approve } = f;
  // The channel brings its two steps, before any workflow is saved.
  assert.deepEqual(names(await graph()), ["Define", "Approve"]);
  assert.equal(row(await snap()).workflow, 0);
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
  await f.drafts();
  let plan = await propose(
    {
      kind: "addStep",
      after: "Approve",
      branch: "yes",
      step: {
        id: "code",
        name: "Write code",
        agent: "write",
        instructions: "Build what the definition says",
        actor: "@only",
      },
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
  assert.equal(row(await snap()).workflow, 1);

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
    const res = await ask("Change it", [action], 400);
    assert.match(res.error, reason);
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
  assert.match(JSON.stringify(asked.blocks), /Export ＠team invoices as CSV/);
});

const review = (p) => JSON.parse(p.messages[0].content);
const isReview = (p) => p.messages[0].content.includes('"slackRequest"');

test("Steps after an approved request run for it, and its thread shows every turn", async (t) => {
  const f = await linked(t);
  const { mock, api, call, apply, propose, snap, until, approve, posted } = f;
  const { sql, automation, accept, press } = f;
  await addAgent(api, f.cookie);
  const step = (id, name, agent, more) => ({ id, name, agent, ...more });
  const flow = {
    entry: "",
    slack: "define",
    steps: [
      step("define", "Define", "define", { yes: "ok" }),
      step("ok", "Approve", "approval", {
        instructions: "Build it?",
        yes: "size",
        no: "why",
      }),
      step("size", "Estimate", "read", {
        actor: "@only",
        instructions: "Is it small?",
        publish: true,
        yes: "go",
        no: "go",
      }),
      step("go", "Go on", "approval", {
        instructions: "Start with this size?",
        yes: "who",
      }),
      step("who", "Who asked", "condition", {
        condition: {
          mode: "all",
          rules: [
            { field: "author", op: "contains", value: "ada" },
            { field: "title", op: "startsWith", value: "Export the" },
            { field: "base", op: "equals", value: "main" },
          ],
        },
        yes: "tell",
      }),
      step("tell", "Tell them", "notify", { instructions: "We are on it." }),
      step("why", "Declined", "notify", { instructions: "Not this time." }),
    ],
  };
  await apply(await propose({ kind: "workflow", flow }));
  const define = mock.answer;
  mock.answer = (p) =>
    isReview(p) ? { answer: true, report: "Two hours of work." } : define;

  // Automation is off: the approval counts, and the work waits for a person.
  const first = await approve("100.001");
  assert.match(JSON.stringify(first.blocks), /Build it\?/);
  let s = await until((s) => s.requests[0].work === "Blocked");
  assert.equal(s.requests[0].state, "Approved");
  assert.match(s.problems[0].detail, /automation is off/);
  await posted("could not start");
  assert.equal(s.runs.length, 0);
  await automation(true, true);
  await call("slack/requests/1/retry", { revision: 1 });

  // The first result of a step is held as on every other path.
  await posted("“Estimate” has its first result");
  await accept();
  await posted("Two hours of work.");
  const sent = review(mock.turns.findLast(isReview));
  assert.equal(sent.slackRequest.title, "Export the *invoices* of a month");
  assert.equal(sent.slackRequest.definition, "Export ＠team invoices as CSV.");
  assert.deepEqual(sent.slackRequest.changes, []);
  assert.equal(sent.slackRequest.startedFrom, "main");

  // A later approval is asked in the thread. Only approvers can answer.
  const question = await posted("Start with this size?");
  assert.equal(question.thread_ts, "100.001");
  await press(question, "Approve", "U10001");
  await delay(300);
  assert.equal(
    (await snap()).runs.filter((r) => r.state === "Awaiting approval").length,
    1,
  );
  // The default branch may move on. This work keeps its commit.
  mock.head = "e".repeat(40);
  await press(question, "Approve");
  await posted("“Tell them” has its first result");
  await accept();
  const told = await posted("We are on it.");
  assert.deepEqual([told.channel, told.thread_ts], ["C10001", "100.001"]);
  s = await until((s) => s.runs[0].state === "Done");
  assert.deepEqual(
    s.runs.map((r) => [r.step, r.number, r.sha, r.state]).reverse(),
    [
      ["size", -1, commit, "Done"],
      ["go", -1, commit, "Done"],
      ["who", -1, commit, "Done"],
      ["tell", -1, commit, "Done"],
    ],
  );
  assert.deepEqual([s.requests[0].work, s.requests[0].pull], ["Started", null]);
  for (let i = 0; mock.updated.length < 2 && i < 60; i++) await delay(50);
  assert.match(
    mock.updated.map((m) => m.text).join("\n"),
    /Approved by Alan\. The work starts now[^]*Approved by Alan\./,
  );
  // Another press changes nothing, and every event was told once.
  await press(question, "Decline");
  await delay(700);
  assert.equal(sql("SELECT count(*) FROM approvals"), "1");
  const texts = mock.posted.map((m) => m.text);
  assert.equal(new Set(texts).size, texts.length, JSON.stringify(texts));

  // Decline has a path of its own.
  await approve("200.001", "Decline");
  await posted("“Declined” has its first result");
  await accept();
  await posted("Not this time.");
  // A stopped request starts again from the present commit, once.
  await approve("300.001");
  await until((s) =>
    s.runs.some((r) => r.number === -3 && r.state === "Awaiting approval"),
  );
  const open = (await snap()).runs.find(
    (r) => r.number === -3 && r.step === "go",
  );
  await call("runs/" + open.id + "/cancel", {});
  await posted("was stopped");
  await call("slack/requests/3/retry", { revision: 1 });
  s = await until((s) =>
    s.runs.some(
      (r) =>
        r.id > open.id && r.number === -3 && r.state === "Awaiting approval",
    ),
  );
  assert.equal(s.runs[0].sha, "e".repeat(40));
  await call("slack/requests/3/retry", { revision: 1 }, 409);

  // Turning automation off ends the open work of requests too.
  await automation(false);
  await until((s) =>
    s.runs.every((r) => ["Done", "Superseded", "Cancelled"].includes(r.state)),
  );
});

test("A tested change for a request becomes a draft PR on the starting branch", async (t) => {
  const f = await linked(t);
  const { mock, api, call, snap, until, approve, posted, sql } = f;
  const { automation, drafts } = f;
  const actor = await addAgent(api, f.cookie, ["src/"]);
  const flow = {
    entry: "",
    slack: "define",
    steps: [
      { id: "define", name: "Define", agent: "define", yes: "ok" },
      {
        id: "ok",
        name: "Approve",
        agent: "approval",
        instructions: "Build it?",
        yes: "size",
      },
      { id: "size", name: "Look", agent: "read", actor, yes: "code" },
      {
        id: "code",
        name: "Write",
        agent: "write",
        actor,
        instructions: "Build it",
        startFrom: "release/2",
        yes: "test",
      },
      {
        id: "test",
        name: "Test",
        agent: "command",
        instructions: "npm test",
        yes: "pr",
      },
      { id: "pr", name: "Open PR", agent: "proposal" },
    ],
  };
  await drafts();
  await call("workflows", { repo, version: 0, flow });
  await automation(true, true);
  const define = mock.answer;
  mock.answer = (p) =>
    isReview(p) ? { answer: true, report: "Fine." } : define;
  mock.branches = { "release/2": "f".repeat(40) };
  await approve("100.001");
  await until((s) => s.runs.some((r) => r.state === "Trial ready"));
  assert.equal(sql("SELECT branch FROM starts LIMIT 1"), "release/2");
  assert.equal((await snap()).runs[0].sha, "f".repeat(40));

  // tests/slack-coder.mjs writes and tests the change in a VM. Here the step
  // before has passed its tests and holds the change.
  const source = createHash("sha256").update("old").digest("hex");
  const draft = JSON.stringify([
    { path: "export.js", before: "old", after: "new", source },
  ]);
  const run = sql("SELECT max(id)+1 FROM runs");
  sql(`BEGIN;
    UPDATE runs SET state='Done';
    INSERT INTO runs(id,repo,number,request,sha,state,result) VALUES(${run},'${repo}',-1,'deliver','${"f".repeat(40)}','Awaiting approval','Tests passed. Waiting');
    INSERT INTO automatic SELECT ${run},base,version,publish FROM automatic WHERE run=${run}-1;
    INSERT INTO starts SELECT ${run},branch,sha FROM starts WHERE run=${run}-1;
    INSERT INTO run_scope SELECT ${run},revision,author FROM run_scope WHERE run=${run}-1;
    INSERT INTO drafts VALUES(${run},'${draft}');
    INSERT INTO bindings(run,workflow,parent,step) VALUES(${run},1,${run}-1,'pr');
    COMMIT;`);
  await posted("The change is ready and tested");
  await call("runs/" + run + "/answer", {
    sha: "f".repeat(40),
    yes: true,
    proposal: true,
  });
  await posted(
    "Draft PR #77 is open for review.\nhttps://github.com/org/repo/pull/77",
  );
  const [, pull] = mock.writes.find(([path]) => path === "/pulls");
  assert.deepEqual([pull.base, pull.draft], ["release/2", true]);
  assert.equal(pull.title, "Export the *invoices* of a month");
  assert.match(pull.head, /^mergeyard\/request-1-/);
  // The definition is quoted, and it cannot notify anyone on GitHub.
  assert.match(
    pull.body,
    /^Slack request 1\n\nExport ＠team invoices as CSV\./,
  );
  const [, commits] = mock.writes.find(([path]) => path === "/git/commits");
  assert.deepEqual(commits.parents, ["f".repeat(40)]);
  assert.match(
    commits.message,
    /^Export the \*invoices\*[^]*Slack request 1\n/,
  );
  const s = await until((s) => s.requests[0].pull === 77);
  assert.equal(s.requests[0].work, "Started");
  // It is delivered, so the request cannot build it a second time.
  await call("slack/requests/1/retry", { revision: 1 }, 409);
});
