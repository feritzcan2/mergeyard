// P13. Build two distinct *debug* Mac packages and point MERGEYARD_OLD_APP
// and MERGEYARD_NEXT_APP at them. Neither source bundle is modified.
import assert from "node:assert/strict";
import { guests, requireIdleHost } from "./mac-guests.mjs";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const vmTest = process.env.MERGEYARD_TEST_VMS === "1";
const output = (command, ...args) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
async function until(label, inspect, limit = 200) {
  for (let i = 0; i < limit; i++) {
    const v = await inspect();
    if (v) return v;
    await delay(100);
  }
  assert.fail("Timed out waiting for " + label);
}
async function control(home) {
  const socket = createConnection(join(home, "control.sock"));
  socket.setTimeout(3000, () => socket.destroy());
  let line = "";
  for await (const chunk of socket) line += chunk;
  const [origin, code, build] = line.trim().split(" ");
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(/^[a-f0-9]{32}$/.test(code));
  assert.match(build, /^[a-zA-Z0-9.-]+$/);
  return { origin, code, build };
}
test(
  "P13 · a signed Mac bundle can be replaced during work without starting a second engine or losing the result",
  { timeout: vmTest ? 50 * 60 * 1000 : 140000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const bundles = ["MERGEYARD_OLD_APP", "MERGEYARD_NEXT_APP"].map((name) => {
      assert.ok(process.env[name], "Set " + name + " to a debug MergeYard.app");
      return resolve(process.env[name]);
    });
    assert.notEqual(bundles[0], bundles[1]);
    for (const path of bundles) {
      output("/usr/bin/codesign", "--verify", "--deep", "--strict", path);
      const binary = await readFile(
        join(path, "Contents/MacOS/mergeyard-engine"),
      );
      assert.ok(
        binary.includes("MERGEYARD_FIXTURE_URL"),
        "Requires a debug fixture build",
      );
    }
    if (vmTest) requireIdleHost();
    const home = await mkdtemp("/private/tmp/my-");
    const data = join(home, "Library/Application Support/MergeYard");
    const database = join(data, "mergeyard.db");
    const app = join(home, "MergeYard.app");
    const machines = vmTest ? guests(home, data, app) : null;
    const downloads = [];
    const archive = vmTest
      ? execFileSync("/usr/bin/tar", ["-czf", "-", "guest/test.sh"])
      : null;
    await mkdir(join(home, "tmp"), { mode: 0o700 });
    let release,
      calls = 0,
      writes = 0,
      win,
      engine;
    const hold = new Promise((r) => (release = r));
    const fixture = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/messages") {
        calls++;
        for await (const _ of req) {
          /* Consume the local fixture request. */
        }
        await hold;
        return res.end(
          JSON.stringify({
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Completed during Mac update." }],
          }),
        );
      }
      if (req.method !== "GET") writes++;
      if (archive && req.url.includes("tarball")) {
        downloads.push(req.url.split("/")[3]);
        return res.end(archive);
      }
      const project = req.url.match(
        /^\/repos\/(example\/(?:east|west))\//,
      )?.[1];
      if (project)
        return res.end(
          JSON.stringify({
            title: "Isolated command trial",
            state: "open",
            draft: false,
            head: { sha: "a".repeat(40), repo: { full_name: project } },
            base: { sha: "b".repeat(40) },
          }),
        );
      res.end(
        JSON.stringify(
          req.url.includes("/files")
            ? [{ filename: "src/example.ts", patch: "+1" }]
            : {
                title: "Local upgrade probe",
                head: { sha: "abc" },
                base: { sha: "def" },
                changed_files: 1,
              },
        ),
      );
    });
    const sql = (q, file = database) => {
      try {
        return execFileSync(
          "/usr/bin/sqlite3",
          ["-readonly", "-cmd", ".timeout 2000", file, q],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ).trim();
      } catch (e) {
        throw new Error(
          "Cannot read the isolated test database. " + String(e.stderr),
        );
      }
    };
    // Current shells rotate the token for a known device. Earlier builds
    // inserted a device on every open. Observe successful pairing in either.
    const sessions = (file = database) =>
      sql(
        "SELECT hex(digest) FROM devices WHERE role='admin' AND pending=0 AND revoked IS NULL ORDER BY device",
        file,
      );
    function owned(pid) {
      if (!pid) return false;
      try {
        const command = output(
          "/bin/ps",
          "-ww",
          "-o",
          "command=",
          "-p",
          String(pid),
        );
        return (
          command.startsWith(data + "/runtime/") &&
          command.endsWith("/MacOS/mergeyard-engine serve")
        );
      } catch {
        return false;
      }
    }
    const close = async () => {
      if (!win || win.exitCode !== null || win.signalCode !== null) return;
      const finished = once(win, "exit", {
        signal: AbortSignal.timeout(10000),
      });
      win.kill();
      await finished;
    };
    const stopEngine = async () => {
      if (!owned(engine)) return;
      process.kill(engine, "SIGCONT");
      process.kill(engine, "SIGTERM");
      await until("isolated engine exit", () => !owned(engine));
    };
    t.after(async () => {
      release();
      // One failure must not skip the remaining cleanup. Keep the directory
      // unless every owner has been confirmed stopped.
      const failures = [];
      for (const stop of [close, stopEngine, () => machines?.cleanup()]) {
        try {
          await stop();
        } catch (error) {
          failures.push(error);
        }
      }
      fixture.closeAllConnections();
      fixture.close();
      if (failures.length)
        throw new AggregateError(
          failures,
          "Inspect isolated test directory " + home,
        );
      await rm(home, { recursive: true });
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      CFFIXED_USER_HOME: home,
      TMPDIR: join(home, "tmp"),
      MERGEYARD_HOME: data,
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + fixture.address().port,
      MERGEYARD_MODEL: "test",
      MERGEYARD_ANTHROPIC_KEY: "local-fixture",
      MERGEYARD_GITHUB_TOKEN: "local-fixture",
    };
    const open = async (first, original = database) => {
      const before = first ? "" : sessions(original);
      win = spawn(join(app, "Contents/MacOS/MergeYard"), [], {
        cwd: home,
        env,
        stdio: "ignore",
      });
      if (!owned(engine)) {
        engine = await until("own engine process", () => {
          try {
            const pid = Number(
              output(
                "/usr/bin/pgrep",
                "-P",
                String(win.pid),
                "-x",
                "mergeyard-engine",
              ),
            );
            if (owned(pid)) return pid;
          } catch {}
        });
      }
      await until("automatic WebKit pairing", () => {
        assert.ok(owned(engine), "Local engine lost");
        assert.equal(win.exitCode, null, "Mac shell exited");
        try {
          const current = sessions();
          return current.length > 0 && current !== before;
        } catch {
          return false;
        }
      });
      return control(data);
    };
    output("/usr/bin/ditto", bundles[0], app);
    const first = await open(true);
    const { origin } = first;
    const post = (path, body, cookie = "") =>
      fetch(origin + "/api/v1/" + path, {
        method: "POST",
        headers: { origin, "content-type": "application/json", cookie },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
    const login = await post("pair", { code: first.code });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const queue = await machines?.start(
      (path, body) => post(path, body, cookie),
      async () => {
        const res = await fetch(origin + "/api/v1/snapshot", {
          headers: { cookie },
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(res.status, 200);
        return res.json();
      },
    );
    const trial = {
      repo: "example/upgrade",
      number: 3,
      key: "local-upgrade-test",
    };
    const run = await post("trials", trial, cookie);
    assert.equal(run.status, 200);
    const { id } = await run.json();
    await until("held model request", () => calls === 1);
    const old = engine;
    assert.ok(owned(old));
    if (!vmTest) process.kill(old, "SIGSTOP");
    try {
      await close();
      await rename(app, join(home, "prior.app"));
      output("/usr/bin/ditto", bundles[1], app);
      output("/usr/bin/codesign", "--verify", "--deep", "--strict", app);
      assert.ok(owned(old), "Replacing the package killed the running engine");
    } finally {
      if (!vmTest && owned(old)) process.kill(old, "SIGCONT");
    }
    const upgraded = await open(false);
    assert.equal(upgraded.build, first.build);
    assert.equal(upgraded.origin, origin);
    assert.equal(engine, old);
    await queue?.during();
    assert.equal(calls, 1);
    assert.equal((await post("drain", {}, cookie)).status, 204);
    assert.equal(
      (await post("trials", { ...trial, key: "another-upgrade-test" }, cookie))
        .status,
      503,
    );
    assert.equal((await post("step-trials", {}, cookie)).status, 503);
    assert.equal((await fetch(origin + "/health")).status, 200);
    assert.ok(owned(old));
    release();
    await until("old engine draining", () => !owned(old), vmTest ? 1500 : 200);
    // Verify the drained result through the product's offline backup path.
    // The Mac system sqlite3 CLI cannot always open a WAL in read-only mode
    // with no process holding the shared-memory file.
    const backup = join(home, "after-drain.db");
    const updated = join(app, "Contents/MacOS/mergeyard-engine");
    execFileSync(updated, ["diagnose"], { env, cwd: home });
    execFileSync(updated, ["backup", backup], { env, cwd: home });
    assert.equal(
      sql("SELECT state||'|'||result FROM runs WHERE id=" + id, backup),
      "Done|Completed during Mac update.",
    );
    await close();
    queue?.drained(sql, backup);
    const after = await open(false, backup);
    assert.notEqual(after.build, first.build);
    assert.notEqual(engine, old);
    assert.equal(after.origin, origin);
    const snapshot = await fetch(origin + "/api/v1/snapshot", {
      headers: { cookie },
    });
    assert.equal(snapshot.status, 200);
    const state = await snapshot.json();
    assert.equal(state.runs.length, vmTest ? 7 : 1);
    const saved = state.runs.find((r) => r.id === id);
    assert.equal(saved.state, "Done");
    assert.equal(saved.result, "Completed during Mac update.");
    await queue?.finish();
    assert.deepEqual(downloads, vmTest ? ["east", "east", "west", "east"] : []);
    assert.equal(calls, 1);
    assert.equal(writes, 0);
    assert.equal((await post("drain", {}, cookie)).status, 204);
    await until("new engine draining", () => !owned(engine));
    await close();
    t.diagnostic(
      "Observed distinct runtime builds " +
        first.build +
        " and " +
        after.build +
        ". One completed model trial, one provider request, no writes." +
        (vmTest ? " Two VM setups and four command trials completed." : ""),
    );
  },
);
