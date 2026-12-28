// Assistant sees how the jobs of a project run and suggests other settings. They
// count once their test has passed.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const repo = "org/a";
const field = (id, name, kind = "text", about = "") => ({
  id,
  name,
  about,
  kind,
  example: "",
});
const ways = [
  { id: "folder", name: "Folder", about: "", agents: false, fields: [] },
  {
    id: "box",
    name: "Box",
    about: "Each job has a box.",
    agents: true,
    fields: [
      field("tools", "Tools"),
      field("deep", "Deep", "switch", "This opens the box."),
    ],
  },
  {
    id: "cloud",
    name: "Cloud",
    about: "",
    problem: "The cloud is closed.",
    agents: true,
    fields: [],
  },
];

async function setup(t) {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const { computer } = api;
  computer.check = () => ({
    code: 0,
    out: "{}",
    agents: [{ id: "claude", version: "1" }],
    ways,
  });
  computer.disconnect();
  const project = async () =>
    (await api.snapshot()).projects.find((p) => p.repo === repo);
  const until = async (what, ready) => {
    for (let i = 0; i < 200; i++) {
      const value = await ready();
      if (value) return value;
      await delay(50);
    }
    assert.fail("Stopped: " + what);
  };
  await until("the ways", async () =>
    (await api.snapshot()).computers[0].ways?.includes("cloud"),
  );
  const propose = async (operation, status) => {
    const message = "change " + JSON.stringify(operation);
    api.suggest(message, {
      kind: "project",
      operation: { type: "runsIn", ...operation },
    });
    return api.ask(repo, message, status);
  };
  const tried = (state) =>
    until("a test that " + state, async () => {
      const { tried } = await project();
      const value = tried && JSON.parse(tried);
      return value?.state === state && value;
    });
  const choice = async () => JSON.parse((await project()).choice ?? "null");
  return { api, computer, choice, propose, tried };
}

test("Assistant's settings count only after they passed", async (t) => {
  const { api, computer, choice, propose, tried } = await setup(t);
  for (const [operation, reason] of [
    [{}, /already in effect/],
    [{ way: "moon" }, /way must be one of folder, box, cloud/],
    [{ way: "cloud" }, /The cloud is closed/],
    [{ settings: { tools: "x" } }, /Folder has no setting tools/],
    [{ way: "box", settings: { deep: "yes" } }, /"on" or null/],
  ])
    assert.match((await propose(operation, 400)).error, reason);

  const first = { way: "box", settings: { tools: "bad", deep: "on" } };
  const { preview } = await propose(first);
  assert.deepEqual(preview.impact.fields, [
    { label: "Runs in", before: "Folder", after: "Box" },
    { label: "Tools", before: "Not set", after: "bad" },
    { label: "Deep", before: "Off", after: "On" },
  ]);
  const warnings = preview.impact.warnings.join("\n");
  assert.match(warnings, /the earlier settings stay/);
  assert.match(warnings, /Each job has a box\.\nDeep: This opens the box\./);
  // Nothing happens before the approval.
  assert.equal(computer.ops.filter((o) => o.op === "try").length, 0);

  let finish;
  computer.try = async (input, line) => {
    line("Looking for the tools");
    line("\tNo such tools");
    await new Promise((r) => (finish = r));
    return { code: 3, out: "The tools are missing." };
  };
  await api.apply(preview);
  await tried("running");
  assert.equal(await choice(), null);
  while (!finish) await delay(20);
  finish();
  const failed = await tried("failed");
  assert.deepEqual(failed.suggested, first);
  assert(failed.id);
  assert.equal(await choice(), null);
  assert.deepEqual(computer.ops.findLast((o) => o.op === "try").choice, first);

  // Assistant finds the cause in the steps. It sees names, never values.
  const secret = "very-secret-value";
  await api.call("projects/value", { repo, name: "FEED_TOKEN", value: secret });
  const answers = [{ reads: [{ view: "runsIn" }] }, { reply: "Found it." }];
  api.responses.set("Why?", () => answers.shift());
  const before = api.requests.length;
  await api.ask(repo, "Why?");
  const seen = JSON.stringify(api.requests.slice(before));
  const data = assistantData(api.requests[before]);
  assert.equal(data.runsIn.lastTest, "failed");
  assert.deepEqual(data.runsIn.now, { way: "folder", settings: {} });
  assert.match(seen, /No such tools/);
  assert.match(seen, /FEED_TOKEN/);
  assert.doesNotMatch(seen, /very-secret-value/);

  computer.try = () => ({ code: 0, out: "All there" });
  const good = { way: "box", settings: { tools: "good" } };
  await api.apply((await propose(good)).preview);
  await tried("passed");
  assert.deepEqual(await choice(), good);
  // What is not named stays as it is.
  const more = await propose({ settings: { deep: "on" } });
  assert.deepEqual(more.preview.impact.fields, [
    { label: "Deep", before: "Off", after: "On" },
  ]);
  await api.apply(more.preview);
  await tried("passed");
  for (let i = 0; !(await choice()).settings.deep && i < 100; i++)
    await delay(20);
  assert.deepEqual(await choice(), {
    way: "box",
    settings: { tools: "good", deep: "on" },
  });
});

test("a person's own settings win over a suggestion that is still tested", async (t) => {
  const { api, computer, choice, propose, tried } = await setup(t);
  let finish;
  computer.try = async (input) => {
    if (input.choice.settings.tools === "suggested")
      await new Promise((r) => (finish = r));
    return { code: 0, out: "Fine" };
  };
  const { preview } = await propose({
    way: "box",
    settings: { tools: "suggested" },
  });
  await api.apply(preview);
  while (!finish) await delay(20);
  const own = { way: "box", settings: { tools: "own" } };
  await api.call("projects/way", { repo, choice: own });
  finish();
  await tried("passed");
  await delay(200);
  assert.deepEqual(await choice(), own);
});
