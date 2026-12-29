// A connected computer gets the code of a repository on any Git server.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { privateGit } from "./git-fixture.mjs";

const program = resolve(
  process.env.CARGO_TARGET_DIR ?? "target",
  "debug/mergeyard",
);
const SECRET = "pa:ss wörd-1";

async function start(t, options = []) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-address-"));
  const env = {
    ...process.env,
    HOME: dir,
    GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    MERGEYARD_WORK: join(dir, "work"),
    MERGEYARD_CONNECTION: join(dir, "connection.json"),
  };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "");
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("config", "--global", "user.email", "ana@example.org");
  git("config", "--global", "user.name", "Ana");
  const work = join(dir, "projects", "app");
  mkdirSync(work, { recursive: true });
  git("init", "-q", "-b", "main", work);
  writeFileSync(join(work, "example.txt"), "expected\n");
  git("-C", work, "add", ".");
  git("-C", work, "commit", "-qm", "first");
  const commit = git("-C", work, "rev-parse", "HEAD");
  const bare = join(dir, "remote.git");
  git("clone", "-q", "--bare", work, bare);

  // Like a private server: nothing without the right name and password.
  const asked = [];
  const remote = privateGit(bare, "/group/sub/app.git", `ana:${SECRET}`, asked);
  const server = createServer((req, res) => {
    if (req.url === "/computers/pair")
      return res.end(JSON.stringify({ token: "test-token" }));
    if (!remote(req, res)) res.writeHead(404).end();
  });
  const peers = new WebSocketServer({ server, path: "/computers/link" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  // Only a test may use an address without encryption.
  env.MERGEYARD_FIXTURE_URL = base;
  const url = `${base}/group/sub/app.git`;
  git("-C", work, "remote", "add", "origin", url);
  const connected = once(peers, "connection", {
    signal: AbortSignal.timeout(15000),
  });
  const child = spawn(
    program,
    ["connect", ...options, base, "test-code", url],
    {
      env,
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  t.after(async () => {
    if (child.exitCode === null) {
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
  let call = 0;
  const run = (op) =>
    new Promise((resolve, reject) => {
      const lines = [];
      const number = ++call;
      const timer = setTimeout(
        () => reject(new Error(`No answer to ${op.op}`)),
        20000,
      );
      const receive = (data) => {
        const { line, done, failed } = JSON.parse(data);
        if ((line ?? done ?? failed).call !== number) return;
        if (line) return lines.push(line.text);
        clearTimeout(timer);
        link.off("message", receive);
        resolve({ lines, reply: done?.reply, reason: failed?.reason });
      };
      link.on("message", receive);
      link.send(JSON.stringify({ start: { call: number, op } }));
    });
  const login = { username: "ana", secret: SECRET };
  const open = { op: "open", repo: "git-1", commit, branch: "main" };
  const shell = (key, script) => run({ op: "shell", key, script, seconds: 15 });
  return {
    dir,
    env,
    git,
    work,
    bare,
    url,
    base,
    commit,
    asked,
    run,
    login,
    open,
    shell,
  };
}

test(
  "a private repository opens with its own sign-in",
  { timeout: 60000 },
  async (t) => {
    const s = await start(t);
    const source = { url: s.url, login: s.login };
    const refs = await s.run({ op: "refs", source });
    assert.deepEqual(refs.reply?.refs, {
      default: "main",
      branches: { main: s.commit },
    });

    // Without lending it, the sign-in is gone before anything of the job runs.
    const opened = await s.run({ ...s.open, key: "one", source });
    assert.equal(opened.reply?.code, 0, JSON.stringify(opened));
    const jobs = join(s.dir, "work", "work");
    const [owner] = readdirSync(jobs);
    const job = join(jobs, owner, "one");
    assert.equal(
      readFileSync(join(job, "source/example.txt"), "utf8"),
      "expected\n",
    );
    assert.equal(existsSync(join(job, "login")), false);
    const push =
      "git remote get-url origin; echo more > more.txt; git add .; git commit -qm more; git push -q origin HEAD:refs/heads/result";
    const refused = await s.shell("one", push);
    assert.notEqual(refused.reply?.code, 0);
    assert.equal(refused.lines[0], s.url);

    const lent = { ...source, lend: true };
    assert.equal(
      (await s.run({ ...s.open, key: "two", source: lent })).reply?.code,
      0,
    );
    const pushed = await s.shell("two", push);
    assert.equal(pushed.reply?.code, 0, JSON.stringify(pushed));
    assert.equal(s.git("-C", s.bare, "show", "result:more.txt"), "more");
    // Another repository of the same server never gets it, not even one below.
    const fill = (url) =>
      s.shell("two", `printf 'url=${url}\\n\\n' | git credential fill`);
    for (const path of ["other.git", "sub/app.git/more.git", "sub/app/more"]) {
      const other = await fill(`${s.base}/group/${path}`);
      assert.notEqual(other.reply?.code, 0, path);
      assert.doesNotMatch(other.lines.join("\n"), /wörd/);
    }
    for (const url of [s.url, s.url + "/info/lfs"])
      assert.equal((await fill(url)).reply?.code, 0, url);
    assert.equal((await s.run({ op: "close", key: "two" })).reply?.code, 0);
    assert.equal(existsSync(join(jobs, owner, "two")), false);
  },
);

test(
  "the computer's own sign-in is used, but not in place of a wrong one",
  { timeout: 60000 },
  async (t) => {
    const s = await start(t);
    const none = await s.run({ op: "refs", source: { url: s.url } });
    assert.equal(none.reply?.code, 3);
    assert.match(none.reply.out, /Sign in to it once with Git/);
    const store = join(s.dir, "credentials");
    writeFileSync(
      store,
      `${s.base.replace("//", `//ana:${encodeURIComponent(SECRET)}@`)}\n`,
    );
    // The empty one keeps the keychain of a Mac out of it.
    for (const helper of ["", `store --file=${store}`])
      s.git("config", "--global", "--add", "credential.helper", helper);
    const source = { url: s.url };
    assert.equal(
      (await s.run({ op: "refs", source })).reply?.refs?.default,
      "main",
    );
    assert.equal(
      (await s.run({ ...s.open, key: "one", source })).reply?.code,
      0,
    );
    const pushed = await s.shell(
      "one",
      "git push -q origin HEAD:refs/heads/own",
    );
    assert.equal(pushed.reply?.code, 0, JSON.stringify(pushed));

    s.asked.length = 0;
    const wrong = {
      url: s.url,
      login: { username: "ana", secret: "wrong-one" },
    };
    // Also where the code is still there from before.
    for (const [repo, key] of [
      ["git-2", "two"],
      ["git-1", "three"],
    ]) {
      const failed = await s.run({ ...s.open, repo, key, source: wrong });
      assert.equal(failed.reply?.code, 3, repo);
      assert.doesNotMatch(failed.reply.out, /wrong-one/);
    }
    assert.ok(!s.asked.includes(`ana:${SECRET}`));
  },
);

test(
  "only an allowed address opens, and a folder says where it comes from",
  { timeout: 60000 },
  async (t) => {
    const closed = await start(t);
    assert.match(
      (await closed.run({ op: "folder", path: closed.dir })).reason,
      /does not show its folders/,
    );
    const s = await start(t, ["--show-folders"]);
    const url = `${s.base}/group/other.git`;
    for (const op of [
      { op: "refs", source: { url } },
      { ...s.open, key: "one", source: { url } },
    ])
      assert.match((await s.run(op)).reason, /did not allow/);
    const inside = { url: s.url.replace("//", "//a:b@") };
    assert.match(
      (await s.run({ op: "refs", source: inside })).reason,
      /did not allow/,
    );

    const list = await s.run({ op: "folder", path: join(s.dir, "projects") });
    assert.deepEqual(list.reply?.folder?.folders, [
      { name: "app", path: s.work, git: true },
    ]);
    const app = async () =>
      (await s.run({ op: "folder", path: s.work })).reply?.folder;
    assert.equal((await app()).url, s.url);
    assert.equal((await app()).problem, undefined);
    s.git("-C", s.work, "remote", "set-url", "origin", inside.url);
    const hidden = await app();
    assert.equal(hidden.url, s.url);
    assert.match(hidden.problem, /password in it/);
    s.git("-C", s.work, "remote", "remove", "origin");
    assert.match((await app()).problem, /no address/);
  },
);
