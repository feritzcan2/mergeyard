// Run the real connector against a local peer, without a GitHub account or model.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
    const server = createServer((req, res) => {
      if (req.url !== "/computers/pair") return res.writeHead(404).end();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ token: "test-token" }));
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
    if (windows) {
      assert.match(
        (await run({ ...open, choice: { way: "container" } })).reason,
        /cannot run container/,
      );
    }
    const opened = await run(open);
    assert.equal(opened.reply?.code, 0, JSON.stringify(opened));
    const given = await run({ op: "give", name: "file.txt", text: "outside" });
    const folder = given.reply.out;
    assert.equal(readFileSync(join(folder, "file.txt"), "utf8"), "outside");
    const shell = (script, seconds = 10) =>
      run({ op: "shell", script, seconds });
    const read = await shell("cat example.txt; git rev-parse HEAD; exit 10");
    assert.equal(read.reply?.code, 10, JSON.stringify(read));
    assert.deepEqual(read.lines, ["expected", commit]);
    const timed = await shell(
      "(sleep 3; echo abandoned > ../given/leak) & wait",
      1,
    );
    assert.equal(timed.reply?.code, 124, JSON.stringify(timed));
    await delay(2500);
    assert.equal(existsSync(join(folder, "leak")), false);
    assert.equal((await run({ op: "close" })).reply?.code, 0);
    assert.equal(existsSync(folder), false);
  },
);
