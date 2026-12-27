// The real `mergeyard connect` with a server of this test. Each job gets its
// own folder, and what the work changed there comes back as one change.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";

const binary = join(
  process.env.CARGO_TARGET_DIR || "target",
  "debug",
  "mergeyard",
);
const dir = mkdtempSync(join(tmpdir(), "mergeyard-workspace-"));
const blob = (text) =>
  execFileSync("git", ["hash-object", "--stdin"], { input: text })
    .toString()
    .trim();
const b64 = (text) => Buffer.from(text).toString("base64");
const repos = ["org/files", "org/links", "org/endings", "org/jobs", "org/gone"];
let http, sockets, program, socket, env;

before(async () => {
  const home = join(dir, "home");
  mkdirSync(home);
  for (const repo of [...repos, "org/other"])
    execFileSync("git", [
      ...["config", "--file", join(home, ".gitconfig")],
      `url.${join(dir, repo)}.insteadOf`,
      `https://github.com/${repo}.git`,
    ]);
  http = createServer((_, res) => res.end('{"token":"fixture"}'));
  sockets = new WebSocketServer({ server: http, maxPayload: 1 << 28 });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const linked = once(sockets, "connection");
  const origin = "http://127.0.0.1:" + http.address().port;
  env = {
    HOME: home,
    SHELL: "/bin/sh",
    PATH: "/usr/bin:/bin",
    MERGEYARD_WORK: join(dir, "work"),
  };
  program = spawn(binary, ["connect", origin, "code", ...repos], {
    env,
    stdio: ["ignore", "ignore", "inherit"],
  });
  [socket] = await linked;
  socket.setMaxListeners(100);
});
after(async () => {
  const exit = once(program, "exit");
  program.kill();
  await exit;
  sockets.close();
  http.close();
  rmSync(dir, { recursive: true, force: true });
});

let calls = 0;
function run(op, fields, body) {
  const call = ++calls;
  return new Promise((resolve, reject) => {
    const lines = [];
    const listen = (data) => {
      const { line, done, failed } = JSON.parse(data);
      if (line?.call === call) lines.push(line.text);
      if (failed?.call === call) reject(new Error(failed.reason));
      if (done?.call === call) {
        socket.off("message", listen);
        resolve({ ...done.reply, lines });
      }
    };
    socket.on("message", listen);
    socket.send(
      JSON.stringify({ start: { call, op: { op, ...fields }, body: !!body } }),
    );
    if (body) socket.send(Buffer.from(body));
  });
}
function project(repo, files) {
  const root = join(dir, repo);
  const git = (...args) =>
    execFileSync("git", [
      ...["-C", root, "-c", "user.name=T", "-c", "user.email=t@t.invalid"],
      ...args,
    ])
      .toString()
      .trim();
  const save = (files) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    git("add", "-Af");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  mkdirSync(root, { recursive: true });
  git("init", "-qb", "main");
  const first = save(files);
  const open = async (edits = [], commit = first) => {
    const key = "job-" + ++calls;
    const opened = await run(
      "open",
      { key, repo, commit, test: "", collect: true },
      edits.length && JSON.stringify(edits),
    );
    return {
      key,
      opened,
      sh: async (script) => {
        const r = await run("shell", { key, script, seconds: 60 });
        assert.equal(r.code, 0, r.lines.join("\n") + r.out);
        return r.lines.join("\n");
      },
      collect: async () => {
        const r = await run("collect", { key });
        return r.code ? r : JSON.parse(r.out);
      },
      close: () => run("close", { key }),
    };
  };
  return { open, git, save, first };
}

test("workspace · collects added, changed, deleted, binary and executable files", async () => {
  const { open } = project("org/files", {
    "src/a.txt": "one\n",
    "old.txt": "gone\n",
    ".gitignore": "bin/\nkept.log\n",
    "kept.log": "tracked although ignored\n",
  });
  const job = await open();
  assert.equal(job.opened.code, 0, job.opened.out);
  assert.deepEqual(await job.collect(), []);
  await job.sh(`echo two >> src/a.txt; rm old.txt; mkdir -p bin new/deep
    echo built > bin/out; printf 'a\\0b' > new/deep/data.bin
    echo changed >> kept.log
    printf '#!/bin/sh\\n' > run.sh; chmod +x run.sh; touch .gitignore
    git -c user.name=A -c user.email=a@a.invalid commit -qam 'My own commit'
    git config core.fsmonitor 'touch ${dir}/never'; mkdir -p .git/info; echo '*' > .git/info/exclude`);
  const changes = await job.collect();
  assert.deepEqual(
    changes.map((c) => [c.path, c.mode, c.content]),
    [
      ["kept.log", "100644", b64("tracked although ignored\nchanged\n")],
      ["new/deep/data.bin", "100644", b64("a\0b")],
      ["old.txt", "000000", null],
      ["run.sh", "100755", b64("#!/bin/sh\n")],
      ["src/a.txt", "100644", b64("one\ntwo\n")],
    ],
  );
  assert(!existsSync(join(dir, "never")));
  assert.equal(changes[4].base, blob("one\n"));
  assert.equal(changes[4].before, b64("one\n"));
  // The next step starts from the same commit with these changes applied.
  const next = await open(changes);
  assert.equal(next.opened.code, 0, next.opened.out);
  assert.equal(
    await next.sh("cat src/a.txt; test -x run.sh; ls; git status --short"),
    "one\ntwo\nkept.log\nnew\nrun.sh\nsrc",
  );
  assert.deepEqual(await next.collect(), []);
  await next.sh("echo three >> src/a.txt");
  const [second] = await next.collect();
  assert.equal(second.base, blob("one\ntwo\n"));
});

test("workspace · rejects links, nested repositories and oversized changes", async () => {
  const { open } = project("org/links", { "src/a.txt": "one\n" });
  await Promise.all(
    [
      ["ln -s /etc/passwd link", /Symbolic links/],
      ["rm -r src; ln -s /etc src", /Symbolic links/],
      ["git init -q inner; echo x > inner/y", /Nested Git/],
      ["head -c 9000000 /dev/zero > big", /exceeds 8 MB/],
      ["for i in $(seq 101); do echo $i > f$i; done", /limit of 100/],
      ["mkfifo pipe", null],
    ].map(async ([command, reason]) => {
      const job = await open();
      await job.sh(command);
      const result = await job.collect();
      if (!reason) return assert.deepEqual(result, []);
      assert.equal(result.code, 3, command);
      assert.match(result.out, reason);
      assert(!result.out.includes("root:"));
    }),
  );
});

test("workspace · refuses stale and unsafe saved changes, keeps stored line endings", async () => {
  const { open } = project("org/endings", {
    ".gitattributes": "*.cs text eol=crlf\n",
    "a.cs": "one\r\ntwo\r\n",
  });
  const job = await open();
  await job.sh("printf 'three\\r\\n' >> a.cs");
  const [change] = await job.collect();
  assert.equal(change.base, blob("one\ntwo\n"));
  assert.equal(change.content, b64("one\ntwo\nthree\n"));
  assert.equal((await open([change])).opened.code, 0);
  for (const bad of [
    { ...change, base: blob("other") },
    { ...change, base: null },
    { ...change, path: "../a.cs", base: null },
    { ...change, path: ".git/hooks/x", base: null },
  ])
    assert.equal((await open([bad])).opened.code, 3);
  // Pending single replacements from earlier versions stay applicable.
  const source = execFileSync("shasum", ["-a", "256"], { input: "one\ntwo\n" })
    .toString()
    .split(" ")[0];
  const legacy = await open([
    { path: "a.cs", before: "one", after: "ONE", source },
  ]);
  assert.equal(legacy.opened.code, 0, legacy.opened.out);
  assert.equal(await legacy.sh("cat a.cs | tr -d '\\r'"), "ONE\ntwo");
});

test("workspace · parallel jobs share the download, not branches, stashes or files", async () => {
  const p = project("org/jobs", { "a.txt": "one\n" });
  p.git("checkout", "-qb", "feature");
  const second = p.save({ "a.txt": "feature\n" });
  // One job is on the pull request, the others start from the main branch.
  const jobs = await Promise.all([
    p.open(),
    p.open(),
    p.open([], second),
    p.open(),
  ]);
  for (const job of jobs) assert.equal(job.opened.code, 0, job.opened.out);
  const seen = await Promise.all(
    jobs.map((job, i) =>
      job.sh(`git checkout -qb same-name; echo ${i} >> a.txt
        git -c user.name=A -c user.email=a@a.invalid stash -q; sleep 1
        git stash list | wc -l | tr -d ' '; git stash pop -q; cat a.txt
        git log --oneline origin/feature | wc -l | tr -d ' '`),
    ),
  );
  assert.deepEqual(seen, [
    "1\none\n0\n2",
    "1\none\n1\n2",
    "1\nfeature\n2\n2",
    "1\none\n3\n2",
  ]);
  const changes = await Promise.all(jobs.map((job) => job.collect()));
  assert.deepEqual(
    changes.map(([c]) => c.content),
    ["one\n0\n", "one\n1\n", "feature\n2\n", "one\n3\n"].map(b64),
  );
  // Nobody pushes from a job, and nothing of it reaches the shared copy.
  assert.match(
    await jobs[0].sh("git push origin HEAD 2>&1 || true"),
    /mergeyard-delivers/,
  );
  await Promise.all(jobs.map((job) => job.close()));
  const cache = join(dir, "work/repos/org/jobs.git");
  const branches = execFileSync("git", [
    ...["--git-dir", cache, "branch", "--format=%(refname:short)"],
  ]);
  assert.equal(branches.toString().trim(), "feature\nmain");
  const later = await p.open();
  assert.equal(later.opened.code, 0, later.opened.out);
  assert.equal(
    await later.sh("cat a.txt; git stash list; git branch"),
    "one\n* (HEAD detached at " + p.first.slice(0, 7) + ")\n  main",
  );
});

test("workspace · says what to do without access, and for a commit that is gone", async () => {
  const p = project("org/gone", { "a.txt": "one\n" });
  const gone = await p.open([], "a".repeat(40));
  assert.equal(gone.opened.code, 3);
  assert.match(gone.opened.out, /no longer has commit a{40}/);
  rmSync(join(dir, "org/gone"), { recursive: true });
  // What is known already does not need GitHub.
  assert.equal((await p.open()).opened.code, 0);
  const lost = await p.open([], "b".repeat(40));
  assert.equal(lost.opened.code, 3);
  assert.match(
    lost.opened.out,
    /cannot read org\/gone\. .* run “gh auth login”/,
  );
  // The owner of the computer chose the projects.
  const { key } = lost;
  const open = {
    key,
    repo: "org/other",
    commit: p.first,
    test: "",
    collect: false,
  };
  await assert.rejects(run("open", open), /mergeyard allow org\/other/);
  execFileSync(binary, ["allow", "org/other"], { env });
  const retry = { ...open, key: "job-retry" };
  assert.match((await run("open", retry)).out, /cannot read org\/other/);
});
