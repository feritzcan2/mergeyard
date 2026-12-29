import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";
import { addAgent } from "./fixture.mjs";

const repo = "internal/invoices";
const other = "other/calendar";
const path = "projects/" + repo + "/assistant";
const hold = {
  id: "hold",
  name: "Check payment",
  type: "approval",
  instructions: "Approve the invoice?",
};
const create = { kind: "workflow", flow: { entry: hold.id, steps: [hold] } };
const insert = {
  kind: "addStep",
  after: "@selected",
  branch: "yes",
  step: { id: "later", type: "wait", delayMinutes: 3, name: "Pause" },
};
const revise = { kind: "revise", fields: { delayMinutes: 5 } };

test("P22C · select an existing step, insert and correct a draft in conversation, then confirm exactly once", async (t) => {
  const { call, ask, apply, suggest, requests, snapshot, sql } =
    await assistantServer(t);
  await call("projects", { repo });
  suggest("Başlat", create);
  const first = await ask(repo, "Başlat");
  await apply(first.preview);
  const { thread } = first;
  const focus = { step: hold.id, version: 1 };
  suggest("Bunun ardından üç dakika bekle", insert);
  const second = await call(
    path,
    { message: "Bunun ardından üç dakika bekle", thread, focus },
    200,
  );
  assert.equal(second.preview.change.flow.steps[1].delayMinutes, 3);
  suggest("Beş dakika olsun", revise);
  const third = await call(
    path,
    { message: "Beş dakika olsun", focus, thread, prior: second.preview.id },
    200,
  );
  const [before, after] = third.preview.change.flow.steps;
  assert.equal(before.instructions, hold.instructions);
  assert.equal(before.yes, after.id);
  assert.equal(after.delayMinutes, 5);
  assert.equal(third.preview.change.version, 1);
  await apply(second.preview, 409);
  const yes = await call(
    path,
    { message: "Evet, uygula!", focus, thread, prior: third.preview.id },
    200,
  );
  assert.match(yes.reply, /Save workflow/);
  assert.deepEqual(yes.preview, third.preview);
  assert.equal((await snapshot()).projects[0].workflow, 1);
  assert.equal(sql("SELECT count(*) FROM assistant_changes"), "1");
  await apply(third.preview);
  await apply(third.preview, 409);
  const p = (await snapshot()).projects[0];
  assert.equal(p.workflow, 2);
  assert.equal(JSON.parse(p.graph).steps[1].delayMinutes, 5);
  assert.deepEqual(
    requests.map((r) => r.messages[0]),
    ["Başlat", "Bunun ardından üç dakika bekle", "Beş dakika olsun"].map(
      (content) => ({ role: "user", content }),
    ),
  );
  const [a, b, c] = requests.map(assistantData);
  assert.equal(a.version, 0);
  assert.equal(b.selectedStep.instructions, hold.instructions);
  assert.equal(c.draft.steps[1].name, "Pause");
  assert.equal(c.workflow.steps.length, 1);
  assert.equal(c.lastEdited, "later");
  assert.equal(c.history.at(-1).message, "Bunun ardından üç dakika bekle");
  assert.doesNotMatch(
    JSON.stringify(requests),
    /other\/calendar|[a-f0-9]{8}-[a-f0-9]{4}-/,
  );
});

test("P22C · reject mismatched selection, version, prior proposal, thread, project or device", async (t) => {
  const { call, ask, apply, suggest, admin2, requests } =
    await assistantServer(t);
  for (const project of [repo, other])
    await call("projects", { repo: project });
  suggest("create", create);
  const first = await ask(repo, "create");
  const thread = first.thread,
    prior = first.preview.id;
  const input = { message: "revise", thread, prior };
  await call(path, { ...input, thread: undefined }, 409);
  await call(path, { ...input, prior: "not-my-preview" }, 409);
  await call(path, input, 409, admin2);
  await call("projects/" + other + "/assistant", input, 409);
  await call(
    path,
    { message: "missing", focus: { step: "hold", version: 0 } },
    409,
  );
  await apply(first.preview);
  await call(path, input, 409);
  await call(
    path,
    { message: "revise", focus: { step: "hold", version: 2 } },
    409,
  );
  await call(
    path,
    { message: "revise", focus: { step: "missing", version: 1 } },
    409,
  );
  assert.equal(requests.length, 1);
  suggest("revise", revise);
  await call(path, { message: "revise", thread }, 400);
  suggest("here", insert);
  await call(path, { message: "here", thread }, 400);
  const focused = await call(
    path,
    { message: "here", thread, focus: { step: "hold", version: 1 } },
    200,
  );
  await call("workflows", {
    repo,
    version: 1,
    flow: { entry: "hold", steps: [{ ...hold, name: "changed elsewhere" }] },
  });
  const n = requests.length;
  await call(
    path,
    { message: "revise", thread, prior: focused.preview.id },
    409,
  );
  await call(
    path,
    { message: "here", thread, focus: { step: "hold", version: 1 } },
    409,
  );
  assert.equal(requests.length, n);
  await apply(focused.preview, 409);
});

test("P25 · share details of the selected linked step, keep agent internals private and require explicit detachment", async (t) => {
  const api = await assistantServer(t);
  const { ask, call, apply, suggest, snapshot, requests } = api;
  await call("projects", { repo });
  const actor = await addAgent(api, api.cookie);
  const instructions = "Validate invoice rounding";
  await call("profiles", {
    name: "Calculations",
    version: 0,
    step: {
      type: "read",
      id: "answer",
      name: "Check amounts",
      actor,
      instructions,
    },
  });
  suggest("use a shared step", {
    kind: "workflow",
    flow: {
      entry: "amounts",
      steps: [{ saved: "Calculations", id: "amounts", name: "Local check" }],
    },
  });
  const { preview, thread } = await ask(repo, "use a shared step");
  let s = preview.change.flow.steps[0];
  assert.equal(s.actor, actor);
  assert.equal(s.instructions, instructions);
  assert.equal(s.name, "Local check");
  assert.deepEqual(s.origin, {
    name: "Calculations",
    linked: true,
    version: 1,
  });
  await apply(preview);
  const focus = { step: "amounts", version: 1 };
  const action = {
    kind: "step",
    name: "@selected",
    fields: { instructions: "Do this here only." },
  };
  suggest("edit", action);
  await call(path, { message: "edit", thread, focus }, 400);
  suggest("local", { kind: "detach", name: "@selected" });
  const draft = await call(path, { message: "local", thread, focus }, 200);
  assert.match(draft.preview.impact.warnings.join(" "), /Stops following/);
  const next = await call(
    path,
    { message: "edit", thread, focus, prior: draft.preview.id },
    200,
  );
  await apply(next.preview);
  const state = await snapshot();
  s = JSON.parse(state.projects[0].graph).steps[0];
  assert.equal(s.origin, undefined);
  assert.equal(s.actor, actor);
  assert.equal(s.instructions, action.fields.instructions);
  assert.equal(JSON.parse(state.profiles[0].body).instructions, instructions);
  const first = assistantData(requests[0]);
  assert.equal(first.selectedStep, undefined);
  assert.doesNotMatch(
    JSON.stringify(first),
    /Calculations|Validate invoice rounding/,
  );
  const selected = assistantData(requests[1]).selectedStep;
  assert.equal(selected.saved, "Calculations");
  assert.equal(selected.actor, "Test agent");
  assert.equal(selected.instructions, instructions);
  assert.equal(assistantData(requests.at(-1)).selectedStep.saved, undefined);
  assert.doesNotMatch(
    JSON.stringify(requests),
    /Review carefully|[a-f0-9]{8}-[a-f0-9]{4}-/,
  );
});

test("P22C · compose before the first save, resolve implicit agent and named input locally", async (t) => {
  const api = await assistantServer(t);
  const { ask, call, apply, suggest, snapshot } = api;
  await call("projects", { repo });
  const actor = await addAgent(api, api.cookie);
  suggest("first", create);
  const base = await ask(repo, "first");
  const step = {
    id: "analyze",
    type: "read",
    name: "Check records",
    actor: "@only",
    inputs: [hold.name],
    instructions: "Inspect the ledger",
  };
  suggest("read", { ...insert, step });
  const next = await call(
    path,
    { message: "read", thread: base.thread, prior: base.preview.id },
    200,
  );
  assert.equal(next.preview.change.flow.steps[1].actor, actor);
  assert.deepEqual(next.preview.change.flow.steps[1].inputs, ["hold"]);
  await apply(next.preview);
  assert.equal((await snapshot()).projects[0].workflow, 1);
  await call("agents", {
    version: 0,
    name: "Another",
    agent: { model: "fixture", expertise: "Check totals" },
  });
  const err = await call(
    path,
    { message: "read", focus: { step: "hold", version: 1 } },
    400,
  );
  assert.match(err.error, /Another.*Test agent/);
  suggest("bad", {
    ...insert,
    step: { ...step, origin: { name: "Other", version: 1, linked: true } },
  });
  await call(
    path,
    { message: "bad", focus: { step: "hold", version: 1 } },
    400,
  );
});

test("P22C · invalid turns and questions keep the last good draft until explicitly discarded", async (t) => {
  const { call, ask, suggest, apply, snapshot, responses, admin2 } =
    await assistantServer(t);
  await call("projects", { repo });
  suggest("first", create);
  const a = await ask(repo, "first");
  const thread = a.thread;
  suggest("insert", insert);
  const b = await call(
    path,
    { message: "insert", thread, prior: a.preview.id },
    200,
  );
  const reply = (message, status = 200) =>
    call(path, { message, thread, prior: b.preview.id }, status);
  responses.set("failed", 503);
  await reply("failed", 502);
  suggest("typo", { kind: "step", name: "mistyped", fields: { name: "Wait" } });
  const typo = await reply("typo", 400);
  assert.match(typo.error, /mistyped.*Check payment.*Pause/);
  suggest("tell me", { kind: "inspect", view: "workflow" });
  const info = await reply("tell me");
  assert.match(
    info.reply,
    /Proposed workflow.*\nPull request → Check payment\nCheck payment · Approval\n +Yes → Pause · No → End\nPause · Wait/,
  );
  assert.equal(info.preview.id, b.preview.id);
  const plain = await reply("question");
  assert.equal(plain.preview.id, b.preview.id);
  suggest("fix", revise);
  const c = await reply("fix");
  assert.deepEqual(c.preview.impact.projects[0].steps, [
    "Check payment",
    "Pause",
  ]);
  await call("changes/discard", { repo, id: c.preview.id }, 204, admin2);
  await call("changes/discard", { repo, id: b.preview.id });
  await apply(c.preview);
  assert.equal(
    JSON.parse((await snapshot()).projects[0].graph).steps[1].delayMinutes,
    5,
  );
  const d = await ask(repo, "first", 200, thread);
  await call("changes/discard", { repo, id: d.preview.id });
  await apply(d.preview, 409);
  await call(path, { message: "fix", thread, prior: d.preview.id }, 409);
});

test("P22C · changes in a second window invalidate an older suggestion without affecting unrelated scopes", async (t) => {
  const { call, ask, suggest, apply, snapshot } = await assistantServer(t);
  await call("projects", { repo });
  suggest("open", create);
  const a = await ask(repo, "open");
  const b = await ask(repo, "open");
  const conflict = await call(
    path,
    { message: "continue", thread: a.thread, prior: a.preview.id },
    409,
  );
  assert.match(conflict.error, /another tab/);
  await apply(a.preview, 409);
  await apply(b.preview);
  suggest("max", {
    kind: "project",
    operation: { type: "developers", add: ["dev2"] },
  });
  const op = await ask(repo, "max", 200, b.thread);
  // Only a workflow has steps to revise.
  suggest("revise", revise);
  const error = await call(
    path,
    { message: "revise", thread: b.thread, prior: op.preview.id },
    400,
  );
  assert.match(error.error, /Choose a step in the pending workflow/);
  await apply(op.preview);
  assert.equal((await snapshot()).projects[0].revision, 2);
});

test("P22D · recover by device and scope, and stop only the matching turn before a late answer", async (t) => {
  const {
    call,
    ask,
    apply,
    suggest,
    responses,
    origin,
    cookie,
    admin2,
    login,
    requests,
    snapshot,
  } = await assistantServer(t);
  for (const name of [repo, other]) await call("projects", { repo: name });
  const read = async (token = cookie, project = repo, status = 200) => {
    const res = await fetch(
      origin + "/api/v1/projects/" + project + "/assistant",
      { headers: { cookie: token } },
    );
    assert.equal(res.status, status);
    if (status === 200) {
      assert.equal(res.headers.get("cache-control"), "no-store");
      return res.json();
    }
  };
  assert.deepEqual(await read(), {});
  suggest("build the first draft", create);
  const a = await ask(repo, "build the first draft");
  assert.deepEqual(await read(), {
    thread: a.thread,
    preview: a.preview,
    history: [{ message: "build the first draft", reply: a.reply }],
  });
  assert.deepEqual(await read(admin2), {});
  assert.deepEqual(await read(cookie, other), {});
  assert.equal(requests.length, 1);
  let release, seen;
  const started = new Promise((resolve) => (seen = resolve));
  responses.set(
    "delayed insert",
    () =>
      new Promise((resolve) => {
        seen();
        release = () => resolve({ reply: "late", action: insert });
      }),
  );
  const turn = "a81532a5-06e0-41f3-987d-8a03ba194ccc";
  const late = call(
    path,
    { message: "delayed insert", thread: a.thread, prior: a.preview.id, turn },
    409,
  );
  await started;
  const current = await call(path + "/stop", { turn }, 200);
  assert.deepEqual(current.preview, a.preview);
  release();
  await late;
  assert.equal((await read()).preview.id, a.preview.id);
  assert.equal((await snap()).workflow, 0);
  async function snap() {
    return (await snapshot()).projects.find((p) => p.repo === repo);
  }
  const { code } = await call("devices/invite", { name: "Viewer", repo }, 200);
  const viewer = await login(code);
  await read(viewer, repo, 403);
  await call(path + "/stop", { turn }, 403, viewer);
  await call("changes/discard", { repo, id: a.preview.id }, 403, viewer);
  await apply(a.preview, 403, viewer);
  await apply(a.preview);
  assert.equal((await read()).preview, null);
  assert.equal((await snap()).workflow, 1);
  const b = await ask(repo, "build the first draft", 400, a.thread);
  assert.match(b.error, /already/);
  assert.equal((await read()).preview, null);
});

test("P25 · an in-flight workflow revision cannot restore a discarded setup plan", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  api.responses.set("Suggest a plan", {
    reply: "Review.",
    actions: [
      create,
      { kind: "project", operation: { type: "developers", add: ["dev2"] } },
    ],
  });
  const { thread, preview } = await api.ask(repo, "Suggest a plan");
  assert.equal(preview.groups[0].items.length, 2);
  let release, seen;
  const started = new Promise((resolve) => (seen = resolve));
  api.responses.set(
    "Insert a pause",
    () =>
      new Promise((resolve) => {
        release = () => resolve({ reply: "Review.", action: insert });
        seen();
      }),
  );
  const inflight = api.call(
    path,
    { message: "Insert a pause", thread, prior: preview.id },
    409,
  );
  await started;
  await api.call("changes/discard", { repo, id: preview.id });
  release();
  await inflight;
  const current = await fetch(api.origin + "/api/v1/" + path, {
    headers: { cookie: api.cookie },
  });
  assert.equal(current.status, 200);
  assert.ok(!(await current.json()).preview);
  await api.apply(preview, 409);
  assert.equal(api.sql("select count(*) from workflows"), "0");
  assert.equal(api.sql("select count(*) from scopes where revision>1"), "0");
});

test("shows the steps of the turn in progress to its device only, and deletes them with it", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const steps = async (token = api.cookie, status = 200) => {
    const res = await fetch(api.origin + "/api/v1/" + path + "/activity", {
      headers: { cookie: token },
    });
    assert.equal(res.status, status);
    return status === 200 ? res.json() : undefined;
  };
  const said = (type, part) => ({ type, message: { content: [part] } });
  const use = (id, name, input) =>
    said("assistant", { type: "tool_use", id, name, input });
  api.computer.events = () => [
    said("assistant", { type: "text", text: "I look at the workflow." }),
    use("1", "Bash", { command: "git log -1" }),
    said("user", { type: "tool_result", tool_use_id: "1", content: "abc" }),
    use("2", "mcp__mergeyard__read", { view: "workflow" }),
  ];
  const turn = "a81532a5-06e0-41f3-987d-8a03ba194ccd";
  for (const stopped of [false, true]) {
    let release, seen;
    const started = new Promise((resolve) => (seen = resolve));
    const message = "What runs here? " + stopped;
    api.responses.set(
      message,
      () =>
        new Promise((resolve) => {
          release = () => resolve({ reply: "Nothing." });
          seen();
        }),
    );
    assert.deepEqual(await steps(), []);
    const answer = api.call(path, { message, turn }, stopped ? 409 : 200);
    await started;
    // The model can be asked before the last line is recorded.
    let seenSteps = [];
    for (let i = 0; i < 100 && seenSteps.length < 4; i++) {
      seenSteps = await steps();
      await delay(20);
    }
    assert.deepEqual(
      seenSteps.map((s) => [s.kind, s.title, s.body, s.ok]),
      [
        ["tool", "Get the latest code on Desk", "", true],
        ["note", "I look at the workflow.", "", true],
        ["command", "git log -1", "abc", true],
        ["tool", "read workflow", null, null],
      ],
    );
    assert.deepEqual(await steps(api.admin2), []);
    if (stopped) await api.call(path + "/stop", { turn }, 200);
    else release();
    await answer;
    release();
    assert.deepEqual(await steps(), []);
    assert.equal(api.sql("SELECT count(*) FROM assistant_steps"), "0");
  }
  const { code } = await api.call(
    "devices/invite",
    { name: "Viewer", repo },
    200,
  );
  await steps(await api.login(code), 403);
});

test("the next message finds the folder of the conversation again", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const ops = (name) => api.computer.ops.filter((o) => o.op === name);
  const until = async (what, ready) => {
    for (let i = 0; !ready(); i++) {
      assert(i < 150, what);
      await delay(20);
    }
  };
  let gone = false;
  api.computer.shell = () => ({ code: gone ? 1 : 0, out: "" });
  const say = async (message, thread) => {
    api.responses.set(message, () => ({ reply: "Fine." }));
    return (await api.call(path, { message, thread }, 200)).thread;
  };
  const thread = await say("First");
  await say("Second", thread);
  assert.equal(ops("open").length, 1);
  assert.equal(ops("close").length, 0);
  assert.equal(new Set(ops("claude").map((o) => o.key)).size, 1);

  // Without its container it opens a new one.
  gone = true;
  await say("Third", thread);
  await until("The old folder stays", () => ops("close").length === 1);
  assert.equal(ops("open").length, 2);
  gone = false;

  // A new chat has nothing of the old one.
  await api.call(path + "/stop", { thread }, 200);
  await until("The old folder stays", () => ops("close").length === 2);
  await say("Fourth");
  assert.equal(ops("open").length, 3);
});
