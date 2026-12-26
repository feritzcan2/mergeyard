import test from "node:test";
import assert from "node:assert/strict";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "acme/payments";
const initial = {
  entry: "start",
  steps: [
    {
      id: "start",
      name: "Gözden geçir",
      agent: "approval",
      instructions: "Devam edelim mi?",
      yes: "end",
    },
    {
      id: "end",
      name: "Karar",
      agent: "approval",
      instructions: "Kapatılsın mı?",
    },
  ],
};
test("P24A · multiple edits on one draft, branch, convergence, new entry, no partial writes", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const path = "projects/" + repo + "/assistant";
  api.suggest("akışı kur", { kind: "workflow", flow: initial });
  const first = await api.ask(repo, "akışı kur");
  const next = (prev, message, extras = {}, status = 200) =>
    api.call(
      path,
      { thread: first.thread, prior: prev.id, message, ...extras },
      status,
    );
  const title =
    "iki kola bekleme ekle, aynı karara ulaşsın, birleşmede de kontrol olsun";
  const actions = [
    {
      kind: "addStep",
      after: "Gözden geçir",
      branch: "yes",
      step: { id: "a", agent: "wait", name: "Kısa mola", delayMinutes: 3 },
    },
    {
      kind: "newStep",
      step: {
        id: "b",
        agent: "wait",
        name: "Uzun mola",
        delayMinutes: 8,
        yes: "end",
      },
    },
    { kind: "step", name: "start", fields: { no: "Uzun mola" } },
    {
      kind: "newStep",
      step: {
        id: "deploy",
        agent: "approval",
        name: "Deploy onayı",
        instructions: "Ortam hazır mı?",
      },
    },
    { kind: "trigger", entry: "deploy", branch: "staging" },
  ];
  api.responses.set(title, {
    reply: "İki yol da Karar adımına bağlanıyor.",
    actions,
  });
  const { preview: second } = await next(first.preview, title);
  assert.equal(second.change.flow.steps.length, 5);
  assert.equal(second.change.flow.merged.branch, "staging");
  const pick = (p, id) => p.change.flow.steps.find((s) => s.id === id);
  assert.equal(pick(second, "a").yes, "end");
  assert.equal(pick(second, "b").yes, "end");
  assert.equal(pick(second, "start").no, "b");
  assert.equal(pick(second, "start").yes, "a");
  await api.apply(first.preview, 409);
  api.suggest("bu süre 15 olsun", {
    kind: "step",
    name: "@selected",
    fields: { delayMinutes: 15 },
  });
  const { preview: third } = await next(second, "bu süre 15 olsun", {
    focus: { step: "b", version: 0 },
  });
  assert.equal(pick(third, "b").delayMinutes, 15);
  assert.equal(pick(third, "a").delayMinutes, 3);
  assert.equal(api.sql("select count(*) from workflows"), "0");
  assert.equal(api.sql("select count(*) from runs"), "0");
  api.responses.set("yarım yamalak", {
    reply: "Hata",
    actions: [
      { kind: "step", name: "a", fields: { delayMinutes: 90 } },
      { kind: "step", name: "b", fields: { yes: "start" } },
    ],
  });
  await next(third, "yarım yamalak", {}, 400);
  const askCount = api.requests.length;
  await next(
    third,
    "bilinmeyen adım",
    { focus: { step: "not-in-draft", version: 0 } },
    409,
  );
  assert.equal(api.requests.length, askCount);
  api.suggest("haritayı göster", { kind: "inspect", view: "workflow" });
  const retained = await next(third, "haritayı göster");
  assert.equal(retained.preview.id, third.id);
  assert.equal(pick(retained.preview, "a").delayMinutes, 3);
  await api.apply(third);
  assert.equal(api.sql("select count(*) from workflows"), "1");
  assert.equal(api.sql("select count(*) from assistant_changes"), "1");
  assert.equal(api.sql("select count(*) from runs"), "0");
  assert.equal(
    JSON.parse((await api.snapshot()).projects[0].graph).steps.length,
    5,
  );
  assert.deepEqual(api.other, []);
});

test("P24A · edits cannot smuggle an additional change or circumvent approval", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const create = { kind: "workflow", flow: initial };
  const puts = { kind: "step", name: "start", fields: { yes: "Karar" } };
  for (const payload of [
    { action: create, actions: [puts] },
    { actions: [create, create] },
    {
      actions: [
        create,
        { kind: "step", name: "start", fields: { identity: {} } },
      ],
    },
    { actions: [create, ...Array(32).fill(puts)] },
    {
      actions: [
        create,
        {
          kind: "newStep",
          step: {
            id: "start",
            name: "collision",
            agent: "wait",
            delayMinutes: 5,
          },
        },
      ],
    },
  ]) {
    api.responses.set("forge", { reply: "attempt", ...payload });
    await api.ask(repo, "forge", 400);
    assert.equal(api.sql("select count(*) from workflows"), "0");
  }
});

test("P24A · keep declared order on both outlets and identify a failed edit", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  await api.call("workflows", { repo, version: 0, flow: initial });
  const insert = (id, branch) => ({
    kind: "addStep",
    after: "@selected",
    branch,
    step: { id, name: id, agent: "wait", delayMinutes: 2 },
  });
  const actions = [
    insert("A", "yes"),
    insert("B", "yes"),
    insert("C", "no"),
    insert("D", "no"),
  ];
  const send = (actions, status = 200) => {
    api.responses.set("sırasıyla", { reply: "Öneri", actions });
    return api.call(
      "projects/" + repo + "/assistant",
      { message: "sırasıyla", focus: { step: "start", version: 1 } },
      status,
    );
  };
  const failed = await send(
    [
      ...actions,
      { kind: "step", name: "Bilinmeyen", fields: { name: "Other" } },
    ],
    400,
  );
  assert.match(failed.error, /Edit 5 of 5.*Bilinmeyen.*A, B/);
  const { preview } = await send(actions);
  const nodes = Object.fromEntries(
    preview.change.flow.steps.map((s) => [s.id, s]),
  );
  assert.equal(nodes.start.yes, "A");
  assert.equal(nodes.A.yes, "B");
  assert.equal(nodes.B.yes, "end");
  assert.equal(nodes.start.no, "C");
  assert.equal(nodes.C.yes, "D");
  assert.equal(nodes.D.yes, null);
  assert.equal((await api.snapshot()).projects[0].workflow, 1);
});
