import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

test("P19 — restart releases slots, quarantines interrupted Docker and failed stops", async (t) => {
  // Exercise the real engine and database. Only the packaged Lima binary is simulated.
  const root = await mkdtemp(join(tmpdir(), "my-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "Resources/lima/bin");
  await mkdir(bin, { recursive: true });
  await mkdir(join(root, "debug"));
  const previous = process.env.CARGO_TARGET_DIR;
  await copyFile(
    join(previous || "target", "debug/mergeyard"),
    join(root, "debug/mergeyard"),
  );
  await writeFile(
    join(bin, "limactl"),
    `#!/bin/sh
echo "$*" >>"$HOME/calls"
[ "$1" = stop ] && [ "$2" != offline ]
`,
    { mode: 0o700 },
  );
  let api;
  try {
    process.env.CARGO_TARGET_DIR = root;
    api = await server(t, { MERGEYARD_TEST_LIMA_HOME: join(root, "lima") });
  } finally {
    if (previous === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = previous;
  }
  const home = api.options.env.MERGEYARD_HOME;
  const sql = (query) =>
    execFileSync(
      "sqlite3",
      ["-cmd", ".timeout 3000", join(home, "mergeyard.db"), query],
      { encoding: "utf8" },
    ).trim();
  const names = ["normal", "privileged", "offline"];
  sql(
    "BEGIN;" +
      names
        .map(
          (vm, i) => `
    INSERT INTO projects(repo) VALUES('org/${vm}');
    INSERT INTO runners VALUES('org/${vm}','${vm}','Busy');
    INSERT INTO runs(id,repo,number,request,state) VALUES(${i + 1},'org/${vm}',1,'request-${i}','Preparing');
    INSERT INTO commands VALUES(${i + 1},0);
    INSERT INTO reservations VALUES(${i + 1},6144,3,${Number(i === 1)});
  `,
        )
        .join("") +
      `INSERT INTO docker_jobs VALUES(2);
       INSERT INTO runs(id,repo,number,request,state) VALUES(4,'org/privileged',0,'queued-setup','Queued');
       INSERT INTO commands VALUES(4,1); COMMIT;`,
  );
  api = await api.restart();
  for (
    let i = 0;
    i < 100 && sql("SELECT count(*) FROM reservations") !== "0";
    i++
  )
    await delay(50);
  assert.equal(sql("SELECT count(*) FROM reservations"), "0");
  assert.equal(sql("SELECT count(*) FROM runs WHERE state='Interrupted'"), "3");
  assert.deepEqual(
    sql("SELECT vm,state FROM runners ORDER BY vm").split("\n"),
    ["normal|Stopped", "offline|Failed", "privileged|Failed"],
  );
  assert.equal(sql("SELECT state FROM runs WHERE id=4"), "Blocked");
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const snap = await (
    await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
  ).json();
  assert.deepEqual(
    snap.problems
      .filter((p) => p.code === "runner-quarantine")
      .map((p) => p.repo)
      .sort(),
    ["org/offline", "org/privileged"],
  );
  const request = {
    repo: "org/privileged",
    key: crypto.randomUUID(),
    number: 0,
    setup: true,
    approve: true,
  };
  assert.equal(
    (await api.post("/api/v1/commands", request, cookie)).status,
    409,
  );
  assert.equal(
    (
      await api.post(
        "/api/v1/commands",
        { ...request, repo: "org/offline", rebuild: true },
        cookie,
      )
    ).status,
    409,
  );
  assert.equal(sql("SELECT count(*) FROM retired"), "0");
  assert.equal(
    (await api.post("/api/v1/commands", { ...request, rebuild: true }, cookie))
      .status,
    200,
  );
  assert.equal(sql("SELECT repo,vm FROM retired"), "org/privileged|privileged");
  assert.notEqual(
    sql("SELECT vm FROM runners WHERE repo='org/privileged'"),
    "privileged",
  );
  const calls = (await readFile(join(home, "calls"), "utf8"))
    .trim()
    .split("\n");
  assert.deepEqual(calls.slice(3, 5), ["stop offline", "stop privileged"]);
  assert.deepEqual(
    calls.slice(0, 3).sort(),
    names.map((vm) => "stop " + vm).sort(),
  );
});
