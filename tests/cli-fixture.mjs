// Copied with an absolute Node shebang to the test account's .local/bin.
// All input, account labels and sign-in files are synthetic.
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
const provider = basename(process.argv[1]);
const root = resolve(dirname(process.argv[1]), "../..");
const args = process.argv.slice(2);
const config =
  process.env[provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
const home = process.env.HOME;
assert(home.startsWith(fs.realpathSync(root) + "/accounts/"));
assert.equal(process.env.CFFIXED_USER_HOME, home);
assert.equal(dirname(config), home);
assert.equal(fs.realpathSync(config), config);
assert.equal(fs.statSync(config).mode & 0o077, 0);
assert.equal(dirname(process.cwd()), home);
assert(!fs.readdirSync(process.cwd()).length);
assert.equal(
  process.env[provider === "claude" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"],
  undefined,
);
for (const key of Object.keys(process.env))
  assert(!/KEY|TOKEN|MERGEYARD|PROXY|SECRET/.test(key));
const modefile = join(root, "mode");
const mode = fs.existsSync(modefile)
  ? fs.readFileSync(modefile, "utf8")
  : "normal";
const path = join(config, "test-session");
const signed = () => fs.existsSync(path);
const email =
  mode === "changed" ? "new@example.invalid" : "owner@example.invalid";
const note = (data) =>
  fs.appendFileSync(
    join(root, "actions"),
    JSON.stringify({ provider, ...data }) + "\n",
  );
const respond = (v) => console.log(JSON.stringify(v));
if (args.includes("--version")) {
  if (mode === "old") console.log("0.0.1");
  else
    console.log(
      provider === "codex" ? "codex-cli 0.180.0" : "2.1.358 (Claude Code)",
    );
} else if (args.includes("login")) {
  assert(
    provider === "codex"
      ? args.includes('cli_auth_credentials_store="file"')
      : args.includes("--claudeai"),
  );
  console.error("fake-login-secret");
  fs.writeFileSync(path, "fake-login-secret", { mode: 0o600 });
  if (mode === "hang") {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
    });
    note({ type: "waiting", pid: process.pid, child: child.pid });
    setInterval(() => {}, 1000);
  } else {
    note({ type: "login" });
    if (mode === "reject") process.exitCode = 1;
  }
} else if (args.includes("logout")) {
  if (mode === "logout-fails") {
    note({ type: "failed logout" });
    process.exit(1);
  }
  fs.rmSync(path, { force: true });
  note({ type: "logout" });
} else if (provider === "claude" && args.includes("status")) {
  assert(args.includes("--safe-mode"));
  const value = {
    configDirectory: mode === "unsafe" ? root : config,
    loggedIn: signed(),
    authMethod: signed()
      ? mode === "wrong"
        ? "api_key"
        : "claude.ai"
      : "none",
    apiProvider: "firstParty",
  };
  if (signed())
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
    } else throw new Error("Unrecognized request");
    respond({ id, result });
  }
} else throw new Error("Unexpected command");
