// Assistant changes the Slack requests of a project, and the channel agent
// looks at the code once it may. Slack, GitHub and the model are local.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { change, channel, repo, workspace } from "./slack-fixture.mjs";

test("Assistant links and changes a Slack channel by name, after a review", async (t) => {
  const f = await workspace(t);
  const { mock, ask, apply, propose, fields, snap, call } = f;
  // The model knows the two fixed steps and that nothing is linked yet.
  await ask("Does the define agent see the code?", []);
  assert.deepEqual(f.data().slack, { connection: "Connected", channels: [] });
  assert.match(
    mock.turns[0].system,
    /A Slack request is a trigger of the workflow/,
  );

  // What is missing or unclear is asked, in the same conversation.
  let res = await ask("Link billing", [channel({ channel: "#billing" })]);
  assert.match(res.reply, /Who can ask for work in #billing/);
  assert.equal(res.preview, undefined);
  const people = { ask: { add: ["lovelace"] }, approve: { add: ["alan"] } };
  for (const [edit, text] of [
    [{ ...people, channel: "nowhere" }, /shows the app no channel “nowhere”/],
    [{ ...people, channel: "secret" }, /someone invites the app/],
    [{ ...people }, /Which Slack channel should I link/],
    [
      { ...people, channel: "billing", ask: { add: ["Grace"] } },
      /lists no person named “Grace”/,
    ],
    [
      { ...people, channel: "billing", ask: { add: ["a"] } },
      /more than one name: Ada Lovelace, Alan\. Which one/,
    ],
    [
      { ...people, channel: "billing", code: true },
      /reads code only where it replies/,
    ],
  ]) {
    res = await ask("Link it", [channel(edit)]);
    assert.match(res.reply, text);
    assert.equal(res.preview, undefined);
  }
  assert.match(JSON.stringify(f.data().history), /Which Slack channel/);
  for (const operation of [
    { type: "slackChannel", channel: "billing", team: "T1" },
    { type: "slackChannel", channel: "billing", name: "x" },
    { type: "slackChannel", channel: "billing", ask: ["Ada"] },
    { type: "approveRequest", id: 1 },
  ])
    await ask("Wrong", [{ kind: "project", operation }], 400);

  // An agent that replies also reads the code, unless the plan says no.
  let plan = await propose(
    channel({ ...people, channel: "#Billing", reply: true, code: false }),
  );
  assert.equal(fields(plan).Access[1], "Reads only the Slack thread");
  plan = await propose(
    channel({ ...people, channel: "#Billing", reply: true }),
  );
  assert.equal(
    plan.groups[0].reason,
    "Lets Slack requests start Claude Code on the project's computer.",
  );
  assert.deepEqual(fields(plan), {
    Requests: [null, "Accepted"],
    "Can ask": [null, "Ada Lovelace"],
    "Can approve": [null, "Alan"],
    "Agent instructions": [
      null,
      "Clarify the scope and acceptance criteria before defining the request.",
    ],
    Agent: [null, "Replies in Slack"],
    Access: [null, "Can read this project’s code"],
  });
  const warnings = plan.impact.warnings.join("\n");
  assert.match(warnings, /The app joins #billing/);
  assert.match(warnings, /It is Claude Code on the/);
  // Nothing happens in Slack or here before the approval.
  assert.deepEqual((await snap()).links, []);
  assert(!mock.calls.includes("conversations.join"));
  await apply(plan, 400, false);
  await apply(plan);
  const [link] = (await snap()).links;
  assert.deepEqual(
    [link.channel, link.requesters, link.approvers, link.respond, link.code],
    ["C10001", "U10001", "U10002", 1, 1],
  );
  assert.equal(mock.calls.filter((c) => c === "conversations.join").length, 1);

  // A single channel needs no name. Everything else stays as it was.
  const text = "Ask for the month.\nKeep it short.";
  plan = await propose(
    channel({ instructions: text, approve: { add: ["Ada"] } }),
  );
  assert.deepEqual(fields(plan), {
    "Can approve": ["Alan", "Alan, Ada Lovelace"],
    "Agent instructions": [link.prompt, text],
  });
  assert.match(plan.impact.warnings.join(), /drafted or reworded/);
  await apply(plan);
  plan = await propose(channel({ approve: { only: ["Ada"] }, accept: false }));
  await apply(plan);
  let [now] = (await snap()).links;
  assert.deepEqual(
    [now.prompt, now.requesters, now.approvers, now.enabled, now.code],
    [text, "U10001", "U10001", 0, 1],
  );
  assert.match(
    (await ask("Drop Ada", [channel({ approve: { remove: ["Ada"] } })])).reply,
    /At least one person must be able to approve/,
  );
  await ask("Again", [channel({ accept: false })], 400);

  // A setting that changed after the review is not overwritten.
  plan = await propose(channel({ instructions: "Mine" }));
  const { repo: owner, team, channel: id } = now;
  await call("slack/links", {
    repo: owner,
    team,
    channel: id,
    requesters: now.requesters,
    approvers: now.approvers,
    prompt: "Theirs",
    enabled: true,
    respond: true,
  });
  await apply(plan, 409);
  [now] = (await snap()).links;
  assert.deepEqual([now.prompt, now.code], ["Theirs", 0]);
  // Where it was turned off, another change does not turn it on again.
  plan = await propose(channel({ instructions: "Later" }));
  assert.deepEqual(Object.keys(fields(plan)), ["Agent instructions"]);

  // Another project cannot take the channel, nor see or change it.
  res = await ask(
    "Take it",
    [channel({ ...people, channel: "billing" })],
    200,
    "org/other",
  );
  assert.match(res.reply, /#billing is linked to org\/repo/);
  res = await ask(
    "Remove it",
    [change("removeSlackChannel", {})],
    200,
    "org/other",
  );
  assert.match(res.reply, /No Slack channel is linked to org\/other yet/);
  assert.deepEqual(f.data().slack.channels, []);

  // Who receives notifications.
  plan = await propose(
    change("slackRecipient", { github: "octo", person: "alan" }),
  );
  assert.deepEqual(fields(plan), { "Slack account": ["Not linked", "Alan"] });
  await apply(plan);
  plan = await propose(
    change("slackRecipient", { github: "octo", person: "Ada" }),
  );
  assert.deepEqual(fields(plan), { "Slack account": ["Alan", "Ada Lovelace"] });
  await apply(plan);
  assert.deepEqual((await snap()).contacts, [
    { repo, login: "octo", team: "T10001", member: "U10001" },
  ]);
  await apply(
    await propose(change("slackRecipient", { github: "octo", remove: true })),
  );
  assert.deepEqual((await snap()).contacts, []);

  await apply(await propose(channel({ code: true })));
  plan = await propose(change("removeSlackChannel", { channel: "billing" }));
  assert.match(plan.impact.warnings.join(), /Mentions in #billing no longer/);
  await apply(plan);
  assert.deepEqual((await snap()).links, []);
  // Nothing of its access is left for the next link of the same channel.
  const left = execFileSync("sqlite3", [
    f.api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    "SELECT (SELECT count(*) FROM slack_code)+(SELECT count(*) FROM responders)",
  ]);
  assert.equal(left.toString().trim(), "0");
});

test("The channel agent gets the project’s code only where that is on, and waits for its computer", async (t) => {
  const f = await workspace(t);
  const { mock, say, until, call, api } = f;
  const { ops } = api.computer;
  const opened = () => ops.filter((o) => o.op === "open").at(-1);
  mock.files = {};
  const link = {
    repo,
    team: "T10001",
    channel: "C10001",
    requesters: "U10001",
    approvers: "U10002",
    prompt: "Define exports",
    enabled: true,
    respond: true,
    join: true,
  };
  await call("slack/links", link);
  await say("100.001", "Export invoices");
  await until((s) => s.requests[0]?.state === "Waiting for reply");
  assert.deepEqual(mock.github, []);
  assert.deepEqual([opened().repo, opened().commit], ["", ""]);
  assert.doesNotMatch(mock.turns.at(-1).system, /private copy/);

  await call("slack/links", { ...link, code: true });
  const seen = [];
  mock.answer = (payload) => {
    seen.push(payload.messages[0].content);
    assert.match(payload.system, /Define exports/);
    assert.match(payload.system, /private copy .* branch main at c{40}/);
    return { kind: "definition", text: "Extend invoices() in src/export.js." };
  };
  await say("200.001", "Export invoices per month");
  let s = await until((s) => s.requests[0]?.state === "Awaiting approval");
  assert.match(s.requests[0].reply, /src\/export\.js/);
  assert.match(seen[0], /<@UBOT01> Export invoices per month/);
  assert.deepEqual([opened().repo, opened().commit], [repo, "c".repeat(40)]);

  // Code that cannot be read does not stop the agent. It knows the reason.
  mock.files = undefined;
  mock.answer = (payload) => {
    assert.match(payload.system, /repository is not available/);
    return { kind: "question", text: "Which month?" };
  };
  await say("300.001", "Another one");
  await until((s) => s.requests[0]?.state === "Waiting for reply");

  // Without its computer the request waits, and goes on when it is back.
  api.sql("UPDATE computers SET revoked=1");
  api.computer.disconnect();
  await until((s) => !s.server.online.length);
  await say("400.001", "While it is away");
  s = await until((s) => s.problems.length === 1);
  assert.equal(s.requests[0].state, "Received");
  assert.match(s.problems[0].detail, /computer/);
  const { ask, data } = f;
  const views = [];
  api.sql("UPDATE computers SET revoked=NULL");
  s = await until((s) => s.requests[0]?.state === "Waiting for reply");
  assert.deepEqual(s.problems, []);

  // Assistant sees the settings and the messages of a request.
  let round = 0;
  await ask("Hello", []);
  mock.plan = (payload) => {
    views.push(payload);
    return round++
      ? { reply: "It waited." }
      : {
          reads: [
            { view: "slack" },
            { view: "requests" },
            { view: "request", id: s.requests[0].id },
          ],
        };
  };
  await call("projects/" + repo + "/assistant", { message: "Why?" }, 200);
  const [settings, requests, request] = data().results.map((r) => r.data);
  assert.equal(settings.channels[0].readsCode, true);
  assert.equal(settings.channels[0].instructions, "Define exports");
  assert.deepEqual(settings.canBeLinked, ["#leads", "#support"]);
  assert.equal(requests.items.length, 4);
  assert.match(request.messages[0].text, /While it is away/);
  assert.equal(request.messages[0].from, "Ada Lovelace");
});

test("Assistant fixes a stopped request and changes how tested changes are published", async (t) => {
  const f = await workspace(t);
  const { mock, say, until, call, propose, apply, fields, ask, snap } = f;
  await call("slack/links", {
    repo,
    team: "T10001",
    channel: "C10001",
    requesters: "U10001",
    approvers: "U10002",
    prompt: "Old task",
    enabled: true,
    respond: true,
    join: true,
  });
  assert.match(
    (await ask("Retry", [change("retryRequest", {})])).reply,
    /No Slack request of this project is waiting/,
  );
  mock.model = { stop: "max_tokens" };
  await say("100.001", "Export invoices");
  await until((s) => s.requests[0]?.state === "Blocked");
  mock.model = undefined;
  // The retry comes last, whatever the order of the answer.
  const plan = await propose(
    change("retryRequest", {}),
    channel({ instructions: "New task" }),
  );
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(
    plan.groups[0].items.map((i) => i.title),
    ["Slack channel · #billing", "Retry Slack request #1"],
  );
  await apply(plan);
  const s = await until((s) => s.requests[0].state === "Waiting for reply");
  assert.equal(s.problems.length, 0);
  assert.match(mock.turns.at(-1).system, /New task/);
  await ask("Again", [change("retryRequest", { id: 1 })], 409);
  await ask("Foreign", [change("retryRequest", { id: 9 })], 400);

  const draft = await propose(
    change("draftAccess", {
      autoPublish: true,
      branchPush: "ask",
      actionsFiles: true,
    }),
  );
  assert.deepEqual(fields(draft), {
    "Draft PRs": [
      "Wait for approval",
      "Opened automatically after the tests pass",
    ],
    "Pushes to pull request branches": ["Not allowed", "Wait for approval"],
    "GitHub Actions files": ["Protected", "Agents may change them"],
  });
  assert.match(draft.groups[0].reason, /Expands what may happen/);
  await apply(draft, 400, false);
  await apply(draft);
  let [project] = (await snap()).projects.filter((p) => p.repo === repo);
  assert.deepEqual(
    [
      project.autoPublish,
      project.branchPush,
      project.automation,
      project.draftPaths,
    ],
    [1, 1, 1, "[]"],
  );
  await ask("Same", [change("draftAccess", { branchPush: "ask" })], 400);
  await apply(
    await propose(change("draftAccess", { add: ["src/"], branchPush: "off" })),
  );
  [project] = (await snap()).projects.filter((p) => p.repo === repo);
  assert.deepEqual(
    [project.autoPublish, project.branchPush, project.draftPaths],
    [1, 0, '["src/"]'],
  );
});
