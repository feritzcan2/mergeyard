import { server, sse, tool } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { delimiter, dirname, join } from "node:path";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

const installed = (process.env.PATH ?? "")
  .split(delimiter)
  .map((dir) => join(dir, "claude"))
  .find((file) => existsSync(file));
const text = (value) => ({ type: "text", text: value });
const bash = (command) =>
  tool("Bash", { command, description: "Work on the task" });

// Real programs: the server, `mergeyard connect` and the installed Claude
// Code. Only the model and GitHub are servers of this test.
async function setup(t, { plans = {}, fork = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-computer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "feature");
  writeFileSync(join(repo, "price.txt"), "-1\n");
  writeFileSync(join(repo, "old.txt"), "remove me\n");
  git("add", "-A");
  git(
    ..."-c user.name=T -c user.email=t@example.invalid commit -qm x".split(" "),
  );
  const sha = git("rev-parse", "HEAD").toString().trim();

  const failures = [];
  const turns = {};
  const mock = createServer(async (req, res) => {
    const send = (data) => res.end(JSON.stringify(data));
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    if (req.url.startsWith("/v1/messages") && req.method === "POST") {
      const body = JSON.parse(raw);
      const all = JSON.stringify(body.messages);
      const n = Number(all.match(/\\"number\\":(\d+)/)?.[1]);
      // Side requests, for example a title, are not part of the work.
      if (!body.tools?.some((x) => x.name === "Bash") || !n)
        return sse(res, [text("ok")], "end_turn");
      const turn = (turns[n] = (turns[n] ?? -1) + 1);
      try {
        const last = [body.messages.findLast((m) => m.role === "user").content]
          .flat()
          .map((p) => p.text ?? [p.content].flat().map((c) => c?.text ?? c))
          .flat()
          .join("\n");
        const next = plans[n][turn](last, JSON.stringify(body.system), body);
        const reply = typeof next === "string" ? text(next) : next;
        return sse(
          res,
          [reply],
          reply.type === "text" ? "end_turn" : "tool_use",
        );
      } catch (e) {
        failures.push(`PR ${n}, turn ${turn}: ${e.message}`);
        res.writeHead(400);
        return send({
          type: "error",
          error: { type: "invalid_request_error", message: "stop" },
        });
      }
    }
    const path = req.url.replace("/repos/org/repo", "");
    if (/^\/pulls\/\d+\/files/.test(path))
      return send([{ filename: "price.txt", patch: "+-1" }]);
    if (/^\/pulls\/\d+$/.test(path))
      return send({
        number: Number(path.split("/")[2]),
        title: "Prices",
        body: "",
        state: "open",
        draft: false,
        user: { login: "alice" },
        changed_files: 1,
        base: { sha: "b".repeat(40), ref: "main" },
        head: {
          sha,
          ref: "feature",
          repo: { full_name: fork ? "mallory/repo" : "org/repo" },
        },
      });
    if (path.startsWith("/pulls?")) return send([]);
    res.writeHead(404).end("{}");
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  const url = "http://127.0.0.1:" + mock.address().port;
  const api = await server(
    t,
    {
      MERGEYARD_FIXTURE_URL: url,
      MERGEYARD_GITHUB_TOKEN: "host-only",
    },
    false,
  );
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const snapshot = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const post = async (path, body, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    const reply = await res.text();
    assert.equal(res.status, status, path + ": " + reply);
    return reply && JSON.parse(reply);
  };
  const wait = async (what, ready, seconds = 60) => {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      assert.deepEqual(failures, []);
      const s = await snapshot();
      const value = ready(s.runs, s);
      if (value) return value;
      assert(
        Date.now() < end,
        `Stopped: ${what}\n` +
          JSON.stringify([
            s.computers,
            s.runs.map((r) => [r.number, r.state, r.result]),
          ]),
      );
      await delay(100);
    }
  };

  const home = join(dir, "home");
  const root = join(dir, "mergeyard");
  const work = join(root, "work");
  mkdirSync(home);
  // The computer reads the code with its own Git settings.
  const from = `url.${repo}.insteadOf`;
  execFileSync("git", [
    "config",
    "--file",
    join(home, ".gitconfig"),
    from,
    "https://github.com/org/repo.git",
  ]);
  const env = {
    HOME: home,
    SHELL: "/bin/sh",
    PATH: dirname(installed ?? "/bin/sh") + ":/usr/bin:/bin",
    MERGEYARD_WORK: root,
    MERGEYARD_FIXTURE_URL: url,
    GITHUB_TOKEN: "computer-secret",
  };
  const connect = (...args) => {
    const proc = spawn(api.binary, ["connect", ...args], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    proc.errors = "";
    proc.stderr.on("data", (d) => (proc.errors += d));
    const stop = async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        const exit = once(proc, "exit");
        proc.kill();
        await exit;
      }
    };
    t.after(stop);
    return Object.assign(proc, { stop });
  };
  const invite = async () => (await post("computers/invite", {}, 200)).code;

  await post("projects/setup", { name: "Repo", repo: "org/repo" });
  await post("agents/default", { model: "sonnet", effort: "low" });
  await post("agents", {
    version: 0,
    name: "Developer",
    agent: {
      provider: "claude",
      model: "opus",
      expertise: "Engineer",
      draftPaths: [],
      fullRepository: true,
    },
  });
  const actor = (await snapshot()).agents[0].id;
  await post("projects/drafts", {
    repo: "org/repo",
    version: 0,
    all: true,
    paths: [],
  });
  const command = (id, instructions) => ({
    id,
    agent: "command",
    name: id,
    instructions,
  });
  const steps = [
    { id: "fix", agent: "write", name: "Fix", actor, instructions: "Fix it" },
    { id: "review", agent: "read", name: "Review", actor },
    command(
      "test",
      'grep -q -- -1 price.txt; echo "secret=$GITHUB_TOKEN$MERGEYARD_WORK"; exit 10',
    ),
    command("slow", "echo $$ > ../pid; sleep 300"),
  ];
  // Only single steps are started, so the order has no meaning.
  steps.forEach((s, i) => (s.yes = steps[i + 1]?.id));
  await post("workflows", {
    repo: "org/repo",
    version: 0,
    flow: { entry: "fix", steps },
  });
  const start = (number, step) =>
    post(
      "step-trials",
      {
        key: crypto.randomUUID(),
        repo: "org/repo",
        number,
        version: 1,
        step,
        approve: true,
      },
      200,
    );
  const ended = (n) =>
    wait("PR " + n, (runs) =>
      runs.find(
        (r) =>
          r.number === n &&
          ["Done", "Blocked", "Interrupted", "Cancelled"].includes(r.state),
      ),
    );
  // One folder for each connection, and in it one for each job.
  const folders = () =>
    (existsSync(work) ? readdirSync(work) : []).flatMap((owner) =>
      readdirSync(join(work, owner)).map((job) => join(owner, job)),
    );
  const db = (sql) =>
    execFileSync("sqlite3", [
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      "-cmd",
      ".timeout 2000",
      sql,
    ]).toString();
  return Object.assign(api, {
    connect,
    invite,
    start,
    ended,
    wait,
    snapshot,
    json: post,
    folders,
    work,
    home,
    db,
  });
}

test(
  "Claude Code fixes and reviews on a connected computer",
  { timeout: 170000, skip: !installed && "Claude Code is not installed" },
  async (t) => {
    const plans = {
      1: [
        (last, system, body) => {
          assert.match(system, /Task: Fix it/);
          // The agent's own model with the effort of the default agent.
          assert.match(body.model, /opus/);
          assert.equal(body.output_config.effort, "low");
          return bash(
            'pwd; cat price.txt; echo "token=$GITHUB_TOKEN"; env | grep -c ^MERGEYARD_FIXTURE; git log --oneline | wc -l',
          );
        },
        (last) => {
          assert.match(last, /\/source\n-1\ntoken=\n0\n\s*1/);
          return bash("ln -s price.txt link; echo 12 > price.txt; rm old.txt");
        },
        () => "First summary",
        // The same conversation goes on after the application refused.
        (last) => {
          assert.match(last, /Symbolic links cannot be submitted: link/);
          return bash("rm link; mkdir new; echo hi > new/a.txt");
        },
        () => "Set the price to 12.",
      ],
      2: [
        (last, system) => {
          assert.match(system, /You review a change alone/);
          return bash("cat price.txt; echo broken > price.txt");
        },
        () => "It is wrong.",
        (last) => {
          assert.match(last, /only the JSON object/);
          return JSON.stringify({ answer: false, report: "price.txt:1 is -1" });
        },
      ],
    };
    const api = await setup(t, { plans });
    api.connect(api.origin, await api.invite(), "org/repo");
    await api.wait("connection", (_, s) => s.server.online.length === 1);
    await api.wait("check", (_, s) => /git version/.test(s.computers[0].info));
    // Both work at the same time, each in its own folder.
    await Promise.all([api.start(1, "fix"), api.start(2, "review")]);
    const [fix, review] = await Promise.all([api.ended(1), api.ended(2)]);

    assert.equal(fix.state, "Done", fix.result);
    assert.match(fix.result, /^Set the price to 12\./);
    assert.equal(fix.answer, 1);
    const edits = JSON.parse(
      api.db("SELECT body FROM drafts WHERE run=" + fix.id),
    );
    const content = Object.fromEntries(
      edits.map((e) => [
        e.path,
        e.content === undefined || e.content === null
          ? null
          : Buffer.from(e.content, "base64").toString(),
      ]),
    );
    assert.deepEqual(content, {
      "new/a.txt": "hi\n",
      "old.txt": null,
      "price.txt": "12\n",
    });

    assert.equal(review.state, "Done", review.result);
    assert.equal(review.answer, 0);
    assert.equal(review.result, "price.txt:1 is -1");
    assert.equal(
      api.db("SELECT count(*) FROM drafts WHERE run=" + review.id).trim(),
      "0",
    );
    await api.wait("cleanup", () => api.folders().length === 0);
    const kept = join(api.home, ".claude/projects");
    assert.deepEqual(existsSync(kept) ? readdirSync(kept) : [], []);
  },
);

test("a connected computer runs only allowed work and can be stopped", async (t) => {
  const api = await setup(t);
  // Without a computer the job waits and says why.
  await api.start(1, "test");
  await api.wait(
    "reason",
    (runs, s) =>
      runs[0].state === "Queued" &&
      runs[0].result?.startsWith("Choose a computer") &&
      s.problems.length === 1,
  );
  const code = await api.invite();
  let computer = api.connect(api.origin, code, "org/repo");
  const done = await api.ended(1);
  assert.equal(done.state, "Done", done.result);
  assert.equal(done.answer, 0);
  assert.match(done.result, /secret=\n/);
  await api.wait("solved", (_, s) => s.problems.length === 0);

  // A code works once.
  const second = api.connect(api.origin, code, "org/repo");
  await once(second, "exit");
  assert.match(second.errors, /not valid any more/);
  // Two programs must not share one connection.
  const twice = api.connect();
  await once(twice, "exit");
  assert.match(twice.errors, /already connected/);

  const running = async (n) => {
    await api.start(n, "slow");
    let pid;
    await api.wait("start " + n, () => {
      for (const job of api.folders()) {
        const file = join(api.work, job, "pid");
        if (existsSync(file))
          pid = Number(execFileSync("cat", [file]).toString());
      }
      return pid;
    });
    return pid;
  };
  const gone = (pid) => () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  // Stopping the run ends the program and removes its folder.
  let pid = await running(2);
  const { id } = (await api.snapshot()).runs.find((r) => r.number === 2);
  await api.json(`runs/${id}/cancel`, {});
  await api.wait("stop", gone(pid));
  await api.wait("cleanup", () => api.folders().length === 0);

  // A lost connection interrupts the work instead of blaming the code.
  pid = await running(3);
  await computer.stop();
  const lost = await api.ended(3);
  assert.equal(lost.state, "Interrupted");
  assert.match(lost.result, /disconnected/);
  await api.wait("end", gone(pid));

  // It continues with the saved connection. Then its owner allows another
  // project only, and the server cannot use it for this one.
  computer = api.connect();
  await api.start(4, "test");
  assert.equal((await api.ended(4)).state, "Done");
  await computer.stop();
  computer = api.connect(api.origin, await api.invite(), "org/other");
  const [first, other] = await api.wait(
    "second computer",
    (_, s) =>
      s.server.online.length === 1 &&
      s.computers.length === 2 && [
        s.computers.find((c) => !s.server.online.includes(c.id)),
        s.computers.find((c) => s.server.online.includes(c.id)),
      ],
  );
  await api.json("projects/computer", { repo: "org/repo", computer: other.id });
  await api.start(5, "test");
  const refused = await api.ended(5);
  assert.equal(refused.state, "Blocked");
  assert.match(refused.result, /did not allow org\/repo/);

  // Removing a computer ends its access at once.
  await api.json("computers", { id: other.id, remove: true });
  await once(computer, "exit");
  assert.match(computer.errors, /no longer accepts/);
  assert.deepEqual(
    (await api.snapshot()).computers.map((c) => c.id),
    [first.id],
  );
});

test("a pull request from a fork never reaches the computer", async (t) => {
  const api = await setup(t, { fork: true });
  api.connect(api.origin, await api.invite(), "org/repo");
  await api.start(1, "test");
  const run = await api.ended(1);
  assert.equal(run.state, "Blocked");
  assert.match(run.result, /Only a trusted branch/);
  assert.deepEqual(api.folders(), []);
});
