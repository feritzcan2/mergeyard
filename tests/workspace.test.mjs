import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../guest/workspace.py", import.meta.url).pathname;
// Everything except the system user runs exactly as in the guest.
const harness = `
import json, pathlib, runpy, sys
guest = runpy.run_path(sys.argv[1], run_name="guest")
job = pathlib.Path(sys.argv[3])
if sys.argv[2] == "open":
    guest["prepare"](job, guest["header"]())
else:
    guest["collect"](job)
`;
const blob = (text) =>
  execFileSync("git", ["hash-object", "--stdin"], { input: text })
    .toString()
    .trim();
const b64 = (text) => Buffer.from(text).toString("base64");

function setup(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-workspace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "repo-abc");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const archive = execFileSync("tar", ["-czf", "-", "-C", dir, "repo-abc"], {
    maxBuffer: 1 << 28,
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  let jobs = 0;
  const run = (args, input) =>
    spawnSync("python3", ["-I", "-c", harness, script, ...args], {
      input,
      maxBuffer: 1 << 28,
    });
  return (edits = []) => {
    const job = join(dir, "job" + ++jobs);
    const body = Buffer.from(JSON.stringify(edits));
    const opened = run(
      ["open", job],
      Buffer.concat([Buffer.from(body.length + "\n"), body, archive]),
    );
    return {
      opened,
      sh: (command) =>
        execFileSync("bash", ["-ec", command], { cwd: join(job, "source") }),
      collect: () => run(["collect", job]),
    };
  };
}

test("workspace · collects added, changed, deleted, binary and executable files", (t) => {
  const open = setup(t, {
    "src/a.txt": "one\n",
    "old.txt": "gone\n",
    ".gitignore": "bin/\nkept.log\n",
    "kept.log": "tracked although ignored\n",
  });
  const job = open();
  assert.equal(job.opened.status, 0, String(job.opened.stderr));
  assert.deepEqual(JSON.parse(job.collect().stdout), []);
  job.sh(`echo two >> src/a.txt; rm old.txt; mkdir -p bin new/deep
    echo built > bin/out; printf 'a\\0b' > new/deep/data.bin
    echo changed >> kept.log
    printf '#!/bin/sh\\n' > run.sh; chmod +x run.sh; touch .gitignore
    git init -q; git config core.fsmonitor 'touch /tmp/never'; echo '*' > .git/info/exclude`);
  const result = job.collect();
  assert.equal(result.status, 0, String(result.stderr) + result.stdout);
  const changes = JSON.parse(result.stdout);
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
  assert.equal(changes[4].base, blob("one\n"));
  assert.equal(changes[4].before, b64("one\n"));
  // The next step starts from the same commit with these changes applied.
  const next = open(changes);
  assert.equal(next.opened.status, 0, String(next.opened.stdout));
  assert.equal(
    String(next.sh("cat src/a.txt; test -x run.sh; ls")),
    "one\ntwo\nkept.log\nnew\nrun.sh\nsrc\n",
  );
  assert.deepEqual(JSON.parse(next.collect().stdout), []);
  next.sh("echo three >> src/a.txt");
  const [second] = JSON.parse(next.collect().stdout);
  assert.equal(second.base, blob("one\ntwo\n"));
});

test("workspace · rejects links, nested repositories and oversized changes", (t) => {
  const open = setup(t, { "src/a.txt": "one\n" });
  for (const [command, reason] of [
    ["ln -s /etc/passwd link", /Symbolic links/],
    ["rm -r src; ln -s /etc src", /Symbolic links/],
    ["git init -q inner; echo x > inner/y", /Nested Git/],
    ["head -c 9000000 /dev/zero > big", /exceeds 8 MB/],
    ["for i in $(seq 101); do echo $i > f$i; done", /limit of 100/],
    ["mkfifo pipe; git init -q", null],
  ]) {
    const job = open();
    job.sh(command);
    const result = job.collect();
    if (reason) {
      assert.equal(result.status, 3, command + String(result.stderr));
      assert.match(String(result.stdout), reason);
      assert(!String(result.stdout).includes("root:"));
    } else assert.deepEqual(JSON.parse(result.stdout), []);
  }
});

test("workspace · refuses stale and unsafe saved changes, keeps stored line endings", (t) => {
  const open = setup(t, {
    ".gitattributes": "*.cs text eol=crlf\n",
    "a.cs": "one\r\ntwo\r\n",
  });
  const job = open();
  job.sh("printf 'three\\r\\n' >> a.cs");
  const [change] = JSON.parse(job.collect().stdout);
  assert.equal(change.base, blob("one\ntwo\n"));
  assert.equal(change.content, b64("one\ntwo\nthree\n"));
  assert.equal(open([change]).opened.status, 0);
  for (const bad of [
    { ...change, base: blob("other") },
    { ...change, base: null },
    { ...change, path: "../a.cs", base: null },
    { ...change, path: ".git/hooks/x", base: null },
  ])
    assert.equal(open([bad]).opened.status, 3);
  // Pending single replacements from earlier versions stay applicable.
  const source = execFileSync("shasum", ["-a", "256"], { input: "one\ntwo\n" })
    .toString()
    .split(" ")[0];
  const legacy = open([{ path: "a.cs", before: "one", after: "ONE", source }]);
  assert.equal(legacy.opened.status, 0, String(legacy.opened.stdout));
  assert.equal(String(legacy.sh("cat a.cs")), "ONE\r\ntwo\r\n");
});
