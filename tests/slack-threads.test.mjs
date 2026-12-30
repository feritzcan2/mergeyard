// Messages of one task stay in one thread, go to whoever has a role in it, and
// people answer with words or a choice. Slack and GitHub are local.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { acceptHeld, addAgent } from "./fixture.mjs";
import { repo, said, workspace } from "./slack-fixture.mjs";

const role = (role) => ({ integration: "slack", role });
const alan = {
  integration: "slack",
  team: "T10001",
  id: "U10002",
  name: "Alan",
};
const slackPerson = (subject) => ({
  provider: "slack",
  namespace: "T10001",
  subject,
});

async function setup(t, steps, entry, agent) {
  const f = await workspace(t);
  if (agent) {
    const actor = await addAgent(f.api, f.cookie);
    steps = steps.map((s) => (s.type === "read" ? { ...s, actor } : s));
    f.mock.answer = agent;
  }
  f.mock.files = { "export.js": "old" };
  const windows = [];
  f.mock.other = (req, res, raw) => {
    const path = new URL(req.url, "http://local").pathname;
    const send = (body) => {
      res.end(JSON.stringify({ ok: true, ...body }));
      return true;
    };
    if (path === "/api/conversations.open")
      return send({ channel: { id: "D" + JSON.parse(raw).users.slice(1) } });
    if (path === "/api/views.open") {
      windows.push(JSON.parse(raw));
      return send({});
    }
    return false;
  };
  const night = {
    on: "schedule",
    id: "night",
    every: 1440,
    zone: "Europe/Berlin",
    entry,
  };
  const eventually = async (check) => {
    for (let i = 0; i < 200; i++) {
      const found = await check();
      if (found) return found;
      await acceptHeld(f.api, f.cookie, (await f.snap()).runs);
      await delay(50);
    }
    assert.fail(
      f.api.sql(
        "SELECT * FROM questions; SELECT id,state,result FROM runs; SELECT * FROM slack_threads; SELECT code,detail FROM problems",
      ) + JSON.stringify(f.mock.posted, null, 1),
    );
  };
  await f.call("workflows", {
    repo,
    version: 0,
    flow: { entry: "", triggers: [night], steps },
  });
  await f.call("policy", { repo, watch: true });
  const begin = () =>
    f.call("schedules/night/run", { repo, version: 1, key: randomUUID() });
  const waiting = async () =>
    (await f.snap()).runs.find((r) => r.state === "Awaiting approval");
  const task = async (id) =>
    (
      await fetch(f.api.origin + "/api/v1/tasks/" + id, {
        headers: { cookie: f.cookie },
      })
    ).json();
  // Sends the window that the button opened.
  const submit = (view, text, user) =>
    f.mock.event("interactive", {
      type: "view_submission",
      team: { id: "T10001" },
      user: { id: user },
      view: {
        ...view,
        state: { values: { answer: { text: { value: text } } } },
      },
    });
  return { ...f, windows, eventually, begin, waiting, task, submit };
}

test("a question follows the owner, takes words and choices, and everything stays in one thread", async (t) => {
  const f = await setup(
    t,
    [
      {
        id: "why",
        name: "Ask why",
        type: "approval",
        instructions: "Why is it needed?",
        recipient: role("owner"),
        reply: { type: "text" },
        yes: "where",
      },
      {
        id: "where",
        name: "Ask where",
        type: "approval",
        instructions: "Which region?",
        recipient: alan,
        reply: { type: "choice", choices: ["EU", "US"] },
        yes: "check",
      },
      {
        id: "check",
        name: "Is it the EU?",
        type: "condition",
        condition: {
          mode: "all",
          rules: [
            {
              field: "output",
              step: "where",
              key: "answer",
              op: "equals",
              value: "EU",
            },
          ],
        },
        yes: "tell",
      },
      {
        id: "tell",
        name: "Tell the owner",
        type: "notify",
        instructions: "## Result\nIt is **done**.",
        recipient: role("owner"),
        inputs: ["why", "where"],
      },
    ],
    "why",
  );
  await f.begin();
  // A schedule has no owner, so the question waits in the app.
  let run = await f.eventually(f.waiting);
  assert.match(run.result, /The task has no owner/);
  assert.deepEqual(run.wants, { type: "text" });
  assert.equal(f.mock.posted.length, 0);

  // It goes to the owner once there is one, and on to the next one.
  f.api.sql(
    "INSERT OR IGNORE INTO slack_names VALUES('U10001','Ada Lovelace'),('U10002','Alan')",
  );
  const owner = (person) =>
    f.call("tasks/" + run.task, { role: "owner", person });
  await owner(slackPerson("U10001"));
  const first = await f.eventually(() => f.mock.posted[0]);
  assert.equal(first.channel, "D10001");
  assert.equal((await f.waiting()).result, "Why is it needed?");
  await owner(slackPerson("U10002"));
  const second = await f.eventually(() => f.mock.posted[1]);
  assert.equal(second.channel, "D10002");
  assert.equal(second.thread_ts, undefined);
  const replaced = await f.eventually(() => f.mock.updated[0]);
  assert.equal(replaced.ts, first.ts);
  assert.equal(replaced.text, "This question went to somebody else.");

  // The first person has no window any more, and nobody opens another's.
  await f.press(first, "Answer", "U10001");
  await f.press(second, "Answer", "U10001");
  await f.press(second, "Answer", "U10002");
  const [{ view, trigger_id }] = await f.eventually(
    () => f.windows.length && f.windows,
  );
  await delay(200);
  assert.equal(f.windows.length, 1);
  assert.equal(trigger_id, "press");
  assert.equal(view.blocks[1].element.max_length, 1000);
  await f.submit(view, "Not mine", "U10001");
  // Letters with more than one byte count once.
  const long = "ü".repeat(900);
  await f.submit(view, "  The *old* one\nis slow " + long, "U10002");
  const third = await f.eventually(() => f.mock.posted[2]);
  assert.equal(
    f.mock.updated[1].text,
    "Answered by Alan: The *old* one\nis slow " + long,
  );

  // The next question goes under the first message and names the person.
  assert.equal(third.channel, "D10002");
  assert.equal(third.thread_ts, second.ts);
  assert.deepEqual(third.blocks[0].elements[0].elements[0], {
    type: "user",
    user_id: "U10002",
  });
  assert.deepEqual(
    third.blocks.at(-1).elements.map((b) => b.text.text),
    ["EU", "US", "Decline"],
  );
  // An answer in the app needs one of the choices.
  run = await f.eventually(f.waiting);
  const path = `runs/${run.id}/answer`;
  await f.call(path, { sha: run.sha, yes: true }, 400);
  await f.call(path, { sha: run.sha, yes: true, text: "Asia" }, 400);
  await f.press(third, "EU", "U10002");

  const last = await f.eventually(() => f.mock.posted[3]);
  assert.equal(last.thread_ts, second.ts);
  assert.equal(last.blocks[1].type, "header");
  assert.equal(last.blocks[1].text.text, "Result");
  assert.match(
    JSON.stringify(last.blocks),
    /Why is it needed\?\\n\\nAnswer: The .*Which region\?\\n\\nAnswer: EU/,
  );
  await f.eventually(
    () =>
      f.api.sql("SELECT state FROM runs ORDER BY id DESC LIMIT 1") === "Done",
  );
  const { sections } = await f.task(run.task);
  assert.deepEqual(
    sections.map((s) => [s.name, s.facts.map((x) => [x.label, x.text])]),
    [
      [
        "Slack",
        [
          ["Thread", "Ada Lovelace"],
          ["Thread", "Alan"],
        ],
      ],
    ],
  );
  // The next start is another task with a thread of its own.
  await f.begin();
  await f.eventually(f.waiting);
  assert.notEqual((await f.waiting()).task, run.task);
});

test("a message to a role that nobody has is skipped, and what Slack refuses goes out as plain words", async (t) => {
  const support = { ...alan, id: "C10002", name: "#support" };
  const f = await setup(
    t,
    [
      {
        id: "owner",
        name: "Tell the owner",
        type: "notify",
        instructions: "Hi",
        recipient: role("owner"),
        yes: "one",
      },
      {
        id: "one",
        name: "First",
        type: "notify",
        instructions: "# One\n- a",
        recipient: support,
        yes: "two",
      },
      {
        id: "two",
        name: "Second",
        type: "notify",
        instructions: "Two",
        recipient: support,
      },
    ],
    "owner",
  );
  f.mock.refuse = (body) =>
    body.blocks.some((b) => b.type === "header") && "invalid_blocks";
  await f.begin();
  const two = await f.eventually(() => f.mock.posted[1]);
  const one = f.mock.posted[0];
  assert.match(said(one), /^org\/repo · Schedule [^]*\n# One\n- a$/);
  assert.equal(two.thread_ts, one.ts);
  // Only a person is named, not a channel.
  assert.match(said(two), /^org\/repo/);
  assert.match(
    f.api.sql("SELECT state||' '||result FROM runs ORDER BY id LIMIT 1"),
    /^Skipped No message sent\. The task has no owner/,
  );
});

test("declining a question for words takes the No path, and the project can be deleted", async (t) => {
  const f = await setup(
    t,
    [
      {
        id: "ask",
        name: "Ask",
        type: "approval",
        instructions: "Which region?",
        recipient: alan,
        reply: { type: "text" },
        no: "was",
      },
      {
        id: "was",
        name: "Was it declined?",
        type: "condition",
        condition: {
          mode: "all",
          rules: [{ field: "outcome", step: "ask", op: "equals", value: "no" }],
        },
        yes: "pause",
      },
      { id: "pause", name: "Pause", type: "wait", delayMinutes: 60 },
    ],
    "ask",
  );
  await f.begin();
  await f.press(await f.eventually(() => f.mock.posted[0]), "Decline", alan.id);
  await f.eventually(
    () =>
      f.api.sql("SELECT state FROM runs ORDER BY id DESC LIMIT 1") ===
      "Waiting",
  );
  assert.equal(f.api.sql("SELECT count(*) FROM slack_threads"), "1");
  await f.call("projects/delete", { repo });
  assert.equal(f.api.sql("SELECT count(*) FROM slack_threads"), "0");
});

test("an answer does not count once somebody else was asked instead", async (t) => {
  const f = await setup(
    t,
    [
      {
        id: "ask",
        name: "Ask",
        type: "approval",
        instructions: "Go on?",
        recipient: role("owner"),
      },
    ],
    "ask",
  );
  await f.begin();
  const run = await f.eventually(f.waiting);
  f.api.sql(
    "INSERT OR IGNORE INTO slack_names VALUES('U10001','Ada Lovelace'),('U10002','Alan')",
  );
  const owner = (id) =>
    f.call("tasks/" + run.task, { role: "owner", person: slackPerson(id) });
  await owner("U10001");
  const first = await f.eventually(() => f.mock.posted[0]);
  await owner("U10002");
  await f.press(first, "Approve", "U10001");
  const second = await f.eventually(() => f.mock.posted[1]);
  await delay(700);
  assert.equal((await f.waiting())?.id, run.id);
  await f.press(second, "Approve", "U10002");
  await f.eventually(
    () => f.api.sql("SELECT device FROM approvals") === "slack:U10002",
  );
});

test("a reply belongs to an approval, and its choices are checked", async (t) => {
  const f = await workspace(t);
  const step = (extra) => ({
    id: "ask",
    name: "Ask",
    type: "approval",
    instructions: "Where?",
    ...extra,
  });
  const save = (steps, status) =>
    f.call(
      "workflows",
      { repo, version: 0, flow: { entry: "ask", steps } },
      status,
    );
  const choice = (...choices) => ({ reply: { type: "choice", choices } });
  await save([step(choice("EU"))], 400);
  await save([step(choice("EU", "EU"))], 400);
  await save([step({ type: "command", reply: { type: "text" } })], 400);
  await save([step(choice("EU", "US"))]);
  // Assistant names the role in words.
  const plan = await f.propose({
    kind: "step",
    name: "ask",
    fields: { recipient: "Developer", reply: { type: "text" } },
  });
  await f.apply(plan);
  const { graph } = (await f.snap()).projects.find((p) => p.repo === repo);
  const [saved] = JSON.parse(graph).steps;
  assert.deepEqual(saved.recipient, role("developer"));
  assert.deepEqual(saved.reply, { type: "text" });
});

test("a message and a question include what the last agent says", async (t) => {
  const asked = [];
  const support = { ...alan, id: "C10002", name: "#support" };
  const f = await setup(
    t,
    [
      {
        id: "look",
        name: "Look",
        type: "read",
        instructions: "task:look",
        yes: "tell",
        no: "tell",
      },
      {
        id: "tell",
        name: "Tell",
        type: "notify",
        instructions: "It is done.",
        recipient: support,
        yes: "short",
      },
      {
        id: "short",
        name: "Tell shortly",
        type: "notify",
        instructions: "Only this.",
        onlyText: true,
        recipient: support,
        yes: "ask",
      },
      {
        id: "ask",
        name: "Ask",
        type: "approval",
        instructions: "Fix it?",
        recipient: alan,
      },
    ],
    "look",
    (payload) => {
      asked.push(payload.system);
      return { answer: false, report: "Long.", message: "**Two** bugs." };
    },
  );
  await f.begin();
  const question = await f.eventually(() => f.mock.posted[2]);
  assert.match(asked[0], /Include the string "message"/);
  const [told, short] = f.mock.posted;
  const words = (m) => JSON.stringify(m.blocks);
  assert.match(words(told), /It is done\..*"Two".* bugs\./);
  assert.doesNotMatch(words(told), /Long\.|Full report/);
  assert.doesNotMatch(words(short), /bugs/);
  assert.match(words(question), /Fix it\?.*"Two".* bugs\./);
  assert.equal((await f.waiting()).result, "Fix it?");
});
