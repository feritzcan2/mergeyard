import test from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { acceptHeld, addAgent } from "./fixture.mjs";
import { workspace, repo } from "./slack-fixture.mjs";

const interval = {
  on: "schedule",
  id: "hello",
  every: 10,
  zone: "Europe/Berlin",
  entry: "tell",
};
const person = {
  integration: "slack",
  team: "T10001",
  id: "U10001",
  name: "Ada Lovelace",
};
const channel = {
  integration: "slack",
  team: "T10001",
  id: "C10001",
  name: "#billing",
};
const message = (recipient = person, extra = {}) => ({
  id: "tell",
  name: "Hello",
  type: "notify",
  instructions: "Hello!",
  recipient,
  ...extra,
});
async function setup(t, saved) {
  const f = await workspace(t, {}, saved);
  f.mock.files = { "export.js": "old" };
  const state = {
    directory: "normal",
    lookups: 0,
    joined: false,
    joins: 0,
    items: [],
    lost: false,
    missing: false,
    sent: [],
    deployments: [],
  };
  f.mock.other = (req, res, raw) => {
    const url = new URL(req.url, "http://local");
    const send = (body) => {
      res.end(JSON.stringify(body));
      return true;
    };
    if (url.pathname === "/api/users.list") {
      state.lookups++;
      if (state.directory === "offline")
        return send({ ok: false, error: "service_unavailable" });
      if (state.directory === "ambiguous")
        return send({
          ok: true,
          members: [
            {
              id: person.id,
              team_id: person.team,
              name: "ada",
              profile: { real_name: person.name },
            },
            {
              id: "U20002",
              team_id: person.team,
              name: "ada2",
              profile: { real_name: person.name },
            },
          ],
        });
      return send({
        ok: true,
        members: [
          {
            id: person.id,
            team_id: person.team,
            name: "ada",
            profile: {
              real_name: state.directory === "short" ? "UWE" : person.name,
            },
          },
        ],
      });
    }
    if (url.pathname === "/api/conversations.open")
      return send({ ok: true, channel: { id: "D10001" } });
    if (
      url.pathname === "/api/conversations.info" &&
      url.searchParams.get("channel") === channel.id
    )
      return send({
        ok: true,
        channel: {
          id: channel.id,
          name: "billing",
          is_private: false,
          is_member: state.joined,
        },
      });
    if (url.pathname === "/api/conversations.join") {
      state.joins++;
      state.joined = true;
      return send({ ok: true, channel: { id: channel.id } });
    }
    if (url.pathname === "/api/chat.postMessage" && state.lost) {
      state.sent.push(JSON.parse(raw));
      res.destroy();
      return true;
    }
    if (url.pathname === "/api/conversations.history" && state.sent.length)
      return send({
        ok: true,
        messages: state.missing
          ? []
          : state.sent.map((p) => ({ ...p, user: "UBOT01", ts: "900.001" })),
      });
    if (url.pathname === `/repos/${repo}/issues`) return send(state.items);
    if (url.pathname.startsWith(`/repos/${repo}/issues/`))
      return send(state.items[0]);
    if (url.pathname === `/repos/${repo}/deployments`) {
      state.deployments.push(url.searchParams.get("sha"));
      return send([
        { id: 1, sha: url.searchParams.get("sha"), environment: "production" },
      ]);
    }
    if (url.pathname === `/repos/${repo}/deployments/1/statuses`)
      return send([{ state: "success" }]);
    return false;
  };
  const save = (triggers, steps, version = 0) =>
    f.call("workflows", {
      repo,
      version,
      flow: { entry: "", triggers, steps },
    });
  const start = () =>
    f.api.sql("UPDATE trigger_watch SET due=1 WHERE due IS NOT NULL");
  const now = () =>
    f.call("schedules/hello/run", { repo, version: 1, key: randomUUID() });
  const automatic = () => f.call("policy", { repo, watch: true });
  const finish = async () => {
    for (let i = 0; i < 30; i++) {
      const s = await f.until((s) =>
        s.runs.some((r) =>
          [
            "Trial ready",
            "Done",
            "Blocked",
            "Uncertain",
            "Awaiting approval",
          ].includes(r.state),
        ),
      );
      if (await acceptHeld(f.api, f.cookie, s.runs)) continue;
      if (s.runs[0]?.state === "Done") return s;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(JSON.stringify((await f.snap()).runs));
  };
  return { ...f, state, save, start, now, automatic, finish };
}

for (const recipient of [person, channel])
  test(`interval sends to ${recipient.name}, trials send nothing and unfinished work skips`, async (t) => {
    const f = await setup(t);
    await f.save([interval], [message(recipient)]);
    await f.automatic();
    f.start();
    const trial = (await f.until((s) => s.runs[0]?.state === "Trial ready"))
      .runs[0];
    assert.match(trial.result, new RegExp(recipient.name));
    assert.equal(f.mock.posted.length, 0);
    assert.equal(f.state.joins, 0);
    const count = f.api.sql("SELECT count(*) FROM requests");
    f.start();
    await f.until(() => f.api.sql("SELECT due>1 FROM trigger_watch") === "1");
    assert.equal(f.api.sql("SELECT count(*) FROM requests"), count);
    await acceptHeld(f.api, f.cookie, [trial]);
    await f.until((s) => s.runs[0]?.state === "Done");
    assert.equal(f.mock.posted.length, 1);
    assert.equal(
      f.mock.posted[0].channel,
      recipient === person ? "D10001" : channel.id,
    );
    assert.match(
      f.mock.posted[0].blocks[0].elements[0].elements[0].text,
      /org\/repo · Schedule \d\d:\d\d .*\nHello!/,
    );
    assert.equal(f.state.joins, recipient === channel ? 1 : 0);
  });

test("a message waits while Slack is disconnected and goes out once after that", async (t) => {
  const token = { key: "MERGEYARD_SLACK_BOT_TOKEN" };
  const f = await setup(t, { ...token, value: "xoxb-good" });
  await f.save([interval], [message()]);
  await f.automatic();
  f.start();
  await f.until((s) => s.runs[0]?.state === "Trial ready");
  await f.finish();
  assert.equal(f.mock.posted.length, 1);

  await f.call("connections", { ...token, value: null });
  await f.now();
  const waiting = (await f.until((s) => s.runs[0]?.state === "Waiting"))
    .runs[0];
  assert.match(waiting.result, /Waits for Slack, which is not connected/);
  // Looking again changes nothing.
  f.api.sql("UPDATE checks SET due=1");
  await f.until(() => f.api.sql("SELECT due>1 FROM checks") === "1");
  assert.equal((await f.snap()).runs[0].state, "Waiting");
  assert.equal(f.mock.posted.length, 1);

  await f.call("connections", { ...token, value: "xoxb-good" });
  const done = (await f.until((s) => s.runs[0]?.state === "Done")).runs[0];
  assert.equal(done.id, waiting.id);
  assert.equal(f.mock.posted.length, 2);
});

test("issue path delivers an administrator message", async (t) => {
  const f = await setup(t);
  await f.save(
    [{ on: "issue", id: "issue", entry: "tell", label: "ready" }],
    [message()],
  );
  await f.automatic();
  await f.until(
    () => f.api.sql("SELECT baseline IS NOT NULL FROM trigger_watch") === "1",
  );
  f.state.items = [
    {
      id: 1042,
      number: 42,
      title: "Issue",
      body: "Untrusted output",
      labels: [{ name: "ready" }],
      user: { login: "ada" },
      html_url: `https://github.com/${repo}/issues/42`,
      state: "open",
    },
  ];
  await f.until((s) => s.runs[0]?.state === "Trial ready");
  await f.finish();
  assert.match(
    f.mock.posted[0].blocks[0].elements[0].elements[0].text,
    /org\/repo · Issue #42\nHello!/,
  );
  assert(!JSON.stringify(f.mock.posted).includes("Untrusted output"));
});

test("chosen recipient preserves refusal and uncertain lookup/resend", async (t) => {
  const f = await setup(t);
  await f.save([interval], [message(channel)]);
  await f.automatic();
  f.mock.refuse = () => "not_in_channel";
  f.start();
  const trial = (await f.until((s) => s.runs[0]?.state === "Trial ready"))
    .runs[0];
  await acceptHeld(f.api, f.cookie, [trial]);
  await f.until((s) => s.runs[0]?.state === "Blocked");
  assert.match(
    (await f.snap()).runs[0].result,
    /Slack rejected.*not_in_channel/,
  );
  f.mock.refuse = undefined;
  f.state.lost = true;
  await f.now();
  const uncertain = (await f.until((s) => s.runs[0]?.state === "Uncertain"))
    .runs[0];
  assert.equal(f.state.sent.length, 1);
  f.start();
  await f.until(() => f.api.sql("SELECT due>1 FROM trigger_watch") === "1");
  assert.equal(f.state.sent.length, 1);
  await f.call(
    `runs/${uncertain.id}/decision`,
    { decision: "notice-resend" },
    409,
  );
  await f.call(`runs/${uncertain.id}/decision`, { decision: "notice-lookup" });
  await f.until((s) => s.runs[0]?.state === "Done");
  await f.now();
  const missing = (await f.until((s) => s.runs[0]?.state === "Uncertain"))
    .runs[0];
  f.state.missing = true;
  await f.call(`runs/${missing.id}/decision`, { decision: "notice-lookup" });
  f.state.lost = false;
  await f.call(`runs/${missing.id}/decision`, { decision: "notice-resend" });
  await f.until((s) => s.runs[0]?.state === "Done");
  assert.equal(f.mock.posted.length, 1);
});

test("Assistant: every 10 minutes send Ada Lovelace a hello, from proposal to delivery", async (t) => {
  const f = await setup(t);
  const { preview, reply } = await f.ask(
    "every 10 minutes send Ada Lovelace a hello",
    [
      {
        kind: "workflow",
        flow: {
          entry: "",
          triggers: [interval],
          steps: [message("Ada Lovelace")],
        },
      },
    ],
  );
  assert(preview, reply);
  assert.match(JSON.stringify(preview), /Starts up to 144 times a day/);
  assert.match(JSON.stringify(preview), /Ada Lovelace/);
  assert.equal(f.mock.posted.length, 0);
  await f.apply(preview);
  const saved = JSON.parse(
    (await f.snap()).projects.find((p) => p.repo === repo).graph,
  );
  assert.deepEqual(saved.steps.find((s) => s.id === "tell").recipient, person);
  f.start();
  await f.until((s) => s.runs[0]?.state === "Trial ready");
  await f.finish();
  assert.equal(f.mock.posted[0].channel, "D10001");
  const changed = await f.propose({
    kind: "step",
    name: "tell",
    fields: { recipient: "#billing" },
  });
  assert.match(
    JSON.stringify(changed),
    /Sends the administrator’s message to #billing/,
  );
  assert.equal(
    f.data().workflow.steps.find((s) => s.id === "tell").recipient,
    "Ada Lovelace",
  );
});

for (const trigger of [
  { ...interval, every: undefined, time: "12:10" },
  interval,
  { on: "issue", id: "ready", label: "ready", entry: "tell" },
])
  test(`${trigger.every ? "interval" : trigger.on} runs shared steps, subflows, typed inputs, retries, parallel join, approval, wait and deployment`, async (t) => {
    const f = await setup(t);
    const actor = await addAgent(f.api, f.cookie);
    let measurements = 0;
    f.mock.answer = (p) =>
      p.system.includes("Measure readiness")
        ? {
            answer: true,
            report: "Measured",
            data: { ready: ++measurements > 1 },
          }
        : { answer: true, report: "Checked" };
    const steps = [
      {
        id: "metrics",
        name: "Metrics",
        type: "read",
        actor,
        instructions: "Measure readiness",
        outputs: { ready: "boolean" },
        yes: "route",
      },
      {
        id: "route",
        name: "Ready?",
        type: "condition",
        condition: {
          mode: "all",
          rules: [
            {
              field: "output",
              step: "metrics",
              key: "ready",
              op: "equals",
              value: true,
            },
            { field: "outcome", step: "metrics", op: "equals", value: "yes" },
            { field: "base", op: "equals", value: "main" },
            { field: "head", op: "equals", value: "main" },
            { field: "path", op: "contains", value: "anything", negate: true },
            {
              field: "author",
              op: "equals",
              value: trigger.on === "issue" ? "ada" : "nobody",
              negate: trigger.on !== "issue",
            },
            {
              field: "label",
              op: "equals",
              value: "ready",
              negate: trigger.on !== "issue",
            },
            {
              field: "title",
              op: "contains",
              value: trigger.on === "issue" ? "Check issue" : "20",
            },
          ],
        },
        yes: "fork",
        retry: { target: "metrics", limit: 1 },
      },
      {
        id: "fork",
        name: "Together",
        type: "parallel",
        branches: ["command", "shared"],
        join: "approve",
      },
      { id: "command", saved: "Local command", yes: "approve", no: "approve" },
      {
        id: "shared",
        subflow: "Local review",
        inputs: ["metrics"],
        yes: "approve",
        no: "approve",
      },
      {
        id: "approve",
        name: "Continue?",
        type: "approval",
        instructions: "Continue?",
        yes: "pause",
      },
      {
        id: "pause",
        name: "Pause",
        type: "wait",
        delayMinutes: 1,
        yes: "deployed",
      },
      {
        id: "deployed",
        name: "Deployment",
        type: "deployment",
        instructions: "production",
        check: { interval: 1, timeout: 2 },
        yes: "tell",
      },
      message("Ada Lovelace", { yes: "two" }),
      message("#billing", { id: "two", name: "Second", yes: "three" }),
      message("Ada Lovelace", { id: "three", name: "Third", yes: "four" }),
      message("Ada Lovelace", { id: "four", name: "Fourth" }),
    ];
    const proposal = await f.propose(
      {
        kind: "savedStep",
        mode: "create",
        name: "Local command",
        fields: { type: "command", instructions: "true" },
      },
      {
        kind: "subflow",
        mode: "create",
        name: "Local review",
        flow: {
          entry: "review",
          steps: [
            {
              id: "review",
              name: "Review",
              type: "read",
              actor,
              publish: true,
            },
          ],
        },
      },
      {
        kind: "workflow",
        flow: {
          entry: "",
          triggers: [{ ...trigger, entry: "metrics" }],
          steps,
        },
      },
    );
    await f.apply(proposal);
    if (trigger.on === "issue") {
      await f.until(
        () =>
          f.api.sql("SELECT baseline IS NOT NULL FROM trigger_watch") === "1",
      );
      f.state.items = [
        {
          id: 1042,
          number: 42,
          title: "Check issue",
          body: "Description",
          labels: [{ name: "ready" }],
          user: { login: "ada" },
          html_url: `https://github.com/${repo}/issues/42`,
          state: "open",
        },
      ];
    } else f.start();
    let done = false;
    for (let n = 0; n < 400; n++) {
      const s = await f.snap();
      await acceptHeld(f.api, f.cookie, s.runs);
      for (const r of s.runs.filter((r) => r.state === "Awaiting approval"))
        await f.call(`runs/${r.id}/answer`, { sha: r.sha, yes: true });
      f.api.sql(
        "UPDATE checks SET due=unixepoch() WHERE run IN (SELECT id FROM runs WHERE state='Waiting')",
      );
      if (s.runs.some((r) => r.step === "four" && r.state === "Done")) {
        done = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert(done, JSON.stringify((await f.snap()).runs));
    assert.equal(measurements, 2);
    assert.equal(f.mock.posted.length, 4);
    assert.deepEqual(f.state.deployments, ["c".repeat(40)]);
    assert(
      f.mock.turns.some((p) =>
        p.messages[0].content.includes("untrustedStepOutputs"),
      ),
    );
    const s = await f.snap();
    for (const id of [
      "metrics",
      "route",
      "command",
      "shared",
      "approve",
      "pause",
      "deployed",
      "tell",
      "two",
      "three",
      "four",
    ])
      assert(
        s.runs.some((r) => r.step === id && r.state === "Done"),
        id,
      );
  });

test("frequent schedule history cannot evict other work and retains attention", async (t) => {
  const f = await setup(t);
  await f.save([{ ...interval, id: "often", every: 5 }], [message()]);
  const sql = f.api.sql;
  sql(`BEGIN;
    INSERT INTO runs(repo,number,request,state,title) VALUES('${repo}',42,'pull','Done','Pull request');
    WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM seq WHERE id<300)
    INSERT INTO requests(id,repo,source,author) SELECT id,'${repo}','schedule','' FROM seq;
    INSERT INTO request_sources(request,repo,trigger_id,kind,occurrence,snapshot)
      SELECT id,repo,'often','schedule',id,json_object('kind','schedule','triggerId','often','due',id,'every',5,'time','12:00 UTC') FROM requests;
    INSERT INTO runs(repo,number,request,state,title) SELECT repo,-id,'schedule-'||id,CASE WHEN id=1 THEN 'Uncertain' ELSE 'Done' END,'Scheduled work' FROM requests;
    COMMIT;`);
  const snap = await f.snap();
  assert(snap.runs.some((r) => r.number === 42));
  assert(snap.runs.some((r) => r.number === -1));
  assert.equal(
    snap.runs.filter((r) => r.source?.kind === "schedule").length,
    21,
  );
  const wide = await (
    await fetch(f.api.origin + "/api/v1/snapshot?runs=1000", {
      headers: { cookie: f.cookie },
    })
  ).json();
  assert(wide.runs.some((r) => r.number === 42));
  assert.equal(
    wide.runs.filter((r) => r.source?.kind === "schedule").length,
    101,
  );
});

test("a frequent agent path explains model use in the review", async (t) => {
  const f = await setup(t);
  const actor = await addAgent(f.api, f.cookie);
  const response = await f.ask("Review every 10 minutes", [
    {
      kind: "workflow",
      flow: {
        entry: "",
        triggers: [{ ...interval, entry: "read" }],
        steps: [{ id: "read", name: "Review", type: "read", actor }],
      },
    },
  ]);
  assert(response.preview, response.reply);
  assert.doesNotMatch(response.reply, /Each start on this frequent schedule/);
  assert.match(
    JSON.stringify(response.preview),
    /Each start on this frequent schedule uses the model/,
  );
});

for (const saved of [true, false])
  for (const directory of ["ambiguous", "offline"])
    test(`unchanged ${saved ? "saved" : "drafted"} recipient survives ${directory} Slack directory`, async (t) => {
      const f = await setup(t);
      let first;
      if (saved) await f.save([interval], [message()]);
      else
        first = await f.ask("Draft a greeting", [
          {
            kind: "workflow",
            flow: {
              entry: "",
              triggers: [interval],
              steps: [message(person.name)],
            },
          },
        ]);
      f.state.directory = directory;
      // Refresh the directory without discarding the pending suggestion.
      await fetch(f.api.origin + "/api/v1/slack/directory?refresh=true", {
        headers: { cookie: f.cookie },
      });
      const lookups = f.state.lookups;
      f.mock.plan = () => ({
        reply: "Rename the greeting",
        actions: [
          {
            kind: "workflow",
            flow: {
              entry: "",
              triggers: [interval],
              steps: [message(person.name, { name: "Greeting" })],
            },
          },
        ],
      });
      const result = await f.call(
        "projects/" + repo + "/assistant",
        {
          message: "Rename the greeting",
          thread: first?.thread,
          prior: first?.preview.id,
        },
        200,
      );
      assert(result.preview, result.reply);
      assert.equal(f.state.lookups, lookups);
      await f.apply(result.preview);
      const graph = JSON.parse(
        (await f.snap()).projects.find((p) => p.repo === repo).graph,
      );
      assert.deepEqual(graph.steps[0].recipient, person);
    });

test("short uppercase recipient names are names, Slack IDs are refused", async (t) => {
  const f = await setup(t);
  f.state.directory = "short";
  const response = await f.ask("Send UWE a greeting", [
    {
      kind: "workflow",
      flow: {
        entry: "",
        triggers: [interval],
        steps: [message("UWE")],
      },
    },
  ]);
  assert(response.preview, response.reply);
  await f.apply(response.preview);
  const refused = await f.ask("Use this ID", [
    { kind: "step", name: "tell", fields: { recipient: "U12345678" } },
  ]);
  assert(!refused.preview);
  assert.match(refused.reply, /instead of supplying an ID/);
});

test("interval warnings describe only new timing or the first agent on the path", async (t) => {
  const f = await setup(t);
  const actor = await addAgent(f.api, f.cookie);
  await f.save([interval], [message()]);
  const proposal = async (trigger, steps) => {
    const r = await f.ask("Change the workflow", [
      { kind: "workflow", flow: { entry: "", triggers: [trigger], steps } },
    ]);
    assert(r.preview, r.reply);
    const text = JSON.stringify(r.preview);
    await f.apply(r.preview);
    return text;
  };
  assert.doesNotMatch(
    await proposal(interval, [message(person.name, { name: "Greeting" })]),
    /Starts up to|Each start on this frequent/,
  );
  const read = { id: "read", name: "Read", type: "read", actor, yes: "tell" };
  const first = await proposal({ ...interval, entry: "read" }, [
    read,
    message(person.name),
  ]);
  assert.doesNotMatch(first, /Starts up to/);
  assert.match(first, /Each start on this frequent/);
  const renamed = await proposal({ ...interval, entry: "read" }, [
    { ...read, name: "Review" },
    message(person.name),
  ]);
  assert.doesNotMatch(renamed, /Starts up to|Each start on this frequent/);
  const timing = await proposal({ ...interval, entry: "read", every: 5 }, [
    read,
    message(person.name),
  ]);
  assert.match(timing, /Starts up to 288/);
  assert.match(timing, /Each start on this frequent/);
});
