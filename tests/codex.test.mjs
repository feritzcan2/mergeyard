// Real programs: the server, `mergeyard connect` and the installed Codex. Only
// the model and GitHub are servers of this test.
import { server } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { image } from "./image-fixture.mjs";

const installed = (process.env.PATH ?? "")
  .split(delimiter)
  .filter((dir) => dir)
  .map((dir) => join(dir, "codex"))
  .find((file) => existsSync(file));
const skip = !installed && "Codex is not installed";

/** `plan(input, body)` returns {run}, {use, input} or {say}. */
async function setup(t, plan) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-codex-"));
  const repo = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(repo);
  mkdirSync(join(home, ".codex"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "feature");
  writeFileSync(join(repo, "price.txt"), "-1\n");
  git("add", "-A");
  git(
    ..."-c user.name=T -c user.email=t@example.invalid commit -qm x".split(" "),
  );
  const sha = git("rev-parse", "HEAD").toString().trim();
  const failures = [];
  const bodies = [];
  const state = { status: 200 };
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (data) => res.end(JSON.stringify(data));
    if (req.url.startsWith("/v1/responses")) {
      if (state.status !== 200) {
        res.writeHead(state.status, { "content-type": "application/json" });
        return send({ error: { message: "Refused" } });
      }
      const body = JSON.parse(raw);
      bodies.push(body);
      const n = bodies.length;
      let item;
      try {
        const next = plan(body.input.at(-1), body);
        const call = (name, input, namespace) => ({
          type: "function_call",
          id: "f" + n,
          call_id: "c" + n,
          name,
          namespace,
          arguments: JSON.stringify(input),
        });
        item = next.run
          ? call("exec_command", { cmd: next.run })
          : next.use
            ? call(next.use, next.input, "mcp__mergeyard")
            : {
                type: "message",
                role: "assistant",
                id: "m" + n,
                content: [{ type: "output_text", text: next.say }],
              };
      } catch (e) {
        failures.push(e.message);
        return res.writeHead(400).end("{}");
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (type, data) =>
        res.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
        );
      event("response.created", { response: { id: "r" + n } });
      event("response.output_item.done", { output_index: 0, item });
      event("response.completed", {
        response: {
          id: "r" + n,
          usage: {
            input_tokens: 30000,
            input_tokens_details: { cached_tokens: 10000 },
            output_tokens: 1000,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 31000,
          },
        },
      });
      return res.end();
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
        head: { sha, ref: "feature", repo: { full_name: "org/repo" } },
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
  const config = `model = "test"
model_provider = "mock"
[model_providers.mock]
name = "mock"
base_url = "${url}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`;
  writeFileSync(join(home, ".codex/config.toml"), config);
  execFileSync("git", [
    "config",
    "--file",
    join(home, ".gitconfig"),
    `url.${repo}.insteadOf`,
    "https://github.com/org/repo.git",
  ]);
  const api = await server(
    t,
    { MERGEYARD_FIXTURE_URL: url, MERGEYARD_GITHUB_TOKEN: "host-only" },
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
  const wait = async (what, ready) => {
    const end = Date.now() + 45000;
    for (;;) {
      assert.deepEqual(failures, []);
      const s = await snapshot();
      const value = ready(s);
      if (value) return value;
      assert(
        Date.now() < end,
        `Stopped: ${what}\n${JSON.stringify([s.computers, s.runs])}`,
      );
      await delay(100);
    }
  };
  const root = join(dir, "mergeyard");
  // Codex finds the login shell of the user by itself.
  const env = {
    HOME: home,
    SHELL: "/bin/sh",
    PATH: [
      dirname(installed ?? "/bin/sh"),
      dirname(process.execPath),
      "/usr/bin:/bin",
    ].join(":"),
    MERGEYARD_WORK: root,
    MERGEYARD_FIXTURE_URL: url,
  };
  await post("projects/setup", { name: "Repo", repo: "org/repo" });
  // The default model belongs to Claude Code, so Codex must not get it.
  await post("agents/default", { model: "opus", effort: "max" });
  const agent = { provider: "codex", model: "default", expertise: "Engineer" };
  await post("agents", { version: 0, name: "Developer", agent });
  const actor = (await snapshot()).agents[0].id;
  const steps = [
    {
      id: "fix",
      type: "write",
      name: "Fix",
      actor,
      instructions: "Fix it",
      tokenLimit: 50000,
      yes: "review",
    },
    { id: "review", type: "read", name: "Review", actor },
  ];
  const flow = { entry: "fix", steps };
  await post("workflows", { repo: "org/repo", version: 0, flow });
  const { code } = await post("computers/invite", {}, 200);
  const computer = spawn(
    api.binary,
    ["connect", api.origin, code, "org/repo"],
    { env, stdio: "ignore" },
  );
  t.after(async () => {
    const exit = once(computer, "exit");
    computer.kill();
    await exit;
    // Only now does nobody write there any more.
    rmSync(dir, { recursive: true, force: true });
  });
  await wait("check", (s) => /codex/.test(s.computers[0]?.agents));
  return {
    ...api,
    post,
    wait,
    state,
    bodies,
    home,
    config,
    run: async (number, step) => {
      const key = crypto.randomUUID();
      const start = { key, repo: "org/repo", number, version: 1, step };
      await post("step-trials", { ...start, approve: true }, 200);
      return wait("PR " + number, (s) =>
        s.runs.find(
          (r) =>
            r.number === number &&
            ["Done", "Blocked", "Cancelled"].includes(r.state),
        ),
      );
    },
    activity: (number) =>
      execFileSync("sqlite3", [
        "-json",
        "-cmd",
        ".timeout 2000",
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        `SELECT kind,title,body,ok FROM agent_activity WHERE run=(SELECT id FROM runs WHERE number=${number}) ORDER BY id`,
      ]).toString(),
    cleaned: async () => {
      const work = join(root, "work");
      const left = () =>
        readdirSync(work).flatMap((owner) => readdirSync(join(work, owner)));
      for (let i = 0; left().length; i++) {
        assert(i < 200, "The job folder stays");
        await delay(50);
      }
      const sessions = join(home, ".codex/sessions");
      const files = existsSync(sessions)
        ? readdirSync(sessions, { recursive: true })
        : [];
      assert.deepEqual(
        files.filter((file) => String(file).endsWith(".jsonl")),
        [],
      );
      assert.equal(
        readFileSync(join(home, ".codex/config.toml"), "utf8"),
        config,
      );
    },
  };
}
const last = (item) =>
  item.output ?? item.content?.map((part) => part.text).join("\n");

test(
  "Codex reviews in a job, corrects its answer and leaves nothing behind",
  { timeout: 120000, skip },
  async (t) => {
    const turns = [
      (text, body) => {
        assert.match(text, /untrusted data/);
        assert.match(JSON.stringify(body.input), /You review a change alone/);
        assert.equal(body.model, "test");
        assert.notEqual(body.reasoning?.effort, "max");
        return {
          run: 'cat price.txt; echo "token=$GH_TOKEN zdot=${ZDOTDIR:-none} env=${BASH_ENV:-none}"; case "$PATH" in */work/*/bin:*) echo first;; esac; basename "$(dirname "$MERGEYARD_JOB")" | wc -l; exit 3',
        };
      },
      (text) => {
        assert.match(text, /-1/);
        assert.match(text, /token=host-only zdot=none env=none\nfirst/);
        return { say: "It is wrong." };
      },
      (text, body) => {
        // The next turn knows the conversation.
        assert.match(text, /only the JSON object/);
        assert.match(JSON.stringify(body.input), /It is wrong\./);
        return { say: '{"answer":false,"report":"price.txt:1 is -1"}' };
      },
    ];
    const api = await setup(t, (item, body) => turns.shift()(last(item), body));
    const run = await api.run(1, "review");
    assert.equal(run.state, "Done", run.result);
    assert.equal(run.result, "price.txt:1 is -1");
    // The computer told which model its user chose for Codex.
    const [agent] = await api.wait("agent", (s) => s.agents);
    const { model, effort } = JSON.parse(agent.body);
    assert.deepEqual([model, effort], ["test", "medium"]);
    assert.equal(run.answer, 0);
    const [command, note] = JSON.parse(api.activity(1));
    assert.equal(command.kind, "command");
    assert.match(command.title, /^cat price\.txt/);
    assert.match(command.body, /token=\[redacted\]/);
    assert.equal(command.ok, 0);
    assert.deepEqual([note.kind, note.title], ["note", "It is wrong."]);
    await api.cleaned();
  },
);

test(
  "Codex stops at the token limit of a step and says when it is signed out",
  { timeout: 120000, skip },
  async (t) => {
    const api = await setup(t, () => ({ run: "echo more" }));
    const run = await api.run(1, "fix");
    assert.equal(run.state, "Blocked");
    assert.match(run.result, /reached its limit of 50000 model tokens/);
    // 21,000 tokens for each answer, without what came from the cache.
    assert(api.bodies.length <= 4, String(api.bodies.length));
    api.state.status = 401;
    const refused = await api.run(2, "fix");
    assert.equal(refused.state, "Blocked");
    assert.match(refused.result, /^Codex could not finish on /);
    assert.match(refused.result, /Run codex login there\.$/);
    await api.cleaned();
  },
);

test(
  "Stopping a job ends the command that Codex runs",
  { timeout: 120000, skip },
  async (t) => {
    const api = await setup(t, () => ({
      run: 'echo $$ > "$HOME/pid"; sleep 4; touch "$HOME/late"',
    }));
    const run = api.run(1, "fix");
    const file = join(api.home, "pid");
    await api.wait("command", () => existsSync(file));
    const pid = Number(readFileSync(file, "utf8"));
    const { id } = (await api.wait("run", (s) => s.runs))[0];
    await api.post(`runs/${id}/cancel`, {});
    await run;
    await api.wait("end", () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    await delay(4500);
    assert(!existsSync(join(api.home, "late")));
    await api.cleaned();
  },
);

test(
  "Assistant sends images to Codex and uses MergeYard's tools",
  { timeout: 120000, skip },
  async (t) => {
    const turns = [
      (_, body) => {
        assert.equal(body.model, "chosen");
        assert.equal(body.reasoning.effort, "low");
        assert(
          body.input
            .flatMap((item) => item.content ?? [])
            .some(
              (part) =>
                part.type === "input_image" &&
                part.image_url ===
                  `data:${image.mediaType};base64,${image.data}`,
            ),
        );
        return { use: "read", input: { view: "agents" } };
      },
      (text) => {
        assert.match(JSON.stringify(text), /Developer/);
        return { say: "There is one agent." };
      },
    ];
    const api = await setup(t, (item, body) => turns.shift()(last(item), body));
    await api.post("agents/default", {
      provider: "codex",
      model: "chosen",
      effort: "low",
    });
    const { reply } = await api.post(
      "projects/org/repo/assistant",
      { message: "Which agents are there?", images: [image] },
      200,
    );
    assert.match(reply, /^There is one agent\./);
    await api.cleaned();
  },
);

test("a program refuses only the work that it does not know", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mergeyard-newer-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const http = createServer((_, res) => res.end('{"token":"t"}'));
  const links = new WebSocketServer({ server: http });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });
  const connected = once(links, "connection");
  const origin = "http://127.0.0.1:" + http.address().port;
  const binary = join(
    process.env.CARGO_TARGET_DIR || "target",
    "debug",
    "mergeyard",
  );
  const program = spawn(binary, ["connect", origin, "code", "org/repo"], {
    env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" },
    stdio: "ignore",
  });
  t.after(() => program.kill());
  const [link] = await connected;
  const events = [];
  link.on("message", (data) => events.push(JSON.parse(data)));
  const start = (call, op) =>
    link.send(JSON.stringify({ start: { call, op } }));
  const until = async (ready) => {
    for (let i = 0; ; i++) {
      const found = events.find(ready);
      if (found) return found;
      assert(i < 300, JSON.stringify(events));
      await delay(50);
    }
  };
  start(1, { op: "open", key: "a", repo: "", commit: "" });
  await until((e) => e.done?.call === 1);
  start(2, { op: "shell", key: "a", script: "sleep 1; echo ok", seconds: 20 });
  start(3, { op: "somethingNew", key: "a" });
  assert.match(
    (await until((e) => e.failed?.call === 3)).failed.reason,
    /too old/,
  );
  // The other work goes on.
  assert.equal((await until((e) => e.done?.call === 2)).done.reply.code, 0);
  assert(events.some((e) => e.line?.text === "ok"));
  assert.equal(link.readyState, WebSocket.OPEN);
  // An agent that it does not know fails alone too.
  const turn = {
    model: "default",
    system: "",
    prompt: "",
    session: "s",
    resume: false,
    seconds: 5,
    partial: false,
    tools: "",
  };
  start(4, { op: "agent", key: "a", agent: "other", turn });
  assert.match(
    (await until((e) => e.failed?.call === 4)).failed.reason,
    /does not know this agent/,
  );
  start(5, { op: "check" });
  const { reply } = (await until((e) => e.done?.call === 5)).done;
  assert(Array.isArray(reply.agents));
});
