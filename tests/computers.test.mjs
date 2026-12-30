import { server, sse, tool } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { delimiter, dirname, join } from "node:path";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { image } from "./image-fixture.mjs";

const installed = (process.env.PATH ?? "")
  .split(delimiter)
  .map((dir) => join(dir, "claude"))
  .find((file) => existsSync(file));
const text = (value) => ({ type: "text", text: value });
const bash = (command) =>
  tool("Bash", { command, description: "Work on the task" });

// Real programs: the server, `mergeyard connect` and the installed Claude
// Code. Only the model and GitHub are servers of this test.
async function setup(t, { plans = {}, fork = false, installer, answer } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-computer-"));
  // A program that still runs would go on writing there.
  const running = [];
  t.after(async () => {
    await Promise.all(running.map((stop) => stop()));
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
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
    if (installer && /\/install\.|^\/cli\/cli\//.test(req.url))
      return installer(req, res);
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    if (req.url.startsWith("/v1/messages") && req.method === "POST") {
      const body = JSON.parse(raw);
      const all = JSON.stringify(body.messages);
      const n = Number(all.match(/\\"number\\":(\d+)/)?.[1]);
      if (!n && answer && body.tools?.some((tool) => tool.name === "Bash")) {
        try {
          return sse(res, [text(answer(body))], "end_turn");
        } catch (error) {
          failures.push(error.message);
          return res.writeHead(400).end("{}");
        }
      }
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
    running.push(stop);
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
    },
  });
  const actor = (await snapshot()).agents[0].id;
  const command = (id, instructions) => ({
    id,
    type: "command",
    name: id,
    instructions,
  });
  const steps = [
    { id: "fix", type: "write", name: "Fix", actor, instructions: "Fix it" },
    { id: "review", type: "read", name: "Review", actor },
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
  const start = (number, step, version = 1) =>
    post(
      "step-trials",
      {
        key: crypto.randomUUID(),
        repo: "org/repo",
        number,
        version,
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
  const read = async (path) => {
    const res = await fetch(api.origin + "/api/v1/" + path, {
      headers: { cookie },
    });
    assert.equal(res.status, 200, path);
    return res.json();
  };
  return Object.assign(api, {
    read,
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
    env,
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
          // A single step is a trial, and a trial publishes nothing.
          assert.match(system, /This is a dry run/);
          // The agent's own model with the effort of the default agent.
          assert.match(body.model, /opus/);
          assert.equal(body.output_config.effort, "low");
          return bash(
            'pwd; cat price.txt; echo "token=$GITHUB_TOKEN"; env | grep -c ^MERGEYARD_FIXTURE; echo "$PATH" | tr : "\\n" | grep -c "/work/.*/bin$"; git log --oneline | wc -l',
          );
        },
        (last) => {
          // Claude Code runs the job's own settings before each command, so
          // its folder is in the path twice.
          assert.match(last, /\/source\n-1\ntoken=host-only\n0\n2\n\s*1/);
          return bash(
            "echo 12 > price.txt; git commit -qam x; git log --oneline | wc -l",
          );
        },
        (last) => {
          assert.match(last, /(^|\s)2/);
          return bash("cat price.txt");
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
    assert.match(fix.result, /Nothing was published/);
    assert.equal(fix.answer, 0);
    assert.equal(review.state, "Done", review.result);
    assert.equal(review.answer, 0);
    assert.equal(review.result, "price.txt:1 is -1");
    await api.wait("cleanup", () => api.folders().length === 0);
    const kept = join(api.home, ".claude/projects");
    assert.deepEqual(existsSync(kept) ? readdirSync(kept) : [], []);
  },
);

test(
  "Assistant sends pasted images through the installed Claude Code",
  {
    timeout: 120000,
    skip: !installed && "Claude Code is not installed",
  },
  async (t) => {
    let seen = false;
    const api = await setup(t, {
      answer(body) {
        const content = body.messages.flatMap((message) => message.content);
        const attached = content.find((part) => part.type === "image");
        assert.equal(attached?.source.media_type, image.mediaType);
        assert.equal(attached?.source.data, image.data);
        assert(
          content.some(
            (part) =>
              part.type === "text" && part.text.includes("Describe this image"),
          ),
        );
        seen = true;
        return "The image arrived.";
      },
    });
    api.connect(api.origin, await api.invite(), "org/repo");
    await api.wait("check", (_, s) => /git version/.test(s.computers[0]?.info));
    const reply = await api.json(
      "projects/org/repo/assistant",
      {
        message: "Describe this image",
        images: [image],
      },
      200,
    );
    assert.equal(seen, true);
    assert.match(reply.reply, /The image arrived/);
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
  // The server's token replaces the user's own, and nobody sees it.
  assert.match(done.result, /secret=\[redacted\]\n/);
  await api.wait("solved", (_, s) => s.problems.length === 0);

  // Two programs must not share one connection, and a second one must not
  // replace what the first one works with.
  const unused = await api.invite();
  for (const args of [[], [api.origin, unused, "org/other"]]) {
    const twice = api.connect(...args);
    await once(twice, "exit");
    assert.match(twice.errors, /already connected/);
  }
  // A code works once.
  api.env.MERGEYARD_CONNECTION = join(api.home, "second.json");
  const second = api.connect(api.origin, code, "org/repo");
  await once(second, "exit");
  assert.match(second.errors, /not valid any more/);
  delete api.env.MERGEYARD_CONNECTION;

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

test("a computer keeps nothing of a job when its connection ends", async (t) => {
  const api = await setup(t);
  const computer = api.connect(api.origin, await api.invite(), "org/repo");
  await api.start(1, "slow");
  const job = await api.wait("start", () =>
    api.folders().find((job) => existsSync(join(api.work, job, "pid"))),
  );
  // Claude Code keeps conversations by the folder that it runs in.
  const source = realpathSync(join(api.work, job, "source"));
  const history = join(
    api.home,
    ".claude/projects",
    source.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  mkdirSync(history, { recursive: true });
  const exit = once(computer, "exit");
  const [{ id }] = (await api.snapshot()).computers;
  await api.json("computers", { id, remove: true });
  await exit;
  assert(!existsSync(history));
  assert.deepEqual(api.folders(), []);
});

test("a computer says how and where it runs its jobs", async (t) => {
  const api = await setup(t);
  const program = api.connect(api.origin, await api.invite(), "org/repo");
  const computer = await api.wait("check", (_, s) =>
    s.computers.find((c) => c.info),
  );
  assert.equal(computer.way, "Local folder");
  // This folder is outside the user's home folder.
  assert.equal(computer.folder, api.work);

  // It stays while the computer is offline, and the next connection says it
  // again.
  await program.stop();
  const offline = await api.wait(
    "end",
    (_, s) => !s.server.online.length && s.computers[0],
  );
  assert.equal(offline.folder, api.work);
  api.env.MERGEYARD_WORK = join(api.home, "elsewhere");
  api.connect();
  await api.wait(
    "new folder",
    (_, s) => s.computers[0].folder === "~/elsewhere/work",
  );
});

for (const failedFirst of [false, true])
  test(`a program that is installed ${failedFirst ? "after a job missed it" : "before the first job"} is found without a restart`, async (t) => {
    const api = await setup(t);
    const tools = join(api.home, "tools");
    const profile = (path) =>
      writeFileSync(join(api.home, ".profile"), `export PATH="${path}"\n`);
    profile("/usr/bin:/bin");
    api.connect(api.origin, await api.invite(), "org/repo");
    await api.wait(
      "missing program",
      (_, s) =>
        s.computers[0]?.info === "Install claude or codex on this computer.",
    );
    // Containers are there without Docker as well, and say what is missing.
    if (!existsSync("/usr/bin/docker")) {
      const { ways } = (await api.snapshot()).computers[0];
      const way = JSON.parse(ways).find((w) => w.id === "container");
      assert.match(way.problem, /^Docker is not installed\./);
    }
    if (failedFirst) {
      // The job waits for it and says so.
      await api.start(1, "fix");
      await api.wait(
        "reason",
        (runs, s) =>
          runs[0].state === "Queued" &&
          /^Claude Code is not installed on .*Install it there/.test(
            runs[0].result,
          ) &&
          s.problems.length === 1,
      );
    }
    // It answers like a Claude Code without a sign-in.
    mkdirSync(tools);
    const failed = {
      type: "result",
      subtype: "success",
      is_error: true,
      result: "Not logged in · Please run /login",
    };
    writeFileSync(
      join(tools, "claude"),
      `#!/bin/sh\n[ "$1" = --version ] && echo "9.9 (Test)" && exit\n[ "$1" = auth ] && echo '{"loggedIn":false}' && exit 1\ncat >/dev/null\necho '${JSON.stringify(failed)}'\n`,
      { mode: 0o755 },
    );
    profile(tools + ":/usr/bin:/bin");
    await api.wait("check", (_, s) => /, 9\.9/.test(s.computers[0].info));
    const [{ agents }] = (await api.snapshot()).computers;
    const claude = JSON.parse(agents).find((a) => a.id === "claude");
    assert.equal(claude.signedOut, true);
    if (!failedFirst) await api.start(1, "fix");
    const run = await api.ended(1);
    assert.equal(run.state, "Blocked");
    assert.match(
      run.result,
      /Please run \/login\. Sign in to Claude Code under Computers, or replace its imported subscription token there\.$/,
    );
  });

test("an agent's program is signed in from the page, without a browser there", async (t) => {
  const api = await setup(t);
  const tools = join(api.home, "tools");
  mkdirSync(tools);
  writeFileSync(
    join(api.home, ".profile"),
    `export PATH="${tools}:/usr/bin:/bin"\n`,
  );
  // They sign in like the real programs, but accept only the code of this test.
  writeFileSync(
    join(tools, "claude"),
    `#!/bin/sh
case "$1 $2" in
  --version*) echo "9.9 (Test)" ;;
  "auth status") { [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] || [ -f "$HOME/claude" ]; } && printf '{\\n"loggedIn":true,\\n"authMethod":"oauth_token"\\n}\\n' || { echo '{"loggedIn":false}'; exit 1; } ;;
  "--print --output-format")
    cat >/dev/null
    case "$CLAUDE_CODE_OAUTH_TOKEN" in
      sentinel-good) echo '{"type":"result","subtype":"success","is_error":false}' ;;
      sentinel-slow) touch "$HOME/checking-token"; sleep 300 ;;
      *) echo "private: $CLAUDE_CODE_OAUTH_TOKEN" >&2; echo '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}' ;;
    esac ;;
  "auth login")
    [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] || exit 99
    echo $$ > "$HOME/pid"
    echo "$3" > "$HOME/account"
    echo "If the browser didn't open, visit: https://example.com/claude?state=1"
    printf 'Paste code here if prompted > '
    read -r code
    [ "$code" = "right#code" ] || { echo "Couldn't log in: wrong code" >&2; exit 1; }
    touch "$HOME/claude" ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(tools, "codex"),
    `#!${process.execPath}
const { existsSync, writeFileSync, readFileSync } = require("node:fs");
const file = process.env.HOME + "/codex";
const authFile = (process.env.CODEX_HOME || process.env.HOME + "/.codex") + "/auth.json";
if (process.argv[2] === "--version") {
  console.log("codex 9.9");
  process.exit();
}
const say = (value) => console.log(JSON.stringify(value));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "config/read") return say({ id, result: { config: {
    cli_auth_credentials_store: existsSync(file + "-store") ? readFileSync(file + "-store", "utf8") : "file"
  } } });
  if (method === "account/read") {
    if (params.refreshToken) {
      const auth = JSON.parse(readFileSync(authFile, "utf8"));
      if (auth.tokens.access_token === "sentinel-bad-access")
        return say({ id, error: { message: auth.tokens.access_token } });
      if (auth.tokens.access_token === "sentinel-slow-access") {
        writeFileSync(file + "-checking", "");
        return;
      }
      auth.tokens.refresh_token += "-renewed";
      auth.last_refresh = new Date().toISOString();
      writeFileSync(authFile, JSON.stringify(auth));
    }
    return say({ id, result: { account: existsSync(file) || existsSync(authFile) ? { type: "chatgpt" } : null, requiresOpenaiAuth: true } });
  }
  if (method !== "account/login/start") return id && say({ id, result: {} });
  if (params.type !== "chatgptDeviceCode") return say({ id, error: { message: "no" } });
  say({ id, result: { type: params.type, loginId: "1", verificationUrl: "https://example.com/codex", userCode: "ABCD-1234" } });
  const timer = setInterval(() => {
    if (!existsSync(file + "-approved")) return;
    clearInterval(timer);
    writeFileSync(file, "");
    say({ method: "account/login/completed", params: { loginId: "1", success: true, error: null } });
  }, 50);
}).on("close", () => process.exit());
`,
    { mode: 0o755 },
  );
  const program = api.connect(api.origin, await api.invite(), "org/repo");
  const out = (s) =>
    JSON.parse(s.computers[0]?.agents ?? "[]").map((a) => !!a.signedOut);
  await api.wait("both signed out", (_, s) => String(out(s)) === "true,true");
  const [{ id: computer }] = (await api.snapshot()).computers;
  const path = "computers/sign-in";
  const start = async (agent, account, credential) =>
    path +
    "/" +
    (await api.json(path, { computer, agent, account, credential }, 200)).id;
  const state = async (open, ready) => {
    for (let i = 0; i < 300; i++) {
      const reply = await api.read(open);
      if (ready(reply)) return reply;
      await delay(50);
    }
    assert.fail("The sign-in does not go on");
  };
  await api.json(path, { computer, agent: "other" }, 400);

  // The kind of account is always a choice.
  await api.json(path, { computer, agent: "claude" }, 400);

  // Import checks the token before changing anything and never exposes it.
  await api.json(
    path,
    {
      computer,
      agent: "claude",
      account: "subscription",
      credential: "sentinel-good",
    },
    400,
  );
  await api.json(
    path,
    { computer, agent: "claude", credential: "x".repeat(65537) },
    400,
  );
  const imported = join(api.home, ".claude", "mergeyard-token");
  let open = await start("claude", undefined, "sentinel-\ngood");
  let checked = await state(open, (s) => s.done);
  assert.equal(checked.problem, null);
  assert.equal(readFileSync(imported, "utf8"), "sentinel-good");
  assert.equal(checked.url, null);
  assert.deepEqual(out(await api.snapshot()), [false, true]);
  await api.json("workflows", {
    repo: "org/repo",
    version: 1,
    flow: {
      entry: "token",
      steps: [
        {
          id: "token",
          name: "Use imported login",
          type: "command",
          instructions:
            '[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && [ "$CLAUDE_CODE_OAUTH_TOKEN" = "$(cat "$HOME/.claude/mergeyard-token")" ] && echo "The job received its subscription"',
        },
      ],
    },
  });
  await api.start(23, "token", 2);
  assert.match(
    (await api.ended(23)).result,
    /The job received its subscription/,
  );
  open = await start("claude", undefined, "sentinel-invalid");
  checked = await state(open, (s) => s.done);
  assert.match(checked.problem, /refused/);
  assert(!JSON.stringify(checked).includes("sentinel-"));
  assert.equal(readFileSync(imported, "utf8"), "sentinel-good");
  writeFileSync(
    join(api.home, ".profile"),
    `export PATH="${tools}:/usr/bin:/bin"\nexport ANTHROPIC_API_KEY=sentinel-api\n`,
  );
  open = await start("claude", undefined, "sentinel-good");
  checked = await state(open, (s) => s.done);
  assert.match(checked.problem, /ANTHROPIC_API_KEY/);
  assert(!checked.problem.includes("sentinel-api"));
  writeFileSync(
    join(api.home, ".profile"),
    `export PATH="${tools}:/usr/bin:/bin"\n`,
  );
  open = await start("claude", undefined, "sentinel-slow");
  for (let i = 0; !existsSync(join(api.home, "checking-token")); i++) {
    assert(i < 200);
    await delay(25);
  }
  await api.json(open, {});
  for (
    let i = 0;
    readdirSync(join(api.home, ".claude")).some((p) =>
      p.startsWith(".mergeyard-import-"),
    );
    i++
  ) {
    assert(i < 200);
    await delay(25);
  }
  assert.equal(readFileSync(imported, "utf8"), "sentinel-good");

  // A wrong code ends it and says why, without discarding the imported token.
  open = await start("claude", "subscription");
  let now = await state(open, (s) => s.url);
  assert.equal(now.url, "https://example.com/claude?state=1");
  assert.equal(now.code, null);
  await api.json(open, { code: "wrong" });
  now = await state(open, (s) => s.done);
  assert.match(now.problem, /wrong code/);
  assert.equal(readFileSync(imported, "utf8"), "sentinel-good");
  await api.json(open, { code: "right#code" }, 409);
  const account = () => readFileSync(join(api.home, "account"), "utf8").trim();
  assert.equal(account(), "--claudeai");
  // Cancelling ends the program there.
  open = await start("claude", "subscription");
  await state(open, (s) => s.url);
  const pid = Number(readFileSync(join(api.home, "pid"), "utf8"));
  await api.json(open, {});
  for (let i = 0; ; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    assert(i < 100, "The program still runs");
    await delay(50);
  }
  // The right one works, and the page shows it at once.
  open = await start("claude", "console");
  await state(open, (s) => s.url);
  assert.equal(account(), "--console");
  await api.json(open, { code: " right#code\n" });
  now = await state(open, (s) => s.done);
  assert.equal(now.problem, null);
  assert.deepEqual(out(await api.snapshot()), [false, true]);

  assert(!existsSync(imported));
  // Codex installs the refreshed credential, not the now-spent original.
  const credential = (access = "sentinel-access") =>
    JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: "sentinel-identity",
        access_token: access,
        refresh_token: "sentinel-refresh",
      },
      last_refresh: "2020-01-01T00:00:00Z",
    });
  const codexAuth = join(api.home, ".codex", "auth.json");
  open = await start("codex", undefined, credential());
  checked = await state(open, (s) => s.done);
  assert.equal(checked.problem, null);
  const saved = readFileSync(codexAuth, "utf8");
  assert.equal(
    JSON.parse(saved).tokens.refresh_token,
    "sentinel-refresh-renewed",
  );
  assert.deepEqual(out(await api.snapshot()), [false, false]);
  for (const store of ["keyring", "auto", "ephemeral"]) {
    writeFileSync(join(api.home, "codex-store"), store);
    open = await start("codex", undefined, credential());
    checked = await state(open, (s) => s.done);
    assert.match(checked.problem, /requires cli_auth_credentials_store/);
    assert.equal(readFileSync(codexAuth, "utf8"), saved);
  }
  rmSync(join(api.home, "codex-store"));
  open = await start("codex", undefined, credential("sentinel-bad-access"));
  checked = await state(open, (s) => s.done);
  assert.match(checked.problem, /could not refresh/);
  assert(!checked.problem.includes("sentinel-"));
  assert.equal(readFileSync(codexAuth, "utf8"), saved);
  open = await start("codex", undefined, credential("sentinel-slow-access"));
  for (let i = 0; !existsSync(join(api.home, "codex-checking")); i++) {
    assert(i < 200);
    await delay(25);
  }
  await api.json(open, {});
  for (
    let i = 0;
    readdirSync(join(api.home, ".codex")).some((p) =>
      p.startsWith(".mergeyard-import-"),
    );
    i++
  ) {
    assert(i < 200);
    await delay(25);
  }
  assert.equal(readFileSync(codexAuth, "utf8"), saved);
  assert(!JSON.stringify(await api.snapshot()).includes("sentinel-"));
  assert(!api.db(".dump").includes("sentinel-"));

  // Codex hears itself that its code was entered.
  open = await start("codex");
  now = await state(open, (s) => s.url);
  assert.deepEqual(
    [now.url, now.code],
    ["https://example.com/codex", "ABCD-1234"],
  );
  writeFileSync(join(api.home, "codex-approved"), "");
  now = await state(open, (s) => s.done);
  assert.equal(now.problem, null);
  assert.deepEqual(out(await api.snapshot()), [false, false]);

  await program.stop();
  await api.wait("offline", (_, s) => !s.server.online.length);
  const refused = await api.json(path, { computer, agent: "codex" }, 400);
  assert.match(refused.error, /offline/);
});

test("an agent's program is installed from the page and found afterwards", async (t) => {
  // It stands for the site of the maker.
  let script = "echo 'No space left' >&2; exit 1";
  const asked = [];
  const api = await setup(t, {
    installer: (req, res) => {
      asked.push(req.url);
      if (!script) return res.writeHead(500).end();
      res.end(script);
    },
  });
  // The folder of the installer is not on the PATH of this user.
  writeFileSync(join(api.home, ".profile"), 'export PATH="/usr/bin:/bin"\n');
  api.connect(api.origin, await api.invite(), "org/repo");
  const agents = (s) => s.computers[0]?.agents;
  await api.wait("no agents", (_, s) => agents(s) === "[]");
  const [{ id: computer }] = (await api.snapshot()).computers;
  const install = async (agent) => {
    const { id } = await api.json(
      "computers/install",
      { computer, agent },
      200,
    );
    for (let i = 0; i < 300; i++) {
      const reply = await api.read("computers/sign-in/" + id);
      if (reply.done) return reply.problem;
      await delay(50);
    }
    assert.fail("The installation does not end");
  };
  await api.json("computers/install", { computer, agent: "other" }, 400);
  assert.match(
    await install("claude"),
    /^The installer failed\. No space left$/,
  );
  script = "";
  assert.match(await install("claude"), /Cannot download http/);
  script = "true";
  assert.match(await install("claude"), /claude was not found/);
  script = `mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho "9.9 (Test)"\\n' > "$HOME/.local/bin/claude"
chmod +x "$HOME/.local/bin/claude"`;
  assert.equal(await install("claude"), null);
  assert.deepEqual(
    JSON.parse(agents(await api.snapshot())).map((a) => a.id),
    ["claude"],
  );
  script = "exit 1";
  await install("codex");
  assert.deepEqual([...new Set(asked)], ["/install.sh", "/codex/install.sh"]);
});

test(
  "GitHub CLI is installed from its release, checked and never replaced",
  {
    skip:
      (existsSync("/usr/bin/gh") || existsSync("/bin/gh")) &&
      "This system has GitHub CLI in a folder that the test needs",
  },
  async (t) => {
    const linux = process.platform === "linux";
    const system = linux ? "linux" : "macOS";
    const arch = process.arch === "x64" ? "amd64" : "arm64";
    const name = `gh_9.8.7_${system}_${arch}`;
    const archive = name + (linux ? ".tar.gz" : ".zip");
    const release = mkdtempSync(join(tmpdir(), "mergeyard-release-"));
    t.after(() => rmSync(release, { recursive: true, force: true }));
    const pack = (script) => {
      const bin = join(release, name, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "gh"), script);
      chmodSync(join(bin, "gh"), 0o755);
      const file = join(release, archive);
      rmSync(file, { force: true });
      execFileSync("tar", ["-a", "-cf", file, "-C", release, name]);
      return readFileSync(file);
    };
    let data = pack("#!/bin/sh\necho 'gh version 9.8.7'\n");
    let sum = "0".repeat(64);
    let hold = false;
    const asked = [];
    const releases = "/cli/cli/releases";
    const api = await setup(t, {
      installer: (req, res) => {
        asked.push(req.url);
        const file = req.url.replace(releases + "/download/v9.8.7/", "");
        if (req.url === releases + "/latest")
          return res
            .writeHead(302, { location: releases + "/tag/v9.8.7" })
            .end();
        if (req.url === releases + "/tag/v9.8.7") return res.end("A page");
        if (file === "gh_9.8.7_checksums.txt")
          return res.end(`${"1".repeat(64)}  other.zip\n${sum}  ${archive}\n`);
        if (file === archive) return hold || res.end(data);
        res.writeHead(404).end();
      },
    });
    writeFileSync(join(api.home, ".profile"), 'export PATH="/usr/bin:/bin"\n');
    api.connect(api.origin, await api.invite(), "org/repo");
    const lacks = (s) => !!JSON.parse(s.computers[0]?.ways ?? "[]")[0]?.lacksGh;
    await api.wait("no GitHub CLI", (_, s) => lacks(s));
    const [{ id: computer, ways }] = (await api.snapshot()).computers;
    // Containers bring it along.
    assert(!("lacksGh" in JSON.parse(ways)[1]));
    // A job reads the environment that the next ones share.
    const look = {
      id: "look",
      type: "command",
      name: "Look",
      instructions: "gh --version || echo nothing; exit 10",
    };
    await api.json("workflows", {
      repo: "org/repo",
      version: 1,
      flow: { entry: "look", steps: [look] },
    });
    await api.start(1, "look", 2);
    assert.match((await api.ended(1)).result, /nothing/);

    const begin = async () =>
      (await api.json("computers/install", { computer, agent: "gh" }, 200)).id;
    const install = async () => {
      const id = await begin();
      for (let i = 0; i < 600; i++) {
        const reply = await api.read("computers/sign-in/" + id);
        if (reply.done) return reply.problem;
        await delay(50);
      }
      assert.fail("The installation does not end");
    };
    const bin = join(api.home, ".local/bin");
    assert.match(await install(), /does not match its published checksum/);
    assert(!existsSync(join(api.home, ".local")));

    const right = () => createHash("sha256").update(data).digest("hex");
    // Someone cancels it during the download.
    hold = true;
    asked.length = 0;
    const id = await begin();
    await api.wait("download", () => asked.some((u) => u.endsWith(archive)));
    await api.json("computers/sign-in/" + id, {});
    hold = false;
    assert(!existsSync(join(api.home, ".local")));

    data = pack("#!/bin/sh\necho 'Wrong system' >&2; exit 1\n");
    sum = right();
    assert.match(await install(), /does not start\. Wrong system/);
    assert.deepEqual(readdirSync(bin), []);

    // One that cannot run is still not ours to replace.
    data = pack("#!/bin/sh\necho 'gh version 9.8.7'\n");
    sum = right();
    writeFileSync(join(bin, "gh"), "mine", { mode: 0o600 });
    assert.match(await install(), /gh is already there/);
    assert.equal(readFileSync(join(bin, "gh"), "utf8"), "mine");
    assert.deepEqual(readdirSync(bin), ["gh"]);
    rmSync(join(bin, "gh"));

    assert.equal(await install(), null);
    assert.deepEqual(readdirSync(bin), ["gh"]);
    assert(!lacks(await api.snapshot()));
    await api.start(2, "look", 2);
    assert.match((await api.ended(2)).result, /gh version 9\.8\.7/);

    // Nothing is downloaded where it is installed.
    asked.length = 0;
    assert.equal(await install(), null);
    assert.deepEqual(asked, []);
  },
);

test("a new connection forgets where the last one ran its jobs", async (t) => {
  const secret = "computer-can-print-this";
  const api = await server(
    t,
    {
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:9",
      MERGEYARD_GITHUB_TOKEN: secret,
    },
    true,
  );
  const db = (sql) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 2000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      sql,
    ])
      .toString()
      .trim();
  const until = async (expected) => {
    let row;
    for (let i = 0; i < 100; i++) {
      row = db("SELECT way,folder FROM computers WHERE id='desk'");
      if (row === expected) return;
      await delay(50);
    }
    assert.equal(row, expected);
  };
  const { computer } = api;
  const reconnect = async (check) => {
    const before = computer.checks();
    computer.check = check;
    computer.disconnect();
    for (let i = 0; computer.checks() === before; i++) {
      assert(i < 100, "The computer did not come back");
      await delay(20);
    }
  };
  // Nothing that a computer says shows a token.
  computer.place = { way: "Way " + secret, folder: "/one/" + secret };
  await reconnect();
  await until("Way [redacted]|/one/[redacted]");

  // The check fails, and the next one works.
  await reconnect(() => {
    throw new Error("no answer");
  });
  await until("|");
  computer.place = { way: "Way", folder: "/two" };
  computer.check = undefined;
  await until("Way|/two");

  // The answer is late.
  let answer;
  await reconnect(() => new Promise((resolve) => (answer = resolve)));
  await until("|");
  answer({ code: 0, out: "{}", place: { way: "Way", folder: "/three" } });
  await until("Way|/three");

  // An earlier program says nothing about it.
  computer.place = undefined;
  await reconnect();
  await until("|");
});

test("the server's own computer reports the same", async (t) => {
  const api = await server(t, { MERGEYARD_LOCAL: "1" }, false);
  const db = (sql) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 2000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      sql,
    ])
      .toString()
      .trim();
  const reported = async () => {
    for (let i = 0; i < 200; i++) {
      const row = db("SELECT way,folder FROM computers WHERE id='local'");
      if (row !== "|") return row;
      await delay(50);
    }
  };
  assert.equal(await reported(), "Local folder|~/.mergeyard/work");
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
