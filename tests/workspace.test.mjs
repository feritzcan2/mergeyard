// The real `mergeyard connect` with a server of this test. Each job gets its
// own copy of the code.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const repos = ["org/jobs", "org/gone", "org/moves"];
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
  // Git has another default on some systems.
  execFileSync("git", [
    ...["config", "--file", join(home, ".gitconfig")],
    ...["init.defaultBranch", "main"],
  ]);
  // Git with the answer of a test about the default branch.
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "bin/git"),
    `#!/bin/sh
case " $* " in *" ls-remote "*) [ ! -f "${dir}/answer" ] || exec sh "${dir}/answer" ;; esac
exec /usr/bin/git "$@"
`,
    { mode: 0o755 },
  );
  http = createServer((_, res) => res.end('{"token":"fixture"}'));
  sockets = new WebSocketServer({ server: http, maxPayload: 1 << 28 });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const linked = once(sockets, "connection");
  const origin = "http://127.0.0.1:" + http.address().port;
  env = {
    HOME: home,
    SHELL: "/bin/sh",
    PATH: join(dir, "bin") + ":/usr/bin:/bin",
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
function run(op, fields) {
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
    socket.send(JSON.stringify({ start: { call, op: { op, ...fields } } }));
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
  const open = async (commit = first, branch) => {
    const key = "job-" + ++calls;
    const opened = await run("open", {
      ...{ key, repo, commit, branch },
      test: "",
    });
    return {
      key,
      opened,
      sh: async (script) => {
        const r = await run("shell", { key, script, seconds: 60 });
        assert.equal(r.code, 0, r.lines.join("\n") + r.out);
        return r.lines.join("\n");
      },
      close: () => run("close", { key }),
    };
  };
  return { open, git, save, first };
}

test("workspace · parallel jobs share the download, not branches, stashes or files", async () => {
  const p = project("org/jobs", { "a.txt": "one\n" });
  p.git("checkout", "-qb", "feature");
  const second = p.save({ "a.txt": "feature\n" });
  // The default branch of the repository is still the main one.
  p.git("checkout", "-q", "main");
  // One job is on the pull request, the others start from the main branch.
  const jobs = await Promise.all([
    p.open(),
    p.open(),
    p.open(second),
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
  // Nothing of a job reaches the shared copy.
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

test("workspace · a job is on its branch, at its own commit", async () => {
  const p = project("org/moves", { "a.txt": "one\n" });
  p.git("checkout", "-qb", "feature");
  const pinned = p.save({ "a.txt": "two\n" });
  const newer = p.save({ "a.txt": "three\n" });
  p.git("checkout", "-q", "main");
  const look = async () => {
    const job = await p.open(pinned, "feature");
    assert.equal(job.opened.code, 0, job.opened.out);
    return job.sh(`git branch --show-current; git rev-parse HEAD origin/feature
      echo $(git for-each-ref --format="%(refname:short)" refs/heads)`);
  };
  const known = `feature\n${pinned}\n${newer}\nfeature main`;
  assert.equal(await look(), known);
  // GitHub names a branch that was not there yet, or gives no answer.
  for (const answer of [
    'printf "ref: refs/heads/trunk\\tHEAD\\n"',
    'printf "ref: refs/heads/feature\\tHEAD\\n"; exit 128',
  ]) {
    writeFileSync(join(dir, "answer"), answer);
    assert.equal(await look(), known, answer);
  }
  rmSync(join(dir, "answer"));
});

test("workspace · says what to do without access, and for a commit that is gone", async () => {
  const p = project("org/gone", { "a.txt": "one\n" });
  const gone = await p.open("a".repeat(40));
  assert.equal(gone.opened.code, 3);
  assert.match(gone.opened.out, /no longer has commit a{40}/);
  rmSync(join(dir, "org/gone"), { recursive: true });
  // What is known already does not need GitHub.
  assert.equal((await p.open()).opened.code, 0);
  const lost = await p.open("b".repeat(40));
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
  };
  await assert.rejects(run("open", open), /mergeyard allow org\/other/);
  execFileSync(binary, ["allow", "org/other"], { env });
  const retry = { ...open, key: "job-retry" };
  assert.match((await run("open", retry)).out, /cannot read org\/other/);
});
