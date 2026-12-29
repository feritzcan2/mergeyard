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
      { ...field("tidy", "Tidy", "switch", "Old boxes go."), on: true },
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

async function setup(t, fallback) {
  const api = await assistantServer(t, undefined, fallback);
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
  return { api, computer, choice, project, propose, tried, until };
}

test("Assistant goes on after the test of its settings without a page", async (t) => {
  const { api, computer, propose, tried, until } = await setup(t);
  const heard = (text) =>
    until(
      "the message",
      () =>
        api.sql(
          `SELECT count(*) FROM assistant_messages WHERE message LIKE '${text}%'`,
        ) === "1",
    );
  let finish;
  computer.try = async () => {
    await new Promise((r) => (finish = r));
    return { code: 0, out: "All there" };
  };
  const good = { way: "box", settings: { tools: "good" } };
  await api.apply((await propose(good)).preview);
  await tried("running");
  while (!finish) await delay(20);
  assert.equal(api.sql("SELECT count(*) FROM assistant_messages"), "1");
  finish();
  await heard("The new settings passed their test.");
  computer.try = () => ({ code: 3, out: "The tools are missing." });
  await api.apply((await propose({ settings: { tools: "bad" } })).preview);
  await heard("The suggested settings for how jobs run failed their test.");
  // Once for each approval. The second one began a new conversation.
  await delay(1200);
  assert.equal(api.sql("SELECT count(*) FROM assistant_messages"), "2");
});

test("Assistant's settings count only after they passed", async (t) => {
  const { api, computer, choice, propose, tried } = await setup(t);
  for (const [operation, reason] of [
    [{}, /already in effect/],
    [{ way: "moon" }, /way must be one of folder, box, cloud/],
    [{ way: "cloud" }, /The cloud is closed/],
    [{ settings: { tools: "x" } }, /Folder has no setting tools/],
    [{ way: "box", settings: { deep: "yes" } }, /"on", "off" or null/],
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
  // This switch is on without a value, so turning it on changes nothing.
  const same = await propose({ settings: { tidy: "on" } }, 400);
  assert.match(same.error, /already in effect/);
  const off = await propose({ settings: { tidy: "off" } });
  assert.deepEqual(off.preview.impact.fields, [
    { label: "Tidy", before: "On", after: "Off" },
  ]);
  assert.doesNotMatch(off.preview.impact.warnings.join("\n"), /Old boxes/);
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

test("Assistant opens without settings that somebody saved and that do not work", async (t) => {
  const { api, computer, tried } = await setup(t);
  const bad = { way: "box", settings: { tools: "bad" } };
  await api.call("projects/value", { repo, name: "FEED", value: "x-secret-x" });
  const opened = () => computer.ops.filter((o) => o.op === "open");
  computer.open = ({ choice }) =>
    choice.settings.tools === "bad"
      ? { code: 3, out: "There are no tools called bad." }
      : { code: 0, out: "" };
  const asks = async (message) => {
    const [ops, turns] = [opened().length, api.requests.length];
    await api.ask(repo, message);
    return [
      opened()
        .slice(ops)
        .map((o) => [o.choice, o.values]),
      api.requests[turns].system,
    ];
  };
  // A switch that starts on is off as well, because it can be what fails.
  const plain = [{ way: "box", settings: { tidy: "off" } }, undefined];

  // Nobody knows yet that they do not work, so they get a try.
  computer.try = () => new Promise(() => {});
  await api.call("projects/way", { repo, choice: bad });
  let [ops, system] = await asks("One");
  assert.deepEqual(ops[0][0], bad);
  assert.deepEqual(ops.at(-1), plain);
  assert.match(system, /do not work.*There are no tools called bad/s);

  computer.try = () => ({ code: 3, out: "The test found no tools." });
  await api.call("projects/way/test", { repo });
  await tried("failed");
  [ops, system] = await asks("Two");
  assert.deepEqual(ops, [plain]);
  assert.match(system, /The test found no tools/);

  // Settings that work are used, whatever became of a suggestion.
  computer.try = () => ({ code: 0, out: "Fine" });
  const good = { way: "box", settings: { tools: "good" } };
  await api.call("projects/way", { repo, choice: good });
  await tried("passed");
  [ops, system] = await asks("Three");
  assert.deepEqual(ops, [[good, { FEED: "x-secret-x" }]]);
  assert.doesNotMatch(system, /This conversation runs in the same way, but/);
});

test("Assistant repairs the computer while no job can start, once somebody allows it", async (t) => {
  const plan = "Start the box office.";
  const turns = [];
  let finish;
  const { api, computer, project, until } = await setup(t, (payload) => {
    turns.push(payload);
    return () => new Promise((r) => (finish = r));
  });
  const offered = (problem) => async () => {
    const here = [
      { ...ways[0], outside: true },
      { ...ways[1], ...(problem && { problem, remedy: plan }) },
    ];
    return {
      code: 0,
      out: "{}",
      agents: [{ id: "claude", version: "1" }],
      ways: here,
    };
  };
  await api.call("projects/way", { repo, choice: { way: "box" } });
  const says = async (problem) => {
    computer.check = offered(problem);
    computer.disconnect();
    await until("the problem", async () => {
      const [{ ways }] = (await api.snapshot()).computers;
      return ways && (JSON.parse(ways)[1].problem ?? "") === problem;
    });
  };
  await says("The box is shut.");
  const start = (status, given = plan) =>
    api.call("projects/outside/start", { repo, plan: given }, status);
  const helped = async () => JSON.parse((await project()).helped ?? "null");

  // Nobody can start it once it is turned off, and only this plan is approved.
  assert.equal((await project()).outside, 1);
  await api.call("projects/outside", { repo, allow: false });
  assert.equal((await project()).outside, 0);
  await start(409);
  await api.call("projects/outside", { repo, allow: true });
  await start(409, "Do something else.");
  assert.equal(await helped(), null);
  assert.equal(turns.length, 0);

  await start(204);
  await until("the work", () => finish);
  assert.equal((await helped()).state, "running");
  await start(409);
  assert.match(
    (await api.call("projects/way/test", { repo }, 400)).error,
    /Assistant works on this computer/,
  );
  // It runs on the computer, without code and variables, and knows the plan.
  const { choice, repo: code } = computer.ops.findLast((o) => o.op === "open");
  assert.deepEqual([choice.way, code], ["folder", ""]);
  const prompt = JSON.stringify(turns[0].messages);
  assert.match(prompt, /Start the box office/);
  assert.match(prompt, /The box is shut/);

  await api.call("projects/outside/stop", { repo });
  assert.equal((await helped()).state, "stopped");
  await api.call("projects/outside/stop", { repo }, 409);

  finish = undefined;
  await start(204);
  await until("the second work", () => finish);
  // The computer is asked again before anybody hears that it is done.
  computer.check = offered("");
  finish(JSON.stringify({ solved: true, report: "It is open." }));
  await until("the end", async () => (await helped()).state === "solved");
  assert.equal((await helped()).report, "It is open.");
  const [{ ways: now }] = (await api.snapshot()).computers;
  assert.equal(JSON.parse(now)[1].problem, undefined);
  await start(409);
  assert.equal(
    api.sql("SELECT group_concat(state||':'||plan) FROM outside_work"),
    `stopped:${plan},solved:${plan}`,
  );
  assert.equal(
    await api.call("projects/delete", { repo }).then(() => "deleted"),
    "deleted",
  );
});

test("Assistant works on the computer once somebody approved its own proposal", async (t) => {
  const turns = [];
  let finish;
  const { api, computer, project, until } = await setup(t, (payload) => {
    turns.push(payload);
    return () => new Promise((r) => (finish = r));
  });
  const plan = "Make the boxes safer.";
  const helpedNow = async () => (await project()).helped;
  const propose = (operation, status) => {
    const message = "outside " + JSON.stringify(operation);
    api.suggest(message, {
      kind: "project",
      operation: { type: "outside", ...operation },
    });
    return api.ask(repo, message, status);
  };
  // The jobs run directly on the computer, so there is nothing outside.
  assert.match((await propose({ plan }, 400)).error, /not possible here/);

  computer.check = () => ({
    code: 0,
    out: "{}",
    agents: [{ id: "claude", version: "1" }],
    ways: [{ ...ways[0], outside: true }, ways[1]],
  });
  computer.disconnect();
  await until("the way outside", async () =>
    (await api.snapshot()).computers[0].ways?.includes('"outside":true'),
  );
  computer.try = () => ({ code: 0, out: "Fine" });
  await api.call("projects/way", { repo, choice: { way: "box" } });
  await until("a passed test", async () =>
    (await project()).tried?.includes("passed"),
  );
  assert.match((await propose({ plan: " " }, 400)).error, /1 to 4000/);
  await api.call("projects/outside", { repo, allow: false });
  assert.match((await propose({ plan }, 400)).error, /not possible here/);
  await api.call("projects/outside", { repo, allow: true });

  const { preview } = await propose({ plan });
  const [{ name }] = (await api.snapshot()).computers;
  assert.deepEqual(preview.impact.fields, [
    { label: "Computer", before: null, after: name },
    { label: "Plan", before: null, after: plan },
  ]);
  assert.match(preview.impact.warnings.join(), /can reach their files/);
  assert.equal(turns.length, 0);
  assert.equal((await project()).helped, null);

  // A test on this computer goes first, also one of another project. The plan
  // stays for a later approval.
  let end;
  computer.try = () => new Promise((r) => (end = r));
  await api.call("projects", { repo: "org/b" });
  for (const tested of [repo, "org/b"]) {
    end = undefined;
    await api.call("projects/way/test", { repo: tested });
    await until("the test", () => end);
    assert.match((await api.apply(preview, 409)).error, /being tested/);
    end({ code: 0, out: "Fine" });
    await until("its end", async () => {
      const { projects } = await api.snapshot();
      return projects.find((p) => p.repo === tested).tried?.includes("passed");
    });
  }
  assert.equal(await helpedNow(), null);

  await api.apply(preview);
  await until("the work", () => finish);
  // Nothing else begins there, and the project stays until it has ended.
  for (const tested of [repo, "org/b"])
    assert.match(
      (await api.call("projects/way/test", { repo: tested }, 400)).error,
      /works on this computer/,
    );
  assert.match(
    (await api.call("projects/delete", { repo }, 409)).error,
    /Stop it first/,
  );
  const asked = await api.call(
    "projects/org/b/assistant",
    { message: "Hello" },
    502,
  );
  assert.match(asked.error, /works directly on this computer/);
  assert.match(JSON.stringify(turns[0].messages), /Make the boxes safer/);
  const { choice, repo: code } = computer.ops.findLast((o) => o.op === "open");
  assert.deepEqual([choice.way, code], ["folder", ""]);
  finish(JSON.stringify({ solved: true, report: "They are safer." }));
  const helped = await until("the end", async () => {
    const helped = JSON.parse((await project()).helped);
    return helped.state === "solved" && helped;
  });
  assert.equal(helped.report, "They are safer.");
  assert(helped.id);

  // Approvals and tests at the same moment never stop the server.
  computer.try = (_, line) => {
    for (let i = 0; i < 20; i++) line("Step " + i);
    return { code: 0, out: "Fine" };
  };
  for (let i = 0; i < 25; i++) {
    finish = undefined;
    const { preview } = await propose({ plan });
    const post = (path, body) => api.post("/api/v1/" + path, body, api.cookie);
    const approval = { id: preview.id, repo, acknowledge: true };
    const [, begun] = await Promise.all([
      post("projects/way/test", { repo }),
      post("changes/apply", approval),
      api.snapshot(),
    ]);
    if (begun.status !== 204) assert.match(await begun.text(), /being tested/);
    else {
      await until("the work", () => finish);
      finish(JSON.stringify({ solved: true, report: "Fine." }));
    }
    await until("a quiet computer", async () => {
      const { tried, helped } = await project();
      return ![tried, helped].some(
        (s) => s && JSON.parse(s).state === "running",
      );
    });
  }
});

test("Assistant repairs what failed the test of a suggestion, and the test runs again", async (t) => {
  const plan = "Install the lid.";
  const turns = [];
  const { api, computer, choice, propose, project, tried, until } = await setup(
    t,
    (payload) => {
      turns.push(payload);
      return JSON.stringify({ solved: turns.length > 1, report: "The lid." });
    },
  );
  computer.check = () => ({
    code: 0,
    out: "{}",
    agents: [{ id: "claude", version: "1" }],
    ways: [{ ...ways[0], outside: true }, ways[1]],
  });
  computer.disconnect();
  await until("the way outside", async () =>
    (await api.snapshot()).computers[0].ways?.includes('"outside":true'),
  );
  let lid = false;
  const tests = [];
  computer.try = (input) => {
    tests.push(input.choice);
    return lid
      ? { code: 0, out: "Fine" }
      : { code: 3, out: "The box has no lid.", remedy: plan };
  };
  // The jobs still run in the folder, which is also where Assistant repairs.
  const suggested = { way: "box", settings: { tools: "good" } };
  const { preview } = await propose(suggested);
  await api.apply(preview);
  assert.equal((await tried("failed")).remedy, plan);

  const start = (status, given = plan) =>
    api.call("projects/outside/start", { repo, plan: given }, status);
  const helped = (state) =>
    until("work that " + state, async () => {
      const { helped } = await project();
      return helped && JSON.parse(helped).state === state;
    });
  await start(409, "Do something else.");
  await start(204);
  await helped("failed");
  // The plan stays, and nothing was tried again.
  assert.equal((await tried("failed")).remedy, plan);
  assert.equal(tests.length, 1);
  assert.match(JSON.stringify(turns[0].messages), /The box has no lid/);

  lid = true;
  await start(204);
  await helped("solved");
  await tried("passed");
  assert.deepEqual(tests, [suggested, suggested]);
  assert.deepEqual(await choice(), suggested);
  await start(409);
});
