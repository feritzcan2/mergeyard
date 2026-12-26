import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const binary = process.argv[2];
assert(binary, "Pass the path to the reference server");
test(
  "P08 — read-only identity cannot query server connections, admin sees fake account",
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mergeyard-ref-"));
    await mkdir(join(dir, "bin"));
    const fake = `#!/bin/sh
case "$1" in
--version) echo 'gh version 2.0.0' ;;
auth) echo 'Logged in to github.com account fixture-user' >&2 ;;
api) echo fixture-user ;;
*) exit 1 ;;
esac
`;
    await writeFile(join(dir, "bin/gh"), fake, { mode: 0o700 });
    const env = {
      PATH: dir + "/bin:/usr/bin:/bin",
      HOME: dir,
      TMPDIR: dir,
      TERMLOOP_TEAMS_STATE_DIR: dir + "/state",
      TERMLOOP_TEAMS_RUNTIME_DIR: dir + "/runtime",
    };
    const child = spawn(resolve(binary), [], {
      env,
      cwd: dir,
      stdio: ["ignore", "ignore", "inherit"],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await rm(dir, { recursive: true });
    });
    let record;
    for (let n = 0; n < 150 && !record; n++) {
      await delay(80);
      if (child.exitCode !== null)
        throw Error("reference exited " + child.exitCode);
      try {
        record = JSON.parse(
          await readFile(dir + "/runtime/runtime.json", "utf8"),
        );
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    assert.equal(record?.pid, child.pid);
    async function query(
      token,
      method = "integration.statusList",
      params = { refresh: true },
    ) {
      const ws = new WebSocket(record.controlUrl);
      try {
        await once(ws, "open");
        const reply = once(ws, "message");
        ws.send(
          JSON.stringify({
            id: "ref",
            protocolVersion: record.protocolVersion,
            token,
            method,
            params,
          }),
        );
        return JSON.parse((await reply)[0].data);
      } finally {
        ws.close();
      }
    }
    assert.equal(
      (await query(record.readOnlyToken, "system.version", {})).ok,
      true,
    );
    assert.equal((await query("x".repeat(48))).error?.code, "unauthenticated");
    const denied = await query(record.readOnlyToken);
    assert.equal(denied.error?.code, "capabilityDenied");
    const admin = await query(record.token);
    const github = admin.result?.integrations.find(
      (i) => i.provider === "github",
    );
    assert.equal(github?.state, "connected");
    assert.equal(github.account, "fixture-user");
    if (process.argv[3]) {
      const project = join(dir, "offline-source");
      await mkdir(project);
      const made = await query(record.token, "project.create", {
        name: "Migration fixture",
        folderPath: project,
      });
      assert.equal(made.ok, true, made.error?.code);
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
      const offline = join(dir, "offline");
      await mkdir(offline);
      await cp(join(dir, "state"), join(offline, "state"), { recursive: true });
      const inspect = () =>
        JSON.parse(
          execFileSync(resolve(process.argv[3]), ["inspect-v68", offline], {
            env: { HOME: dir },
            encoding: "utf8",
          }),
        );
      const first = inspect();
      assert.equal(first.schema, 68);
      assert.equal(first.counts.projects, 1);
      assert.deepEqual(inspect(), first);
    }
  },
);
