// Assistant changes the Slack requests of a project, and the channel agent
// looks at the code once it may. Slack, GitHub and the model are local.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { change, channel, repo, slack, workspace } from "./slack-fixture.mjs";
import { connect, personal, turns } from "./subscription-fixture.mjs";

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
    [
      { ...people, channel: "billing", reply: true, account: "subscription" },
      /Choose your subscription in Assistant’s model menu/,
    ],
    [
      {
        ...people,
        channel: "billing",
        reply: true,
        account: "server",
        model: "x",
      },
      /always uses the default model/,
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
    "Lets the channel agent read this project’s code.",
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
    Model: [null, "Server API · model-1"],
    Access: [null, "Can read this project’s code"],
  });
  const warnings = plan.impact.warnings.join("\n");
  assert.match(warnings, /The app joins #billing/);
  assert.match(warnings, /cannot change code or run commands/);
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

test("The channel agent reads the project’s code only where that is on, and nothing beyond it", async (t) => {
  const f = await workspace(t);
  const { mock, say, until, call } = f;
  mock.files = {
    "README.md": "# Billing",
    "src/export.js":
      "export function invoices(month) {}\nconst token = 'github-token-hidden';\n// last line",
    "src/deep/er/file.js": Array.from(
      { length: 4000 },
      (_, i) => "row " + i,
    ).join("\n"),
    ".env": "SECRET=never-shown",
    "certs/server.pem": "never-shown",
  };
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
  assert.doesNotMatch(mock.turns.at(-1).system, /repository/);

  await call("slack/links", { ...link, code: true });
  const seen = [];
  const rounds = [
    { reads: [{ find: "export" }, { search: 'invoices" repo:org/secret' }] },
    {
      reads: [
        { file: "src/export.js" },
        { file: ".env" },
        { file: "../../orgs/x" },
        { file: "src/deep/er/file.js", from: 1000 },
        { find: "x", file: "README.md" },
      ],
    },
    { kind: "definition", text: "Extend invoices(month) in src/export.js." },
  ];
  mock.answer = (payload) => {
    seen.push(JSON.parse(payload.messages[0].content));
    assert.match(payload.system, /Define exports/);
    assert.match(payload.system, /read-only, at one commit/);
    return rounds.shift();
  };
  await say("200.001", "Export invoices per month");
  let s = await until((s) => s.requests[0]?.state === "Awaiting approval");
  assert.match(s.requests[0].reply, /src\/export\.js/);
  const [first, second, third] = seen.map((v) => v.repository);
  assert.equal(first.readsLeft, 5);
  assert.deepEqual(first.map.folders, {
    "src/": 2,
    "src/deep/": 1,
  });
  assert.deepEqual(first.map.files, ["README.md"]);
  assert.deepEqual(second.results[0].data, {
    files: ["src/export.js"],
    count: 1,
  });
  assert.equal(
    seen[0].thread[0].message,
    "<@UBOT01> Export invoices per month",
  );
  const [, , file, env, outside, long, mixed] = third.results.map(
    (r) => r.data,
  );
  assert.match(file.text, /function invoices/);
  assert.match(file.text, /last line/);
  assert.match(env.error, /No readable file/);
  assert.match(outside.error, /No readable file/);
  assert.match(long.text, /^row 999\n/);
  assert(long.next > 2000 && long.next < 4000);
  assert.match(mixed.error, /Use one of/);
  assert.doesNotMatch(
    JSON.stringify(seen),
    /never-shown|github-token-hidden|Foreign code|org\/secret","data":\{"files":\[\{/,
  );
  // The quotes were removed, so the text could not name another repository.
  assert(
    mock.github.includes('search "invoices  repo:org/secret" repo:org/repo'),
  );

  // Unreadable code stops the request and says what to correct.
  mock.files = undefined;
  mock.answer = { kind: "question", text: "Which month?" };
  await say("300.001", "Another one");
  s = await until((s) => s.requests[0]?.state === "Blocked");
  assert.match(s.problems[0].detail, /GitHub did not show it/);
  const sent = mock.prompts;

  // Assistant explains the stop, corrects the cause and continues the
  // request with the new settings in one plan.
  const { ask, apply, propose } = f;
  const views = [];
  let round = 0;
  mock.plan = undefined;
  const answers = [
    {
      reads: [
        { view: "slack" },
        { view: "requests" },
        { view: "request", id: s.requests[0].id },
      ],
    },
    { reply: "GitHub could not be read." },
  ];
  await ask("Why did it stop?", []);
  mock.plan = (payload) => {
    views.push(
      JSON.parse(payload.messages[1].content.split("\n").slice(1).join("\n")),
    );
    return answers[round++];
  };
  await call("projects/" + repo + "/assistant", { message: "Why?" }, 200);
  const [settings, requests, request] = views[1].results.map((r) => r.data);
  assert.equal(settings.channels[0].readsCode, true);
  assert.equal(settings.channels[0].instructions, "Define exports");
  assert.deepEqual(settings.canBeLinked, ["#leads", "#support"]);
  assert.equal(requests.items.length, 3);
  assert.match(requests.items[0].problem, /GitHub did not show it/);
  assert.match(request.messages[0].text, /Another one/);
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

if (process.platform === "darwin")
  test("Assistant lends only the account of the person who asks", async (t) => {
    const mock = await slack(t);
    const api = await personal(t, {
      MERGEYARD_FIXTURE_URL: mock.url,
      MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
      MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
      MERGEYARD_ANTHROPIC_KEY: undefined,
      MERGEYARD_MODEL: undefined,
    });
    const agent = await connect(api, "claude");
    await api.call("projects", { repo });
    const links = async () => (await api.snapshot()).links;
    const ask = (operation) =>
      api.call(
        "projects/" + repo + "/assistant",
        {
          message:
            "Suggest: " +
            JSON.stringify({ reply: "Done", action: channel(operation) }),
          personal: agent,
        },
        200,
      );
    let { preview, reply } = await ask({
      channel: "billing",
      ask: { add: ["Ada"] },
      approve: { add: ["Alan"] },
      reply: true,
    });
    assert(preview, reply);
    assert.equal(
      preview.groups[0].reason,
      "Uses your subscription for Slack requests.",
    );
    assert.match(
      preview.impact.warnings.join(),
      /Everyone who can ask in #billing uses your Claude Code · default/,
    );
    assert(!JSON.stringify(preview).includes(agent.identity));
    await api.apply(preview);
    assert.equal((await links())[0].provider, "claude");
    ({ preview, reply } = await ask({ model: "opus" }));
    assert(preview, reply);
    await api.apply(preview);
    assert.equal((await links())[0].model, "opus");

    // Another administrator can pause the channel, but not use the account
    // for anything else.
    await api.call("connections", {
      key: "MERGEYARD_ANTHROPIC_KEY",
      value: "key",
    });
    await api.call("connections", { key: "MERGEYARD_MODEL", value: "model-1" });
    const second = async (operation) => {
      mock.plan = () => ({ reply: "Done", action: channel(operation) });
      return api.call(
        "projects/" + repo + "/assistant",
        { message: "Change it" },
        200,
        api.admin2,
      );
    };
    const refused = await second({ ask: { add: ["Alan"] } });
    assert.match(refused.reply, /Another administrator’s subscription replies/);
    assert.equal(refused.preview, undefined);
    let plan = (await second({ accept: false })).preview;
    await api.apply(plan, 204, api.admin2);
    let [link] = await links();
    assert.deepEqual([link.enabled, link.model], [0, "opus"]);
    plan = (await second({ ask: { add: ["Alan"] }, account: "server" }))
      .preview;
    await api.apply(plan, 204, api.admin2);
    [link] = await links();
    assert.deepEqual([link.provider, link.requesters], [null, "U10001,U10002"]);
    assert(turns(api).length > 0);
    api.original();
  });
