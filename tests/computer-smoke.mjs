// Run the real connector against a local peer, without a GitHub account or model.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";

const program = resolve(process.argv[2]);
const windows = process.platform === "win32";
/// Who may open the file, as security identifiers, and whether it inherits.
function access(path) {
  const script = `$acl = Get-Acl -LiteralPath $env:TARGET
ConvertTo-Json -Compress @{
  me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  protected = $acl.AreAccessRulesProtected
  users = @($acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value })
}`;
  const env = { ...process.env, TARGET: path };
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", script],
    { env, encoding: "utf8" },
  );
  return JSON.parse(out);
}
function onlyMine(path) {
  const { me, protected: kept, users } = access(path);
  assert.equal(kept, true, path);
  assert.deepEqual(users, [me], path);
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
test(
  "a computer pairs, checks out a commit, runs Bash and cleans up",
  { timeout: 90000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "MergeYard ü "));
    const repo = "org/test";
    const work = join(dir, "work");
    const connection = join(dir, "connection.json");
    const env = {
      ...process.env,
      MERGEYARD_WORK: work,
      MERGEYARD_CONNECTION: connection,
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
      GIT_ALLOW_PROTOCOL: "file",
    };
    const git = (...args) =>
      execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    const remote = join(dir, "remote");
    git("init", "-q", "-b", "main", remote);
    writeFileSync(join(remote, "example.txt"), "expected\n");
    git("-C", remote, "add", "example.txt");
    git(
      "-C",
      remote,
      "-c",
      "user.email=user@example.org",
      "-c",
      "user.name=Test",
      "commit",
      "-qm",
      "test",
    );
    const commit = git("-C", remote, "rev-parse", "HEAD");
    git(
      "config",
      "--global",
      `url.${pathToFileURL(remote).href}.insteadOf`,
      `https://github.com/${repo}.git`,
    );
    const renewals = [];
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/computers/pair")
        return res.end(JSON.stringify({ token: "test-token" }));
      if (req.url === "/computers/credential") {
        renewals.push(req.headers.authorization);
        return res.end(JSON.stringify({ token: `new-${renewals.length}` }));
      }
      res.writeHead(404).end();
    });
    const peers = new WebSocketServer({ server, path: "/computers/link" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const connected = once(peers, "connection", {
      signal: AbortSignal.timeout(15000),
    });
    const child = spawn(
      program,
      [
        "connect",
        `http://127.0.0.1:${server.address().port}`,
        "test-code",
        repo,
      ],
      { env, stdio: ["ignore", "ignore", "inherit"] },
    );
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
      for (const socket of peers.clients) socket.terminate();
      peers.close();
      server.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    });
    const [link, request] = await connected;
    assert.equal(request.headers.authorization, "Bearer test-token");
    assert.deepEqual(JSON.parse(readFileSync(connection)).projects, [repo]);
    if (windows) {
      onlyMine(connection);
      const second = spawnSync(program, ["connect"], { env, encoding: "utf8" });
      assert.match(second.stderr, /already connected/);
    }
    execFileSync(program, ["allow", "org/another"], { env });
    assert.deepEqual(JSON.parse(readFileSync(connection)).projects, [
      repo,
      "org/another",
    ]);
    let call = 0;
    const key = "job-1";
    async function run(op) {
      const lines = [];
      const number = ++call;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`No answer to ${op.op}`)),
          20000,
        );
        function receive(data) {
          const { line, done, failed } = JSON.parse(data);
          if (line) {
            lines.push(line.text);
            return;
          }
          clearTimeout(timer);
          link.off("message", receive);
          resolve({ lines, reply: done?.reply, reason: failed?.reason });
        }
        link.on("message", receive);
        link.send(
          JSON.stringify({ start: { call: number, op: { key, ...op } } }),
        );
      });
    }
    const open = { op: "open", repo, commit, branch: "main" };
    assert.match(
      (await run({ ...open, repo: "org/other" })).reason,
      /did not allow/,
    );
    const pass = { token: "first", key: "renew-key", name: "", email: "" };
    const opened = await run({ ...open, pass });
    assert.equal(opened.reply?.code, 0, JSON.stringify(opened));
    const given = await run({ op: "give", name: "file.txt", text: "outside" });
    const folder = given.reply.out;
    assert.equal(readFileSync(join(folder, "file.txt"), "utf8"), "outside");
    const shell = (script, seconds = 10) =>
      run({ op: "shell", script, seconds });
    const read = await shell("cat example.txt; git rev-parse HEAD; exit 10");
    assert.equal(read.reply?.code, 10, JSON.stringify(read));
    assert.deepEqual(read.lines, ["expected", commit]);

    // Every program of the job gets a current token.
    const kept = join(folder, "..", "github.json");
    if (windows) onlyMine(kept);
    const age = () => {
      const saved = JSON.parse(readFileSync(kept, "utf8"));
      writeFileSync(kept, JSON.stringify({ ...saved, fetched: 0 }));
    };
    const fill =
      "printf 'protocol=https\\nhost=github.com\\npath=org/test.git\\n\\n' | git credential fill | grep password";
    const tokens = async (script) => {
      age();
      return (await shell(script)).lines;
    };
    assert.deepEqual((await shell(`echo $GH_TOKEN; ${fill}`)).lines, [
      "first",
      "password=first",
    ]);
    assert.deepEqual(await tokens(fill), ["password=new-1"]);
    const claude = '. "$CLAUDE_ENV_FILE"; echo "$GH_TOKEN"';
    assert.deepEqual(await tokens(claude), ["new-2"]);
    const gh = spawnSync("gh", ["--version"]).status === 0;
    if (gh) assert.deepEqual(await tokens("gh auth token"), ["new-3"]);
    if (gh && windows) {
      const powershell = "powershell.exe -NoProfile -Command 'gh auth token'";
      assert.deepEqual(await tokens(powershell), ["new-4"]);
    }
    assert.ok(renewals.every((key) => key === "Bearer renew-key"));
    const timed = await shell(
      "(sleep 3; echo abandoned > ../given/leak) & wait",
      1,
    );
    assert.equal(timed.reply?.code, 124, JSON.stringify(timed));
    await delay(2500);
    assert.equal(existsSync(join(folder, "leak")), false);
    assert.equal((await run({ op: "close" })).reply?.code, 0);
    assert.equal(existsSync(folder), false);
    if (!windows) return;

    // When the connector ends abruptly, so does each detached program of its
    // jobs, and nothing else.
    const other = spawn("powershell.exe", [
      "-NoProfile",
      "-Command",
      "Start-Sleep 60",
    ]);
    t.after(() => other.kill());
    const later = await run({ ...open, key: "job-2" });
    assert.equal(later.reply?.code, 0, JSON.stringify(later));
    const where = (await run({ op: "give", key: "job-2", name: "a", text: "" }))
      .reply.out;
    const pid = join(where, "pid").replaceAll("\\", "/");
    const detached = `powershell.exe -NoProfile -Command '$PID | Set-Content -LiteralPath "${pid}"; Start-Sleep 60' </dev/null >/dev/null 2>&1 & disown; sleep 60`;
    run({ op: "shell", key: "job-2", script: detached, seconds: 60 }).catch(
      () => {},
    );
    while (!existsSync(pid) || !readFileSync(pid, "utf8").trim())
      await delay(100);
    const grandchild = Number(readFileSync(pid, "utf8"));
    assert.ok(alive(grandchild));
    execFileSync("taskkill", ["/F", "/PID", String(child.pid)]);
    await once(child, "exit");
    for (let i = 0; i < 50 && alive(grandchild); i++) await delay(100);
    assert.equal(alive(grandchild), false);
    assert.ok(alive(other.pid));
  },
);

/// Docker that runs Linux containers, or why there is none.
function linuxDocker() {
  const done = spawnSync("docker", ["info", "--format", "{{.OSType}}"], {
    encoding: "utf8",
  });
  if (done.status !== 0) return "Docker is not running";
  if (done.stdout.trim() !== "linux") return "Docker runs no Linux containers";
  if (!process.env.MERGEYARD_LINUX_PROGRAM)
    return "Set MERGEYARD_LINUX_PROGRAM to MergeYard for Linux";
}
const noDocker = linuxDocker();

test(
  "a computer runs a job in a container of its own",
  { skip: noDocker, timeout: 1200000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "MergeYard "));
    const repo = "org/test";
    const env = {
      ...process.env,
      MERGEYARD_WORK: join(dir, "work"),
      MERGEYARD_CONNECTION: join(dir, "connection.json"),
    };
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/computers/pair")
        return res.end(JSON.stringify({ token: "test-token" }));
      res.writeHead(404).end();
    });
    const peers = new WebSocketServer({ server, path: "/computers/link" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const connected = once(peers, "connection", {
      signal: AbortSignal.timeout(15000),
    });
    const address = `http://127.0.0.1:${server.address().port}`;
    const child = spawn(program, ["connect", address, "test-code", repo], {
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
      for (const socket of peers.clients) socket.terminate();
      peers.close();
      server.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    });
    const [link] = await connected;
    // Building the first image can take longer than the connector's silence
    // timeout. Send pings just as the real server does.
    const heartbeat = setInterval(() => link.ping(), 10000);
    link.once("close", () => clearInterval(heartbeat));
    let call = 0;
    const key = "box-1";
    const run = (op, seconds) =>
      new Promise((resolve, reject) => {
        const lines = [];
        const number = ++call;
        const timer = setTimeout(failedCall, seconds * 1000);
        function cleanup() {
          clearTimeout(timer);
          link.off("message", receive);
          link.off("close", failedCall);
        }
        function failedCall() {
          cleanup();
          reject(new Error(`No answer to ${op.op}: ${lines.slice(-5)}`));
        }
        function receive(data) {
          const { line, done, failed } = JSON.parse(data);
          if (line) return lines.push(line.text);
          cleanup();
          resolve({ lines, reply: done?.reply, reason: failed?.reason });
        }
        link.once("close", failedCall);
        link.on("message", receive);
        link.send(
          JSON.stringify({ start: { call: number, op: { key, ...op } } }),
        );
      });
    const choice = { way: "container", settings: {} };
    // The first job builds the image, which takes minutes.
    const opened = await run({ op: "open", repo, commit: "", choice }, 1100);
    assert.equal(opened.reply?.code, 0, JSON.stringify(opened));
    const inside = await run(
      {
        op: "shell",
        script: "uname -s; id -un; test ! -e /c && echo apart",
        seconds: 30,
      },
      60,
    );
    assert.equal(inside.reply?.code, 0, JSON.stringify(inside));
    assert.deepEqual(inside.lines, ["Linux", "mergeyard", "apart"]);
    assert.equal((await run({ op: "close" }, 120)).reply?.code, 0);
    // The container goes away in the background.
    const names = () =>
      execFileSync("docker", ["ps", "-a", "--format", "{{.Names}}"], {
        encoding: "utf8",
      });
    for (let i = 0; i < 100 && names().includes(key); i++) await delay(200);
    assert.doesNotMatch(names(), new RegExp(key));
  },
);
