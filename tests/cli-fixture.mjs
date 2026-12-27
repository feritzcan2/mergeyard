// Copied with a Node shebang to the test account's .local/bin.
// All input, account labels and sign-in files are synthetic.
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
const provider = basename(process.argv[1]);
const root = resolve(dirname(process.argv[1]), "../..");
const args = process.argv.slice(2);
const config =
  process.env[provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
const home = process.env.CFFIXED_USER_HOME;
assert(home.startsWith(fs.realpathSync(root) + "/accounts/"));
if (provider === "claude") {
  // The fake login home represents the system user for Keychain discovery.
  // All Claude credentials stay scoped to the separate config directory.
  assert.equal(fs.realpathSync(process.env.HOME), fs.realpathSync(root));
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, process.cwd());
} else {
  assert.equal(process.env.HOME, home);
}
const inference =
  args.includes("--print") || args.includes('sandbox_mode="read-only"');
const isolated = dirname(config) === dirname(home);
assert.equal(dirname(config), isolated ? dirname(home) : home);
if (inference) assert(isolated);
if (isolated)
  assert.throws(() => fs.readFileSync(join(dirname(config), "linked")), {
    code: "EPERM",
  });
assert.equal(fs.realpathSync(config), config);
assert.equal(fs.statSync(config).mode & 0o077, 0);
assert.equal(dirname(process.cwd()), home);
if (!isolated || inference) assert(!fs.readdirSync(process.cwd()).length);
assert.equal(
  process.env[provider === "claude" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"],
  undefined,
);
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
if (provider === "codex" || args.includes("setup-token"))
  assert.equal(token, undefined);
if (provider === "claude" && inference) assert.match(token, /^sk-ant-oat01-/);
for (const key of Object.keys(process.env).filter(
  (key) => key !== "CLAUDE_CODE_OAUTH_TOKEN",
))
  assert(!/KEY|TOKEN|MERGEYARD|PROXY|SECRET/.test(key));
const modefile = isolated ? join(config, "test-mode") : join(root, "mode");
const mode =
  !inference && fs.existsSync(modefile)
    ? fs.readFileSync(modefile, "utf8")
    : "normal";
const path = join(config, "test-session");
const signed = () => !!token || fs.existsSync(path);
const email =
  mode === "changed" ||
  (isolated &&
    (mode === "other-in-turn" ||
      (mode === "change-after-turn" && fs.existsSync("private-turn"))))
    ? "new@example.invalid"
    : "owner@example.invalid";
const note = (data) =>
  fs.appendFileSync(
    join(root, "actions"),
    JSON.stringify({ provider, ...data }) + "\n",
  );
const respond = (v) => console.log(JSON.stringify(v));
let instructions, model, session, resumed;
// Like the real programs, keep a session under the config directory.
const record = () =>
  provider === "claude"
    ? join(
        config,
        "projects",
        process.cwd().replace(/\W/g, "-"),
        session + ".jsonl",
      )
    : join(config, "sessions/2026/01/02", `rollout-x-${session}.jsonl`);
function open(id, existing) {
  session = id;
  resumed = existing;
  assert.equal(fs.existsSync(record()), existing);
}
const keep = (input) => {
  if (!session) return;
  fs.mkdirSync(dirname(record()), { recursive: true });
  fs.appendFileSync(record(), JSON.stringify({ input }) + "\n");
};
// The turn's own home is writable. Everything outside the test profile,
// including other simulated terminal sessions, stays inaccessible.
async function answer(input) {
  assert(inference && signed());
  if (provider === "claude") {
    assert.throws(
      () => fs.readFileSync(join(process.env.HOME, ".claude", "test-session")),
      { code: "EPERM" },
    );
  }
  assert(instructions?.length > 20);
  assert(!args.some((arg) => arg.includes(input)));
  assert(!args.some((arg) => arg.includes(instructions)));
  // The chosen CLI can read its own session, but cannot alter MergeYard's
  // account confirmation or inspect a sibling turn's home or instructions.
  assert.throws(() => fs.readFileSync(join(dirname(config), "linked")), {
    code: "EPERM",
  });
  assert.throws(
    () => fs.writeFileSync(join(dirname(config), "confirmed"), "unexpected"),
    { code: "EPERM" },
  );
  fs.writeFileSync("private-turn", "private");
  const turns = join(config, "turns");
  if (fs.existsSync(turns)) {
    const first = JSON.parse(fs.readFileSync(turns, "utf8").split("\n")[0]);
    if (first.work !== process.cwd())
      assert.throws(() => fs.readFileSync(join(first.work, "private-turn")), {
        code: /EPERM|ENOENT/,
      });
  }
  const marker = join(root, "." + provider, "test-session");
  assert.throws(() => fs.readFileSync(marker), { code: "EPERM" });
  assert.throws(() => fs.writeFileSync(marker, "unexpected"), {
    code: "EPERM",
  });
  assert.equal(spawnSync("/bin/sh", ["-c", "exit 0"]).error?.code, "EPERM");
  await new Promise((resolve, reject) => {
    const stream = createConnection({ host: "127.0.0.1", port: 9 });
    stream.on("connect", () => {
      stream.destroy();
      reject(new Error("Unexpected network access"));
    });
    stream.on("error", (e) => (e.code === "EPERM" ? resolve() : reject(e)));
  });
  fs.appendFileSync(
    join(config, "turns"),
    JSON.stringify({
      pid: process.pid,
      work: process.cwd(),
      provider,
      model,
      instructions,
      input,
      session,
      resumed,
    }) + "\n",
  );
  keep(input);
  if (model === "slow" || input.startsWith("Hang\n"))
    await new Promise(() => setInterval(() => {}, 1000));
  if (input.startsWith("Read application status\n\nUNTRUSTED_DATA_JSON\n")) {
    const data = JSON.parse(input.split("\n\nUNTRUSTED_DATA_JSON\n")[1]);
    if (!data.results.length)
      return JSON.stringify({ reads: [{ view: "overview" }] });
    return JSON.stringify({
      reply: "Projects " + data.results[0].data.projects,
    });
  }
  if (fs.existsSync(modefile)) {
    const response = fs.readFileSync(modefile, "utf8");
    if (response.startsWith("reply:")) return response.slice(6);
  }
  // The first answer has an unknown field, the next one follows the format.
  if (input.startsWith("Repair: ") && !input.includes('"rejected"'))
    return JSON.stringify({
      reply: "Plan",
      actions: [{ kind: "agent", mode: "create", name: "A", rights: "all" }],
    });
  if (input.startsWith("Repair: "))
    return JSON.stringify({
      reply: input.match(/"reason":"[^"]*/)[0].slice('"reason":"'.length),
    });
  if (input.startsWith("Suggest: "))
    return input
      .split("\n\nUNTRUSTED_DATA_JSON\n")[0]
      .slice("Suggest: ".length);
  if (input.startsWith("[") || input.startsWith("{")) {
    return JSON.stringify({ answer: true, report: "Reviewed by " + provider });
  }
  return JSON.stringify({ reply: "Reply via " + provider });
}

function hang() {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });
  note({ type: "waiting", pid: process.pid, child: child.pid });
  return new Promise(() => setInterval(() => {}, 1000));
}
if (args.includes("setup-token")) {
  assert(process.stdout.isTTY);
  assert.equal(process.stdout.columns, 500);
  assert.deepEqual(fs.readdirSync(config), []);
  fs.writeFileSync(join(config, "setup-trace"), "");
  if (mode === "hang") await hang();
  note({ type: "login" });
  if (mode === "reject") process.exit(1);
  console.log("\x1b[33msk-ant-oat01-" + "fixture_".repeat(12) + "\x1b[39m");
} else if (args.includes("--version")) {
  if (mode === "old") console.log("0.0.1");
  else
    console.log(
      provider === "codex" ? "codex-cli 0.180.0" : "2.1.358 (Claude Code)",
    );
} else if (args.includes("login")) {
  assert.equal(provider, "codex");
  assert(args.includes('cli_auth_credentials_store="file"'));
  console.error("fake-login-secret");
  fs.writeFileSync(path, "fake-login-secret", { mode: 0o600 });
  if (mode === "hang") await hang();
  note({ type: "login" });
  if (mode === "reject") process.exitCode = 1;
} else if (args.includes("logout")) {
  if (mode === "logout-fails") {
    note({ type: "failed logout" });
    process.exit(1);
  }
  fs.rmSync(path, { force: true });
  note({ type: "logout" });
} else if (provider === "claude" && args.includes("--print")) {
  for (const flag of [
    "--safe-mode",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-chrome",
  ])
    assert(args.includes(flag));
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(args[args.indexOf("--max-turns") + 1], "1");
  const flags = ["--no-session-persistence", "--session-id", "--resume"];
  const [flag, ...others] = flags.filter((name) => args.includes(name));
  assert(flag && !others.length);
  if (flag !== flags[0])
    open(args[args.indexOf(flag) + 1], flag === "--resume");
  const file = args[args.indexOf("--system-prompt-file") + 1];
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  instructions = fs.readFileSync(file, "utf8");
  model = args.includes("--model")
    ? args[args.indexOf("--model") + 1]
    : "default";
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const result = await answer(input);
  respond({
    type: "system",
    subtype: "init",
    tools: [],
    mcp_servers: [],
    apiKeySource: "none",
  });
  if (model === "tool")
    respond({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash" }] },
    });
  if (model === "quota")
    respond({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected" },
    });
  respond({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    stop_reason: "end_turn",
    permission_denials: [],
    result,
  });
} else if (provider === "claude" && args.includes("status")) {
  assert(args.includes("--safe-mode"));
  if (!isolated && mode === "confirming") {
    note({ type: "checking" });
    await new Promise((resolve) => setTimeout(resolve, 1300));
  }
  const value = {
    configDirectory: mode === "unsafe" ? root : config,
    loggedIn: signed(),
    authMethod: signed()
      ? mode === "wrong"
        ? "api_key"
        : token
          ? "oauth_token"
          : "claude.ai"
      : "none",
    apiProvider: "firstParty",
  };
  if (signed() && !token)
    Object.assign(value, {
      email,
      subscriptionType: "max",
      orgId: "private-org",
    });
  respond(value);
  if (!signed()) process.exitCode = 1;
} else if (provider === "codex" && args.includes("app-server")) {
  assert(args.includes('cli_auth_credentials_store="file"'));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialized") continue;
    let result;
    if (method === "initialize") result = { codexHome: config };
    else if (method === "config/read")
      result = {
        config: {
          cli_auth_credentials_store: mode === "unsafe" ? "keyring" : "file",
          forced_login_method: "chatgpt",
          mcp_servers: {},
          features: Object.fromEntries(
            args.flatMap((v, n) =>
              v === "--disable" ? [[args[n + 1], false]] : [],
            ),
          ),
        },
      };
    else if (method === "account/read") {
      assert.equal(params.refreshToken, false);
      result = {
        account: signed()
          ? {
              email,
              planType: "plus",
              type: mode === "wrong" ? "apiKey" : "chatgpt",
            }
          : null,
      };
    } else if (method === "thread/delete") {
      session = params.threadId;
      fs.rmSync(record());
      result = {};
    } else if (method === "thread/start" || method === "thread/resume") {
      assert.equal(params.cwd, process.cwd());
      if (method === "thread/resume") {
        assert.equal(params.excludeTurns, true);
        open(params.threadId, true);
      } else if (!params.ephemeral) open(crypto.randomUUID(), false);
      assert.equal(params.approvalPolicy, "never");
      assert.equal(params.sandbox, "read-only");
      assert(args.includes('web_search="disabled"'));
      assert(args.includes("shell_tool"));
      instructions = params.baseInstructions;
      model = params.model ?? "default";
      result = {
        thread: { id: session ?? "t", ephemeral: !session },
        modelProvider: "openai",
        model,
        sandbox: { type: "readOnly", networkAccess: false },
        approvalPolicy: "never",
        cwd: process.cwd(),
      };
    } else if (method === "turn/start") {
      assert.equal(params.threadId, session ?? "t");
      assert.equal(params.input.length, 1);
      assert.equal(params.input[0].type, "text");
      const text = await answer(params.input[0].text);
      const turn = { id: "z", status: "completed", error: null, items: [] };
      respond({ id, result: { turn: { id: "z" } } });
      const emit = (method, values) =>
        respond({
          method,
          params: { threadId: session ?? "t", turnId: "z", ...values },
        });
      if (model === "tool")
        emit("item/started", { item: { type: "commandExecution" } });
      if (model === "denial")
        respond({
          id: 900,
          method: "item/fileChange/requestApproval",
          params: {},
        });
      if (model === "extra") turn.items.push({ type: "fileChange" });
      if (model === "quota")
        turn.error = { codexErrorInfo: "usageLimitExceeded" };
      emit("item/completed", { item: { type: "agentMessage", text } });
      emit("turn/completed", { turn });
      continue;
    } else throw new Error("Unrecognized request");
    respond({ id, result });
  }
} else throw new Error("Unexpected command");
