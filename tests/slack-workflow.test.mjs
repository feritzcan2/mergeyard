// A Slack request starts a path of the workflow: Assistant edits it like the
// others, and its steps run for the request. Slack, GitHub and the model are
// local. tests/computers.test.mjs covers real programs.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acceptHeld, addAgent } from "./fixture.mjs";
import { channel, repo, said, workspace } from "./slack-fixture.mjs";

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
          m.blocks.some(
            (b, i) => b.type === "rich_text" && said(m, i).includes(text),
          ),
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
    // Slack has the message a moment before MergeYard knows that. A person is
    // not that fast.
    await f.until((s) =>
      s.requests.some(
        (r) => r.thread === ts && r.state === "Awaiting approval",
      ),
    );
    await f.press(message, name);
    return message;
  };
  const automation = async (watch) => {
    await call("policy", { repo, watch });
    if (watch) await f.until((s) => row(s).seeded);
  };
  const accept = () =>
    f
      .until((s) => s.runs.some((r) => r.state === "Trial ready"))
      .then((s) => acceptHeld(api, cookie, s.runs));
  return { ...f, sql, row, graph, posted, approve, automation, accept };
}

test("The Slack path is part of the workflow, and Assistant edits it with the same operations", async (t) => {
  const f = await linked(t);
  const { api, ask, apply, propose, snap, row, graph, until, approve } = f;
  // The channel brings its two steps, before any workflow is saved.
  assert.deepEqual(names(await graph()), ["Define", "Approve"]);
  assert.equal(row(await snap()).workflow, 0);
  await ask("What happens here?", []);
  const map = JSON.stringify(f.data());
  assert.match(map, /"entry":"define","id":"slack","on":"slack"/);
  assert.match(map, /"type":"define"/);

  // Without steps behind it, an approval ends the request as before.
  await approve("100.001");
  await until((s) => s.requests[0].state === "Approved");
  await delay(700);
  assert.equal(f.sql("SELECT count(*) FROM request_work"), "0");
  assert.equal(f.sql("SELECT count(*) FROM request_notes"), "0");

  // The sentence of the operator: write the code, test it and open a PR.
  await addAgent(api, f.cookie);
  // "Open a dev PR" names no branch. A guess goes back to the agent.
  const guess = {
    id: "code",
    name: "Write code",
    type: "write",
    instructions: "Build what the definition says",
    actor: "@only",
    startFrom: "dev",
  };
  const { error } = await ask(
    "After the approval an agent opens a dev PR",
    [{ kind: "addStep", after: "Approve", branch: "yes", step: guess }],
    400,
  );
  assert.match(error, /no branch “dev”\. Its default branch is “main”/);
  let plan = await propose(
    {
      kind: "addStep",
      after: "Approve",
      branch: "yes",
      step: {
        id: "code",
        name: "Write code",
        type: "write",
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
        type: "command",
        instructions: "npm test",
      },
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
    step: { id: "size", name: "Estimate", type: "read", actor: "@only" },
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
      { kind: "step", name: "Write code", fields: { pushToBranch: true } },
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
        step: { id: "review", name: "Review", type: "read", actor: "@only" },
      },
      { kind: "trigger", entry: "Review" },
    ),
  );
  now = await graph();
  assert.deepEqual(
    [now.entry, now.triggers],
    ["review", [{ on: "slack", id: "slack", entry: "define" }]],
  );

  // The question of the approval is asked in Slack with the next definition.
  await f.say("200.001", "Export credit notes");
  const asked = await f.posted("Build this now?");
  assert.match(JSON.stringify(asked.blocks), /Export ＠team invoices as CSV/);
});

test("Linking a channel adds its trigger and steps to a saved workflow once", async (t) => {
  const f = await workspace(t);
  const { call, snap } = f;
  const confirm = { id: "define", name: "Confirm", type: "approval" };
  confirm.instructions = "Go on?";
  const flow = { entry: "define", steps: [confirm] };
  await call("workflows", { repo, version: 0, flow });
  const project = async () =>
    (await snap()).projects.find((p) => p.repo === repo);
  const plan = await f.propose(channel(people));
  assert.match(
    JSON.stringify(plan.impact),
    /gets a Slack trigger with two steps, Define and Approve/,
  );
  await f.apply(plan);
  const linked = await project();
  assert.equal(linked.workflow, 2);
  const graph = JSON.parse(linked.graph);
  assert.equal(graph.entry, "define");
  assert.deepEqual(graph.triggers, [
    { on: "slack", id: "slack", entry: "define-2" },
  ]);
  assert.deepEqual(names(graph), ["Confirm", "Define", "Approve"]);

  // The steps are ordinary ones now, with or without the channel.
  await f.apply(await f.propose(channel({ ...people, reply: false })));
  await f.apply(
    await f.propose({
      kind: "project",
      operation: { type: "removeSlackChannel", channel: "billing" },
    }),
  );
  assert.equal((await project()).workflow, 2);
  await f.apply(await f.propose({ kind: "removeTrigger", id: "slack" }));
  assert.deepEqual(names(JSON.parse((await project()).graph)), ["Confirm"]);
});

const review = (p) => JSON.parse(p.messages[0].content);
const isReview = (p) => p.messages[0].content.includes('"slackRequest"');

test("A request keeps what its agent did for every message", async (t) => {
  const f = await linked(t);
  const { mock, api, call, say, snap, until } = f;
  const show = async (id, status = 200, cookie = f.cookie) => {
    const res = await fetch(api.origin + "/api/v1/slack/requests/" + id, {
      headers: { cookie },
    });
    assert.equal(res.status, status);
    return status === 200 ? res.json() : undefined;
  };
  const use = (id, name, input) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
  const done = (id, content, is_error = false) => ({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: id, content, is_error }],
    },
  });
  api.computer.events = (turn, key) => [
    { type: "system", subtype: "init", cwd: `/home/x/${key}/source` },
    {
      type: "assistant",
      message: { content: [{ type: "text", text: "I look at the export." }] },
    },
    use("1", "Read", { file_path: `/home/x/${key}/source/export.js` }),
    done("1", [{ type: "text", text: "old" }]),
    use("2", "Bash", { command: "false" }),
    done("2", "Exit code 1", true),
    use("3", "mcp__mergeyard__reply", { kind: "question" }),
  ];
  mock.answer = { kind: "question", text: "Which month?" };
  await say("100.001", "Export invoices");
  await until((s) => s.requests[0]?.state === "Waiting for reply");
  let seen = await show(1);
  assert.deepEqual(
    seen.steps.map((s) => [s.revision, s.kind, s.title, s.body, s.ok]),
    [
      [1, "tool", "Get the latest code on Desk", "", true],
      [1, "note", "I look at the export.", "", true],
      [1, "tool", "Read export.js", "old", true],
      [1, "command", "false", "Exit code 1", false],
      [1, "tool", "reply", null, null],
    ],
  );
  assert.match(seen.system, /as the agent of that channel/);
  assert(seen.system.endsWith(seen.instructions));

  // The next message adds a turn. The first one stays as it was.
  api.computer.events = () => [use("4", "Grep", { pattern: "month" })];
  mock.model = { status: 401 };
  api.computer.advice = "Sign in with github-token.";
  await say("100.002", "Last month", { thread_ts: "100.001" });
  const stopped = await until(
    (s) => s.requests[0].state === "Blocked" && s.requests[0],
  );
  assert.match(
    JSON.stringify(stopped),
    /API Error: 401\. Sign in with \[redacted\]\./,
  );
  assert.deepEqual(
    (await show(1)).steps.map((s) => s.revision),
    [1, 1, 1, 1, 1, 2, 2],
  );
  // A retry replaces only the steps of its own message.
  mock.model = undefined;
  mock.answer = { kind: "definition", text: "Export last month." };
  await call("slack/requests/1/retry", { revision: 2 });
  await until((s) => s.requests[0].state === "Awaiting approval");
  seen = await show(1);
  assert.deepEqual(
    seen.steps.map((s) => s.revision),
    [1, 1, 1, 1, 1, 2, 2],
  );
  assert.deepEqual(
    seen.messages.map((m) => [m.author, m.ts, m.body.replace(/<.*> /, "")]),
    [
      ["U10001", "100.001", "Export invoices"],
      ["U10001", "100.002", "Last month"],
    ],
  );
  assert.deepEqual(
    seen.replies.map((r) => [r.revision, r.kind, r.body]),
    [
      [1, "question", "Which month?"],
      [2, "definition", "Export last month."],
    ],
  );
  // The steps stay out of what every page loads.
  assert(!JSON.stringify(await snap()).includes("I look at the export."));
  await show(99, 404);
  await show(1, 401, "");
});

test("Steps after an approved request run for it, and its thread shows every turn", async (t) => {
  const f = await linked(t);
  const { mock, api, call, apply, propose, snap, until, approve, posted } = f;
  const { sql, automation, accept, press } = f;
  await addAgent(api, f.cookie);
  const step = (id, name, type, more) => ({ id, name, type, ...more });
  const flow = {
    entry: "",
    triggers: [{ on: "slack", id: "slack", entry: "define" }],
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
      step("tell", "Tell them", "notify", {
        instructions: "We are on it.",
        inputs: ["size"],
      }),
      step("why", "Declined", "notify", { instructions: "Not this time." }),
    ],
  };
  // The project chose to stay manual, so its first workflow starts nothing.
  await automation(false);
  await apply(await propose({ kind: "workflow", flow }));
  const define = mock.answer;
  mock.answer = (p) =>
    isReview(p)
      ? {
          answer: true,
          report: "Two hours of work.",
          message: "It is <small>.",
        }
      : define;

  // Automation is off: the approval counts, and the work waits for a person.
  const first = await approve("100.001");
  assert.match(JSON.stringify(first.blocks), /Build it\?/);
  let s = await until((s) => s.requests[0].work === "Blocked");
  assert.equal(s.requests[0].state, "Approved");
  assert.match(s.problems[0].detail, /automation is off/);
  await posted("could not start");
  assert.equal(s.runs.length, 0);
  await automation(true);
  await call("slack/requests/1/retry", { revision: 1 });

  // The first result of a step is held as on every other path.
  await posted("“Estimate” has its first result");
  await accept();
  await posted("Two hours of work.");
  const sent = review(mock.turns.findLast(isReview));
  assert.equal(sent.slackRequest.title, "Export the *invoices* of a month");
  assert.equal(sent.slackRequest.definition, "Export ＠team invoices as CSV.");
  assert.equal(sent.slackRequest.startedFrom, "main");
  // The conversation is there to look up, and not in the prompt.
  assert.equal(sent.slackRequest.threadFile, "slack-thread.txt");
  const thread = api.computer.ops.find((o) => o.name === "slack-thread.txt");
  assert.match(thread.text, /Export the \*invoices\* of a month/);
  // The start named the default branch. The workflow page shows that name
  // for steps that start there.
  assert.deepEqual(
    (await snap()).projects.map((p) => [p.repo, p.branch]),
    [
      ["org/other", null],
      ["org/repo", "main"],
    ],
  );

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
  assert.match(JSON.stringify(told.blocks), /on it\.\\n\\nIt is <small>\./);
  assert.match(told.text, /It is &lt;small&gt;\./);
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

test("A request says which repository MergeYard cannot read, and starts once it can", async (t) => {
  const f = await linked(t);
  const { mock, api, call, until, approve, automation, posted } = f;
  const actor = await addAgent(api, f.cookie);
  const flow = {
    entry: "",
    triggers: [{ on: "slack", id: "slack", entry: "define" }],
    steps: [
      { id: "define", name: "Define", type: "define", yes: "ok" },
      {
        id: "ok",
        name: "Approve",
        type: "approval",
        instructions: "Build it?\nIt takes a day.",
        yes: "look",
      },
      {
        id: "look",
        name: "Look",
        type: "write",
        actor,
        instructions: "Build it",
        startFrom: "dev",
      },
    ],
  };
  await call("workflows", { repo, version: 0, flow });
  await automation(true);
  // The thread keeps the lines that the agent wrote.
  const text = "Export\n\nDone when\n1. A file exists\n2. *It* has <rows>";
  mock.answer = { kind: "definition", text };
  mock.other = (req, res) => {
    if (!req.url.startsWith("/repos/")) return false;
    res.writeHead(404).end("{}");
    return true;
  };
  const message = await approve("100.001");
  assert.equal(said(message), text.replace("<rows>", "‹rows›"));
  assert.equal(said(message, 1), "Build it?\nIt takes a day.");
  const s = await until((s) => s.requests[0].work === "Blocked");
  assert.match(s.problems[0].detail, /cannot read org\/repo on GitHub/);
  await posted("could not start. MergeYard cannot read org/repo on GitHub.");
  // People can talk about it. Only a mention takes the request up again.
  const thread_ts = "100.001";
  await f.say("100.002", "", { thread_ts, text: "Someone has to look" });
  await f.say("100.003", "Until yesterday", { thread_ts });
  const next = await until(
    (s) => s.requests[0].state === "Awaiting approval" && s,
  );
  assert.equal(next.requests[0].revision, 2);
  assert.equal(next.requests[0].work, null);
  assert.deepEqual(next.problems, []);
  await f.press(mock.posted.at(-1), "Approve");
  await until((s) => s.requests[0].work === "Blocked");
  mock.other = undefined;
  mock.branches = { dev: "e".repeat(40) };
  await call("slack/requests/1/retry", { revision: 2 });
  await until((s) => s.runs[0]?.sha === "e".repeat(40));
  // Work that runs stays as it was approved.
  await f.say("100.004", "Until today", { thread_ts });
  await delay(300);
  assert.equal((await f.snap()).requests[0].revision, 2);
});

test("The agent opens a draft PR for a request on the starting branch, and the tests follow", async (t) => {
  const f = await linked(t);
  const { mock, api, call, snap, until, approve, posted, sql } = f;
  const { automation, accept } = f;
  const actor = await addAgent(api, f.cookie);
  const flow = {
    entry: "",
    triggers: [{ on: "slack", id: "slack", entry: "define" }],
    steps: [
      { id: "define", name: "Define", type: "define", yes: "ok" },
      {
        id: "ok",
        name: "Approve",
        type: "approval",
        instructions: "Build it?",
        yes: "size",
      },
      { id: "size", name: "Look", type: "read", actor, yes: "code" },
      {
        id: "code",
        name: "Write",
        type: "write",
        actor,
        instructions: "Build it",
        startFrom: "release/2",
        yes: "test",
      },
      {
        id: "test",
        name: "Test",
        type: "command",
        instructions: "npm test",
      },
    ],
  };
  await call("workflows", { repo, version: 0, flow });
  await automation(true);
  const define = mock.answer;
  // tests/published.test.mjs has agents that really push. This one only says
  // so, and GitHub shows what it would have done.
  const tip = "d".repeat(40);
  mock.answer = (p) => {
    const branch = p.system.match(/HEAD:refs\/heads\/(\S+)/)?.[1];
    if (!branch)
      return isReview(p) ? { answer: true, report: "Fine." } : define;
    const head = { ref: branch, sha: tip, repo: { full_name: repo } };
    mock.pulls = [{ number: 77, state: "open", head }];
    return "Opened";
  };
  mock.branches = { "release/2": "f".repeat(40) };
  await approve("100.001");
  await until((s) => s.runs.some((r) => r.state === "Trial ready"));
  assert.equal(sql("SELECT branch FROM starts LIMIT 1"), "release/2");
  assert.equal((await snap()).runs[0].sha, "f".repeat(40));

  await accept();
  const held = await until(
    (s) => s.runs[0].step === "code" && s.runs[0].state === "Trial ready" && s,
  );
  assert.equal(held.runs[0].pull, 77);
  const { system } = mock.turns.at(-1);
  assert.match(system, /from mergeyard\/request-1-\w+ to release\/2/);
  // The PR is already there. The workflow waits for the first acceptance.
  await accept();
  await posted(
    "Draft PR #77 is open for review.\nhttps://github.com/org/repo/pull/77",
  );
  await until((s) => s.runs[0].step === "test" && s.runs[0].state !== "Queued");
  const s = await until((s) => s.requests[0].pull === 77);
  assert.equal(s.requests[0].work, "Started");
  // It is delivered, so the request cannot build it a second time.
  await call("slack/requests/1/retry", { revision: 1 }, 409);
});

test("A request changes a repository that has only a Git address", async (t) => {
  const f = await linked(t);
  const { mock, api, call, until, approve, posted, sql } = f;
  const actor = await addAgent(api, f.cookie);
  sql(
    `INSERT INTO project_sources(repo,url) VALUES('${repo}','https://git.example.com/a');
     INSERT OR REPLACE INTO project_computers(repo,computer) VALUES('${repo}','desk')`,
  );
  api.computer.refs = { default: "main", branches: { main: commit } };
  api.computer.check = () => ({
    code: 0,
    out: "{}",
    agents: [{ id: "claude", version: "1" }],
    ways: [
      { id: "folder", name: "Folder", about: "", agents: true, fields: [] },
    ],
    sources: true,
  });
  api.computer.disconnect();
  await until((s) => s.computers.some((c) => c.ways?.includes("folder")));
  // GitHub knows nothing about it.
  const asked = [];
  mock.other = (req, res) => {
    if (!req.url.startsWith("/repos/")) return false;
    asked.push(req.url);
    res.writeHead(404).end("{}");
    return true;
  };
  const flow = {
    entry: "",
    triggers: [{ on: "slack", id: "slack", entry: "define" }],
    steps: [
      { id: "define", name: "Define", type: "define", yes: "ok" },
      {
        id: "ok",
        name: "Approve",
        type: "approval",
        instructions: "Build it?",
        yes: "code",
      },
      {
        id: "code",
        name: "Write",
        type: "write",
        actor,
        instructions: "Build it",
      },
    ],
  };
  await call("workflows", { repo, version: 0, flow });
  await f.automation(true);
  const define = mock.answer;
  let branch;
  mock.answer = (p) => {
    branch = p.system.match(/HEAD:refs\/heads\/(\S+)/)?.[1];
    if (!branch) return define;
    api.computer.refs.branches[branch] = "d".repeat(40);
    return "Pushed";
  };
  asked.length = 0;
  await approve("100.001");
  await until((s) => s.runs[0]?.state === "Trial ready");
  await f.accept();
  await posted(
    `The change is on the branch ${branch} and can be merged into main.`,
  );
  await posted("The work on this request is complete.");
  assert.equal(sql("SELECT branch||sha FROM starts"), "main" + commit);
  assert.deepEqual(asked, []);
  // It is delivered, so the request cannot build it a second time.
  await call("slack/requests/1/retry", { revision: 1 }, 409);
});

test("An agent formats its reply with blocks, and Slack's refusal costs only the format", async (t) => {
  const f = await linked(t);
  const { mock, until } = f;
  const header = (text) => ({
    type: "header",
    text: { type: "plain_text", text },
  });
  const why = {
    type: "section",
    text: { type: "mrkdwn", text: "*Why:* accounting", verbatim: true },
  };
  mock.answer = { kind: "definition", blocks: [header("CSV export"), why] };
  const message = await f.approve("100.001");
  const { block_id, ...first } = message.blocks[0];
  assert.match(block_id, /^mergeyard-/);
  assert.deepEqual([first, message.blocks[1]], [header("CSV export"), why]);
  assert.equal(message.blocks[2].type, "actions");
  assert.equal(message.text, "CSV export");
  const s = await until((s) => s.requests[0].state === "Approved" && s);
  assert.equal(s.requests[0].reply, "CSV export\n\n*Why:* accounting");
  // The decision replaces the buttons and keeps the format.
  for (let i = 0; !mock.updated.length && i < 100; i++) await delay(50);
  assert.deepEqual(mock.updated[0].blocks.slice(0, 2), [
    header("CSV export"),
    why,
  ]);

  let refused = 0;
  mock.refuse = (body) =>
    body.blocks[0].type === "header" && ++refused && "invalid_blocks";
  await f.say("200.001", "Export credit notes");
  await until((s) => s.requests[0].state === "Awaiting approval");
  assert.equal(refused, 1);
  assert.equal(said(mock.posted.at(-1)), "CSV export\n\n*Why:* accounting");
  assert.equal(f.sql("SELECT count(*) FROM replies WHERE blocks IS NULL"), "1");

  // Formatting cannot hide a credential from the check.
  const text = (text, style) => ({ type: "text", text, style });
  mock.answer = {
    kind: "question",
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [text("password: "), text("hunter2", { bold: true })],
          },
        ],
      },
    ],
  };
  await f.say("300.001", "Export it");
  await until((s) => s.requests[0].state === "Waiting for reply");
  assert.doesNotMatch(JSON.stringify(mock.posted.at(-1)), /hunter2/);
});
