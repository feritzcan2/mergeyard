// How the jobs of a project run. The computer describes its ways, and the
// server passes on what a person chose without knowing what it means.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

const folder = {
  id: "folder",
  name: "Folder",
  about: "",
  agents: false,
  fields: [],
};
const box = {
  id: "box",
  name: "Box",
  about: "",
  agents: true,
  fields: [{ id: "size", name: "Size", about: "", kind: "text", example: "" }],
};

async function setup(t) {
  const mock = createServer((req, res) => {
    const path = req.url.replace("/repos/org/repo", "");
    const sha = "a".repeat(40);
    const pull = {
      number: 1,
      title: "Prices",
      body: "",
      state: "open",
      draft: false,
      user: { login: "alice" },
      changed_files: 1,
      base: { sha: "b".repeat(40), ref: "main" },
      head: { sha, ref: "feature", repo: { full_name: "org/repo" } },
    };
    if (/^\/pulls\/\d+$/.test(path)) return res.end(JSON.stringify(pull));
    if (path.startsWith("/pulls")) return res.end("[]");
    if (req.url === "/v1/messages") {
      const text = JSON.stringify({ answer: true, report: "Looks fine" });
      const content = [{ type: "text", text }];
      return res.end(JSON.stringify({ stop_reason: "end_turn", content }));
    }
    res.writeHead(404).end("{}");
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => mock.close());
  const url = "http://127.0.0.1:" + mock.address().port;
  const api = await server(t, { MERGEYARD_FIXTURE_URL: url });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    const text = await res.text();
    assert.equal(res.status, status, path + ": " + text);
    return text && JSON.parse(text);
  };
  const snapshot = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const wait = async (what, ready) => {
    for (let i = 0; i < 200; i++) {
      const value = await ready(await snapshot());
      if (value) return value;
      await delay(50);
    }
    assert.fail("Stopped: " + what + JSON.stringify((await snapshot()).runs));
  };
  await post("projects/setup", { name: "Repo", repo: "org/repo" });
  const agent = { model: "default", expertise: "Engineer" };
  await post("agents", { version: 0, name: "Reviewer", agent });
  const actor = (await snapshot()).agents[0].id;
  const flow = {
    entry: "check",
    steps: [
      {
        id: "check",
        type: "command",
        name: "Check",
        instructions: "true",
        yes: "review",
      },
      { id: "review", type: "read", name: "Review", actor },
    ],
  };
  await post("workflows", { repo: "org/repo", version: 0, flow });
  const { computer } = api;
  /** The computer says something else from now on. */
  const says = async (reply) => {
    computer.check = () => ({ code: 0, out: "{}", agents: [], ...reply });
    computer.disconnect();
    const known = (ways) => ways?.map((w) => [w.id, w.problem ?? ""]);
    const expected = JSON.stringify(known(reply.ways));
    await wait("the new answer", (s) => {
      const [c] = s.computers;
      const ways = c.ways ? JSON.parse(c.ways) : undefined;
      return c.agents === "[]" && JSON.stringify(known(ways)) === expected;
    });
  };
  const start = (step = "check") =>
    post(
      "step-trials",
      {
        key: crypto.randomUUID(),
        repo: "org/repo",
        number: 1,
        version: 1,
        step,
        approve: true,
      },
      200,
    );
  const choose = (way, settings = {}, status) =>
    post(
      "projects/way",
      { repo: "org/repo", choice: { way, settings } },
      status,
    );
  const value = (name, value, status) =>
    post("projects/value", { repo: "org/repo", name, value }, status);
  const get = async (path) => {
    const res = await fetch(api.origin + "/api/v1/" + path, {
      headers: { cookie },
    });
    return res.json();
  };
  const project = async () => (await snapshot()).projects[0];
  const assign = (computer) =>
    post("projects/computer", { repo: "org/repo", computer });
  const opened = () => computer.ops.filter((o) => o.op === "open");
  const run = (id, ready) =>
    wait("run " + id, (s) => s.runs.find((r) => r.id === id && ready(r)));
  const ended = (id) =>
    run(id, (r) => !["Queued", "Preparing", "Reviewing"].includes(r.state));
  return {
    api,
    assign,
    choose,
    computer,
    ended,
    get,
    opened,
    project,
    run,
    says,
    start,
    value,
    wait,
  };
}

test("a project's way and its values go along with each job", async (t) => {
  const { api, ...it } = await setup(t);
  await it.start();
  await it.ended(1);
  // Nothing that an earlier program would not know.
  const [first] = it.opened();
  assert.deepEqual([first.choice, first.values], [undefined, undefined]);

  await it.says({ ways: [folder, box] });
  let finish;
  it.computer.try = async (input, line) => {
    line("Building");
    line("\tGet:1 with secret-password");
    line("Starting");
    await new Promise((r) => (finish = r));
    return {
      code: 0,
      out: "Box 1 with secret-password",
      agents: [{ id: "codex", version: "1", signedOut: true }],
    };
  };
  await it.value("FEED", "secret-password");
  await it.choose("box", { size: "large" });
  const tried = () => it.project().then((p) => JSON.parse(p.tried ?? "{}"));
  await it.wait("the test", () => finish);
  assert.equal((await tried()).state, "running");
  const steps = async () =>
    (await it.get("projects/way/steps?repo=org%2Frepo")).map((s) => [
      s.title,
      s.body,
      s.ok,
    ]);
  const begun = [
    ["The settings changed.", "", true],
    ["Building", "Get:1 with [redacted]\n", true],
  ];
  await it.wait("the second step", async () => (await steps()).length === 3);
  assert.deepEqual(await steps(), [...begun, ["Starting", null, null]]);
  assert.equal((await tried()).detail, "Starting");
  finish();
  await it.wait("its end", async () => (await tried()).state === "passed");
  assert.deepEqual(await steps(), [...begun, ["Starting", "", true]]);
  const { id, ...result } = await tried();
  assert.match(id, /^test-/);
  assert.deepEqual(result, {
    state: "passed",
    detail: "Box 1 with [redacted]",
    agents: [{ id: "codex", signedOut: true, signedIn: false }],
  });
  const project = await it.project();
  assert.deepEqual(JSON.parse(project.choice), {
    way: "box",
    settings: { size: "large" },
  });
  assert.equal(project.vars, '["FEED"]');
  assert.doesNotMatch(JSON.stringify(project), /secret-password/);

  it.computer.shell = () => ({ code: 0, out: "with secret-password" });
  await it.start();
  const done = await it.ended(2);
  assert.doesNotMatch(done.result, /secret-password/);
  const op = it.opened()[1];
  assert.deepEqual(op.choice, { way: "box", settings: { size: "large" } });
  assert.deepEqual(op.values, { FEED: "secret-password" });

  // The values are in a file that only the server's user can read.
  const home = api.options.env.MERGEYARD_HOME;
  const files = () =>
    readdirSync(home).filter((f) => /^PROJECT_.*\.secret$/.test(f));
  const [file] = files();
  assert.match(readFileSync(join(home, file), "utf8"), /secret-password/);
  assert.equal(statSync(join(home, file)).mode & 0o777, 0o600);
  const database = execFileSync("sqlite3", [home + "/mergeyard.db", ".dump"]);
  assert.doesNotMatch(database.toString(), /secret-password/);

  for (const name of ["", "1A", "A-B", "MERGEYARD_HOME", "A=B"])
    await it.value(name, "x", 400);
  await it.value("FEED", "", 400);
  await it.choose("", {}, 400);
  await it.choose("box", { size: "a\nb" }, 400);
  await it.value("FEED", null);
  assert.deepEqual(files(), []);
  assert.equal((await it.project()).vars, "[]");
});

test("work waits for a computer that has the project's way", async (t) => {
  const it = await setup(t);
  await it.says({ ways: [folder, box] });
  await it.choose("box");
  const reason = (id, text) =>
    it.run(id, (r) => r.state === "Queued" && text.test(r.result));

  // The program there is from before the ways.
  await it.says({});
  await it.start();
  await reason(1, /too old for this project's settings\. Update it there/);
  await it.says({ ways: [folder] });
  await reason(1, /cannot run jobs in the way that this project chose/);
  await it.says({ ways: [folder, { ...box, problem: "Boxes are out." }] });
  await reason(1, /^Desk cannot run jobs now\. Boxes are out\.$/);
  assert.equal(it.opened().length, 0);
  await it.says({ ways: [folder, box] });
  await it.ended(1);
  assert.equal(it.opened()[0].choice.way, "box");
});

test("work also waits for the usual way, and a test ends with its computer", async (t) => {
  const it = await setup(t);
  await it.says({ ways: [{ ...box, problem: "Boxes are out." }] });
  await it.start();
  await it.run(
    1,
    (r) => r.state === "Queued" && /Boxes are out/.test(r.result),
  );
  await it.says({ ways: [box] });
  await it.ended(1);

  let finish;
  it.computer.try = async (input, line) => {
    line("Building");
    await new Promise((r) => (finish = r));
    return { code: 0, out: "Box 1", agents: [] };
  };
  await it.choose("box");
  await it.wait("the test", () => finish);
  const [{ id }] = (await it.get("snapshot")).computers;
  await it.assign(id);
  finish();
  await delay(300);
  assert.equal((await it.project()).tried, null);
});

test("a way brings the agents that the computer does not have", async (t) => {
  const it = await setup(t);
  await it.says({ ways: [folder, box] });
  await it.start("review");
  await it.run(1, (r) => /^Claude Code is not installed/.test(r.result));
  await it.choose("box");
  const done = await it.ended(1);
  assert.match(done.result, /Looks fine/);
  assert(it.computer.ops.some((o) => o.op === "agent"));
});

test("a run shows what the computer does before the work begins", async (t) => {
  const { api, computer, ...it } = await setup(t);
  await it.says({ ways: [folder, box] });
  let go;
  computer.open = async (input, line) => {
    line("Building, step 1 of 2");
    line("\tGet:1 packages");
    await new Promise((r) => (go = r));
    line("\tGet:2 packages");
    await new Promise((r) => (go = r));
    line("Getting the code");
  };
  computer.shell = () => ({ code: 0, out: "" });
  await it.start();
  const steps = async (id) =>
    (await it.get(`runs/${id}/activity`)).map((s) => [s.title, s.body, s.ok]);
  const run = await it.run(1, (r) =>
    /^Building, step 1 of 2 on /.test(r.result),
  );
  assert.match(run.place, / · Folder$/);
  // The output is there while the step still goes on.
  await delay(1100);
  go();
  const both = "Get:1 packages\nGet:2 packages\n";
  await it.wait("the output", async () => (await steps(1))[0][1] === both);
  assert.deepEqual(await steps(1), [["Building, step 1 of 2", both, null]]);
  go();
  await it.ended(1);
  assert.deepEqual(await steps(1), [
    ["Building, step 1 of 2", both, true],
    ["Getting the code", "", true],
    ["Run the command", "", true],
  ]);

  // A failure stands at the step where it happened.
  await it.choose("box");
  computer.open = (input, line) => {
    line("Building, step 1 of 2");
    line("\tGet:1 packages");
    return { code: 3, out: "The disk is full." };
  };
  await it.start();
  const failed = await it.ended(2);
  assert.match(failed.result, /The disk is full\./);
  assert.match(failed.place, / · Box$/);
  assert.deepEqual(await steps(2), [
    ["Building, step 1 of 2", "Get:1 packages\nThe disk is full.", false],
  ]);
});

test("a run shows its surroundings and the output of its command", async (t) => {
  const { computer, ...it } = await setup(t);
  await it.value("FEED", 'secret-"word"');
  await it.says({ ways: [folder, { ...box, looks: true }] });
  await it.choose("box");
  let go;
  computer.shell = async (script, key, stop, line) => {
    line("Waiting for the database");
    await new Promise((r) => (go = r));
    return { code: 7, out: "" };
  };
  const look = (log) => ({
    title: "Box",
    facts: [{ name: "CPU", value: "5%", live: true }],
    parts: [{ id: "a", name: "db", about: "mongo", state: "Up", log }],
  });
  computer.look = () => look('ready with secret-"word"');
  await it.start();
  // The command says nothing more, and what it said is there all the same.
  await it.wait("the output", async () => {
    const last = (await it.get("runs/1/activity")).at(-1);
    return last?.body === "Waiting for the database\n" && !last.finished;
  });
  const seen = await it.wait("a look", () => it.get("runs/1/look"));
  assert.deepEqual(seen, look("ready with [redacted]"));
  // The last look happens at the end, and it stays.
  computer.look = () => look("the end");
  go();
  await it.ended(1);
  assert.deepEqual(await it.get("runs/1/look"), look("the end"));
  // A repair follows this status.
  const last = (await it.get("runs/1/activity")).find(
    (s) => s.title === "Run the command",
  );
  assert.deepEqual(
    [last.title, last.body, last.ok],
    ["Run the command", "Waiting for the database\nExit status 7", false],
  );

  // Another way cannot tell, so nobody asks.
  await it.choose("folder");
  const asked = () => computer.ops.filter((o) => o.op === "look").length;
  const before = asked();
  computer.shell = () => ({ code: 0, out: "" });
  await it.start();
  await it.ended(2);
  assert.equal(asked(), before);
  assert.equal(await it.get("runs/2/look"), null);
});
