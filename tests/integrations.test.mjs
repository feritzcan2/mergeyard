// Assistant hears about an integration only while it is connected. Slack is
// the first one. No Slack answers here, because the saved tokens decide.
import test from "node:test";
import assert from "node:assert/strict";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const repo = "org/repo";
const APP = "MERGEYARD_SLACK_APP_TOKEN";
const BOT = "MERGEYARD_SLACK_BOT_TOKEN";
const GUIDE = /A Slack request is a trigger of the workflow/;
const LEFT =
  /Slack is not connected, but this workflow still has steps or a trigger/;

const confirm = { id: "ok", name: "Confirm", type: "approval" };
const define = { id: "define", name: "Define", type: "define", yes: "gate" };
const gate = { id: "gate", name: "Agree", type: "approval", yes: "tell" };
const tell = { id: "tell", name: "Tell", type: "notify", instructions: "Hi" };
for (const step of [confirm, gate]) step.instructions = "Go on?";
const pulls = { kind: "workflow", flow: { entry: "ok", steps: [confirm] } };
const both = {
  kind: "workflow",
  flow: {
    entry: "ok",
    triggers: [{ on: "slack", id: "slack", entry: "define" }],
    steps: [confirm, define, gate, tell],
  },
};
const link = {
  kind: "project",
  operation: { type: "slackChannel", channel: "billing" },
};

async function setup(t) {
  const api = await assistantServer(t, undefined, undefined, { [APP]: "" });
  const { call, responses, requests } = api;
  await call("projects", { repo });
  let turn = 0;
  // Every message starts a conversation, so nothing is left from the last.
  const say = async (answer, status = 200, project = repo) => {
    const message = "Message " + ++turn;
    responses.set(message, answer);
    const path = (project ? "projects/" + project + "/" : "") + "assistant";
    const res = await call(path, { message }, status);
    const { system } = requests.at(-1);
    return { ...res, system, data: assistantData(requests.at(-1)) };
  };
  return {
    ...api,
    say,
    save: (key, value) => call("connections", { key, value }),
    propose: (...actions) => say({ reply: "Please review.", actions }),
    refuse: async (...actions) =>
      (await say({ reply: "Please review.", actions }, 400)).error,
    // The first answer reads, the second one ends the turn.
    read: async (...reads) => {
      let asked = false;
      const { data } = await say(() =>
        asked ? { reply: "Done." } : ((asked = true), { reads }),
      );
      return data.results.map((r) => r.error ?? r.data);
    },
    views: () =>
      api.computer.tools.find((tool) => tool.name === "read").inputSchema
        .properties.view.enum,
  };
}

test("Assistant hears nothing of Slack until both of its tokens are saved", async (t) => {
  const f = await setup(t);
  const { say, save, read, refuse, propose, views, requests } = f;
  const slack = [
    { view: "slack" },
    { view: "requests" },
    { view: "request", id: 1 },
  ];
  const template = { view: "template", name: "Build Slack requests" };
  for (const token of [undefined, "xapp-1-A1-x"]) {
    if (token) await save(APP, token);
    const from = requests.length;
    await say({ reply: "Hello." });
    await say({ reply: "Hello." }, 200, null);
    const [runs, templates] = await read(
      { view: "runs" },
      { view: "templates" },
    );
    assert.deepEqual(runs.items, []);
    assert(templates.workflows.length);
    assert(!views().some((view) => /slack|request/.test(view)));
    assert.doesNotMatch(JSON.stringify(requests.slice(from)), /slack/i);
    assert.doesNotMatch(JSON.stringify(f.computer.tools), /slack/i);

    // What the model tries anyway is refused with the way out.
    for (const answer of await read(...slack))
      assert.match(answer, /There is no view/);
    assert.deepEqual(await read(template), [null]);
    assert.match(
      await refuse(both),
      /“Define” needs Slack, .* Integrations → Slack/,
    );
    const pull = { kind: "workflow", flow: { entry: "tell", steps: [tell] } };
    assert.match(
      await refuse(pull),
      /“Tell” needs Slack, .* Integrations → Slack/,
    );
    const shared = { mode: "create", name: "Tell", flow: pull.flow };
    assert.match(
      await refuse({ kind: "subflow", ...shared }),
      /“Tell” needs Slack/,
    );
    const { id, ...fields } = tell;
    assert.match(
      await refuse({ kind: "savedStep", mode: "create", name: "Tell", fields }),
      /“Tell” needs Slack/,
    );
    assert.match(await refuse(link), /Slack is not connected\. Connect it/);
  }

  // Nobody answers at Slack. The saved tokens are enough.
  await save(BOT, "xoxb-good");
  const { system, data } = await say({ reply: "Hello." });
  assert.match(system, GUIDE);
  assert.deepEqual(data.slack.channels, []);
  assert.notEqual(data.slack.connection, "Connected");
  assert.match((await say({ reply: "Hi." }, 200, null)).system, GUIDE);
  const [settings, list, request] = await read(...slack);
  assert.deepEqual(settings.channels, []);
  assert.deepEqual(list.items, []);
  assert.equal(request, null);
  assert.deepEqual(views().slice(-3), ["slack", "requests", "request"]);
  assert.equal((await read(template))[0].trigger, "slack");
  const { preview } = await propose(both);
  assert.match(
    preview.impact.warnings.join("\n"),
    /No Slack channel is linked to this project/,
  );
});

test("Steps of a disconnected Slack stay, and Assistant can work around them", async (t) => {
  const f = await setup(t);
  const { say, save, refuse, propose, apply, snapshot, sql } = f;
  const flow = async (name = repo) =>
    JSON.parse((await snapshot()).projects.find((p) => p.repo === name).graph);
  await save(APP, "xapp-1-A1-x");
  await save(BOT, "xoxb-good");
  await apply((await propose(both)).preview);

  // A plan from before the change cannot add what needs Slack now.
  const more = { ...tell, id: "tell-late", name: "Tell late" };
  const late = await propose({
    kind: "addStep",
    after: "ok",
    branch: "yes",
    step: more,
  });
  await save(BOT, null);
  assert.match(
    (await apply(late.preview, 400)).error,
    /“Tell late” needs Slack/,
  );

  const { system, data } = await say({ reply: "Hello." });
  assert.match(system, LEFT);
  assert.doesNotMatch(system, GUIDE);
  assert.equal(data.slack, undefined);
  assert.deepEqual(
    data.workflow.steps.map((s) => s.type),
    ["approval", "define", "approval", "notify"],
  );
  const second = { ...tell, id: "tell-2", name: "Tell again" };
  assert.match(
    await refuse({ kind: "addStep", after: "ok", branch: "yes", step: second }),
    /“Tell again” needs Slack/,
  );
  await apply(
    (
      await propose({
        kind: "step",
        name: "Confirm",
        fields: { instructions: "Is it ready?" },
      })
    ).preview,
  );
  assert.equal((await flow()).steps.length, 4);
  await apply((await propose({ kind: "removeTrigger", id: "slack" })).preview);
  assert.deepEqual(
    (await flow()).steps.map((s) => s.instructions),
    ["Is it ready?"],
  );
  assert.doesNotMatch((await say({ reply: "Hello." })).system, /slack/i);

  // The map shows the two steps of a linked channel, so Assistant does too.
  await f.call("projects", { repo: "org/linked" });
  sql(
    "INSERT INTO slack_links(repo,team,channel,requesters,approvers,prompt,enabled) VALUES('org/linked','T1','C1','U1','U1','Ask',1)",
  );
  const linked = await say({ reply: "Hello." }, 200, "org/linked");
  assert.match(linked.system, LEFT);
  assert.equal(linked.data.workflow.steps.length, 2);
  const after = { after: "Approve", branch: "yes", step: confirm };
  const { preview } = await say(
    { reply: "Please review.", actions: [{ kind: "addStep", ...after }] },
    200,
    "org/linked",
  );
  await apply(preview);
  assert.equal((await flow("org/linked")).steps.length, 3);
});
