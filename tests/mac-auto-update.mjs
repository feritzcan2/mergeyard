// Real DMGs and native windows, with no access to the installed app or its data.
// Set MERGEYARD_OLD_APP and MERGEYARD_NEXT_APP to two debug bundles built from
// this checkout, with distinct timestamped MERGEYARD_BUILD values.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, openSync, closeSync, existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { computer } from "./computer-fixture.mjs";

const root = resolve(process.env.MERGEYARD_TEST_DIR || "/tmp/my-tests");
const output = (command, ...args) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const until = async (label, check, milliseconds = 60000) => {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  assert.fail("Timed out waiting for " + label);
};
const build = (app) =>
  output(
    "/usr/bin/plutil",
    "-extract",
    "MergeYardBuild",
    "raw",
    "-o",
    "-",
    join(app, "Contents/Info.plist"),
  );
async function control(data) {
  const socket = createConnection(join(data, "control.sock"));
  socket.setTimeout(1000, () => socket.destroy());
  let line = "";
  for await (const chunk of socket) line += chunk;
  const [origin, code, version] = line.split(" ");
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  return { origin, code, build: version };
}
function processes(data) {
  return output("/bin/ps", "-axo", "pid=,command=")
    .split("\n")
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+) (.+)$/);
      return match && match[2].startsWith(data + "/runtime/")
        ? [{ pid: Number(match[1]), command: match[2] }]
        : [];
    });
}

test(
  "Mac automatic updates and recovery with real disk images",
  { timeout: 600000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const old = resolve(process.env.MERGEYARD_OLD_APP || "missing-old");
    const next = resolve(process.env.MERGEYARD_NEXT_APP || "missing-next");
    const firstBuild = build(old),
      nextBuild = build(next);
    assert.notEqual(firstBuild, nextBuild);
    for (const app of [old, next]) {
      output("/usr/bin/codesign", "--verify", "--deep", "--strict", app);
      assert.ok(
        (await readFile(join(app, "Contents/MacOS/mergeyard-engine"))).includes(
          "MERGEYARD_TEST_UPDATE",
        ),
      );
    }
    await mkdir(root, { recursive: true });
    const images = await mkdtemp(join(root, "i-"));
    t.after(() => rm(images, { recursive: true, force: true }));
    const image = join(images, "MergeYard.dmg");
    const source = join(images, "image");
    await mkdir(source);
    output("/usr/bin/ditto", next, join(source, "MergeYard.app"));
    output(
      "/usr/bin/hdiutil",
      "create",
      "-quiet",
      "-format",
      "UDZO",
      "-volname",
      "MergeYard",
      "-srcfolder",
      source,
      image,
    );
    const digest = createHash("sha256")
      .update(await readFile(image))
      .digest("hex");

    for (const scenario of [
      "open",
      "closed",
      "crash",
      "hang",
      "keeper",
      "digest",
      "missing",
      "readonly",
      "adopt",
      "conflict",
      "registration",
    ]) {
      if (
        process.env.MERGEYARD_TEST_SCENARIO &&
        process.env.MERGEYARD_TEST_SCENARIO !== scenario
      )
        continue;
      let succeeded = false;
      await t.test(scenario, { timeout: 120000 }, async (t) => {
        // Short MERGEYARD_HOME keeps the Unix socket below sockaddr_un's limit.
        const home = await mkdtemp(join(root, "h-"));
        const data = join(home, "d"),
          apps = join(home, "apps"),
          app = join(apps, "MergeYard.app");
        await mkdir(data, { mode: 0o700 });
        await mkdir(apps);
        await mkdir(join(home, "tmp"));
        output("/usr/bin/ditto", old, app);
        if (scenario === "registration") {
          // A directory cannot be replaced by the registration record.
          await mkdir(join(data, "update/desktop"), { recursive: true });
        }
        let releaseJob;
        const held = new Promise((resolve) => {
          releaseJob = resolve;
        });
        let calls = 0,
          downloads = 0,
          publish = false;
        const windows = [];
        const fixture = createServer(async (req, res) => {
          if (req.url === "/MergeYard.mac.json") {
            if (!publish || scenario === "missing") {
              res.writeHead(404);
              return res.end();
            }
            res.setHeader("content-type", "application/json");
            return res.end(
              JSON.stringify({
                build: nextBuild,
                sha256: scenario === "digest" ? "0".repeat(64) : digest,
                arch: "aarch64",
                url: base + "/pinned/MergeYard.dmg",
              }),
            );
          }
          if (req.url === "/pinned/MergeYard.dmg") {
            downloads++;
            return createReadStream(image).pipe(res);
          }
          res.setHeader("content-type", "application/json");
          if (req.url === "/v1/messages") {
            calls++;
            for await (const _ of req) {
              /* consume */
            }
            await held;
            return res.end(
              JSON.stringify({
                stop_reason: "end_turn",
                content: [
                  { type: "text", text: "One completed update trial." },
                ],
              }),
            );
          }
          res.end(
            JSON.stringify(
              req.url.includes("/files")
                ? [{ filename: "src/example.ts", patch: "+1" }]
                : {
                    title: "Update trial",
                    state: "open",
                    draft: false,
                    head: {
                      sha: "a".repeat(40),
                      ref: "feature",
                      repo: { full_name: "example/update" },
                    },
                    base: {
                      sha: "b".repeat(40),
                      ref: "main",
                      repo: { full_name: "example/update" },
                    },
                    changed_files: 1,
                  },
            ),
          );
        });
        fixture.listen(0, "127.0.0.1");
        await once(fixture, "listening");
        const base = "http://127.0.0.1:" + fixture.address().port;
        const log = openSync(join(home, "engine.log"), "a");
        const env = {
          PATH: "/usr/bin:/bin",
          HOME: home,
          CFFIXED_USER_HOME: home,
          TMPDIR: join(home, "tmp"),
          MERGEYARD_HOME: data,
          MERGEYARD_TEST_UPDATE: "1",
          MERGEYARD_LOCAL: "0",
          MERGEYARD_RELEASES: base,
          MERGEYARD_FIXTURE_URL: base,
          MERGEYARD_GITHUB_TOKEN: "local-fixture",
        };
        const open = () => {
          const win = spawn(join(app, "Contents/MacOS/MergeYard"), [], {
            cwd: home,
            env,
            stdio: ["ignore", log, log],
          });
          windows.push(win);
          return win;
        };
        const close = async (win) => {
          if (win.exitCode !== null || win.signalCode !== null) return;
          const ended = once(win, "exit");
          win.kill();
          await ended;
        };
        t.after(async () => {
          releaseJob();
          await chmod(apps, 0o755);
          for (const win of windows) await close(win);
          for (const p of processes(data)) {
            try {
              process.kill(p.pid, "SIGTERM");
            } catch {}
          }
          await until(
            "owned processes stopping",
            () => processes(data).length === 0,
            10000,
          );
          fixture.closeAllConnections();
          fixture.close();
          closeSync(log);
          if (!succeeded)
            t.diagnostic(await readFile(join(home, "engine.log"), "utf8"));
          await rm(home, { recursive: true, force: true });
        });
        // Start on the dashboard: the introduction's focused editor
        // deliberately prevents a reload and does not display the sidebar.
        execFileSync(
          join(old, "Contents/MacOS/mergeyard-engine"),
          ["try-database"],
          { env, cwd: home },
        );
        output(
          "/usr/bin/sqlite3",
          join(data, "mergeyard.db"),
          "INSERT INTO projects VALUES('example/update'); INSERT INTO projects VALUES('example/other');",
        );
        const win = open();
        const initial = await until("initial engine", async () => {
          try {
            const c = await control(data);
            return c.build === firstBuild && c;
          } catch {}
        });
        const request = (path, body, cookie = "") =>
          fetch(initial.origin + "/api/v1/" + path, {
            method: "POST",
            headers: {
              origin: initial.origin,
              "content-type": "application/json",
              cookie,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(3000),
          });
        const login = await request("pair", { code: initial.code });
        assert.equal(login.status, 200);
        const cookie = login.headers.get("set-cookie").split(";")[0];
        const snapshot = async () => {
          try {
            const r = await fetch(initial.origin + "/api/v1/snapshot", {
              headers: { cookie },
              signal: AbortSignal.timeout(2000),
            });
            return r.ok && (await r.json());
          } catch {
            return null;
          }
        };
        const desktopDigest = () =>
          output(
            "/usr/bin/sqlite3",
            "-readonly",
            "-cmd",
            ".timeout 2000",
            join(data, "mergeyard.db"),
            "SELECT hex(digest) FROM desktop JOIN devices USING(device)",
          );
        const nativeSession = await until("native page pairing", () =>
          desktopDigest(),
        );
        if (scenario === "registration") {
          assert.match(
            await readFile(join(home, "engine.log"), "utf8"),
            /Cannot register the Mac app for automatic updates/,
          );
          assert.ok(
            await snapshot(),
            "Registration failure still opens a usable page",
          );
          succeeded = true;
          return;
        }
        await computer(t, { origin: initial.origin, options: { env } });
        const trial = await request(
          "trials",
          { repo: "example/update", number: 1, key: "only-once" },
          cookie,
        );
        assert.equal(trial.status, 200);
        const { id } = await trial.json();
        await until("held job", () => calls === 1);
        const runtimeBundle = join(data, "runtime", nextBuild, "MergeYard.app");
        if (scenario === "adopt") {
          await close(win);
          await rm(app, { recursive: true });
          output("/usr/bin/ditto", next, app);
          open();
          await until("new window registers its runtime", async () => {
            try {
              return (
                JSON.parse(await readFile(join(data, "update/desktop"), "utf8"))
                  .build === nextBuild
              );
            } catch {}
          });
          assert.ok(
            existsSync(
              join(data, "runtime", nextBuild, "MacOS/mergeyard-engine"),
            ),
          );
          assert.ok(
            !existsSync(runtimeBundle),
            "Window preparation does not include the full bundle",
          );
          assert.equal((await control(data)).build, firstBuild);
        }
        if (scenario === "conflict") {
          output(
            "/usr/bin/ditto",
            join(old, "Contents/MacOS/mergeyard-engine"),
            join(data, "runtime", nextBuild, "MacOS/mergeyard-engine"),
          );
        }
        if (["crash", "hang", "keeper"].includes(scenario)) {
          await writeFile(
            join(data, "update/test-start"),
            scenario === "crash" ? "crash" : "hang",
          );
        }
        if (scenario === "readonly") await chmod(apps, 0o555);
        publish = true;
        if (["digest", "missing", "conflict"].includes(scenario)) {
          if (scenario === "conflict") {
            await until("conflicting runtime recorded", () =>
              existsSync(join(data, "update/runtime-conflict")),
            );
          }
          await delay(6000);
          assert.equal((await control(data)).build, firstBuild);
          assert.equal(build(app), firstBuild);
          assert.equal((await snapshot()).server.update, null);
          if (scenario === "missing") assert.equal(downloads, 0);
          if (scenario === "conflict")
            assert.equal(
              downloads,
              1,
              "A conflicting runtime must not download on every check",
            );
          releaseJob();
          await until("completed original work", async () =>
            (await snapshot())?.runs.some(
              (r) => r.id === id && r.state === "Done",
            ),
          );
          succeeded = true;
          return;
        }
        await until(
          "update note",
          async () => (await snapshot())?.server.update?.build === nextBuild,
        );
        if (scenario === "adopt") {
          assert.ok(
            existsSync(runtimeBundle),
            "The verified bundle was added to the existing runtime",
          );
        }
        assert.equal(
          (await request("update", { build: nextBuild }, cookie)).status,
          204,
        );
        await delay(1200);
        assert.equal((await control(data)).build, firstBuild);
        assert.equal(build(app), scenario === "adopt" ? nextBuild : firstBuild);
        if (scenario === "closed" || scenario === "keeper") await close(win);
        releaseJob();
        if (scenario === "keeper") {
          await until("candidate starting", async () => {
            try {
              return (
                JSON.parse(await readFile(join(data, "update/started"), "utf8"))
                  .to === nextBuild
              );
            } catch {}
          });
          const keeper = processes(data).find((p) =>
            p.command.endsWith(" mac-start"),
          );
          assert.ok(keeper);
          process.kill(keeper.pid, "SIGKILL");
          open();
        }
        const failed = ["crash", "hang", "keeper"].includes(scenario);
        await until(
          failed ? "earlier engine restored" : "new engine accepted",
          async () => {
            try {
              const c = await control(data);
              if (c.build !== (failed ? firstBuild : nextBuild)) return false;
              const record = JSON.parse(
                await readFile(
                  join(data, "update/" + (failed ? "failed" : "last")),
                  "utf8",
                ),
              );
              return record.to === nextBuild;
            } catch {
              return false;
            }
          },
        );
        const state = await until(
          "session and result after restart",
          async () => {
            const s = await snapshot();
            return s?.runs.some((r) => r.id === id && r.state === "Done") && s;
          },
        );
        assert.equal(state.runs.length, 1);
        assert.equal(state.runs[0].result, "One completed update trial.");
        assert.equal(calls, 1);
        assert.equal((await control(data)).origin, initial.origin);
        assert.equal(
          processes(data).filter((p) => p.command.endsWith(" serve")).length,
          1,
        );
        if (failed) {
          assert.equal(build(app), firstBuild);
          await until(
            "failed release notice",
            async () => (await snapshot())?.server.update?.state === "failed",
          );
        } else if (scenario === "readonly") {
          await until("manual bundle notice", async () =>
            (await snapshot())?.server.update?.reason?.includes(
              "Replace the Mac app by hand",
            ),
          );
          assert.equal(build(app), firstBuild);
          await chmod(apps, 0o755);
          await close(win);
          await rm(app, { recursive: true });
          output("/usr/bin/ditto", next, app);
          open();
          await until(
            "manual replacement clears the note",
            async () =>
              (await snapshot())?.server.update === null &&
              !existsSync(join(data, "update/bundle-error")),
          );
          await until(
            "manual replacement releases the runtime bundle",
            () => !existsSync(runtimeBundle),
          );
        } else {
          await until("bundle exchange", () => build(app) === nextBuild);
          output("/usr/bin/codesign", "--verify", "--deep", "--strict", app);
          assert.equal(downloads, 1);
          await until(
            "unused runtime bundle removed",
            () => !existsSync(runtimeBundle),
          );
          if (scenario === "open") {
            assert.equal(
              win.exitCode,
              null,
              "The existing native window remains open",
            );
            await until(
              "native page reconnect and reload",
              () => desktopDigest() !== nativeSession,
              60000,
            );
            const previous = join(apps, ".mergeyard-" + nextBuild + ".app");
            assert.ok(
              existsSync(previous),
              "The running older window keeps its bundle",
            );
            await close(win);
            open();
            await until(
              "closed window's exchanged bundle removed",
              () => !existsSync(previous),
            );
          }
        }
        succeeded = true;
        t.diagnostic(
          `${scenario}: ${firstBuild} -> ${failed ? firstBuild : nextBuild}; one engine, one result, preserved origin and session`,
        );
      });
      if (!succeeded) break;
    }
  },
);
