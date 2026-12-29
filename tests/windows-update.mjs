// An installed Windows app updates itself from a release, keeps its data, and
// stays with its version when a newer one does not start. Run with debug
// packages that were built by packaging/windows.ps1 for the test of updates:
//
//   node tests/windows-update.mjs FOLDER
//
// FOLDER holds A-Setup.exe, and b.zip, b.json, c.zip, c.json for two newer
// builds whose manifests name http://127.0.0.1:8765/b.zip and /c.zip.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

const folder = resolve(process.argv[2]);
const build = (name) =>
  JSON.parse(readFileSync(join(folder, `${name}.json`))).build;

async function until(what, check, seconds) {
  for (let i = 0; i < seconds * 2; i++) {
    const value = await check();
    if (value) return value;
    await delay(500);
  }
  assert.fail(`Waited in vain: ${what}`);
}

test(
  "an installed app updates itself, keeps its data and stays when an update fails",
  { timeout: 900000 },
  async (t) => {
    let manifest = null;
    const releases = createServer((req, res) => {
      const name =
        req.url === "/MergeYard.windows.json" ? manifest : req.url.slice(1);
      if (!name || !/^[a-z]+\.(zip|json)$/.test(name)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200).end(readFileSync(join(folder, name)));
    });
    releases.listen(8765, "127.0.0.1");
    const root = mkdtempSync(join(tmpdir(), "mergeyard-update-"));
    const data = join(root, "data");
    const programs = join(root, "Programs", "MergeYard");
    const env = {
      ...process.env,
      MERGEYARD_HOME: data,
      MERGEYARD_INSTALL: programs,
      MERGEYARD_CONNECTION: join(root, "connection.json"),
      MERGEYARD_TEST_UPDATE: "1",
      MERGEYARD_RELEASES: "http://127.0.0.1:8765",
    };
    const engine = join(programs, "mergeyard.exe");
    const app = join(programs, "mergeyard-app.exe");
    const say = (program, ...args) => {
      const done = spawnSync(program, args, {
        env,
        encoding: "utf8",
        timeout: 30000,
      });
      return done.status === 0 ? done.stdout.trim() : null;
    };
    // The build of the server that answers now.
    const serving = () => say(engine, "windows-code")?.split(" ")[2];
    const sql = (query) =>
      execFileSync(
        "sqlite3",
        ["-cmd", ".timeout 5000", join(data, "mergeyard.db"), query],
        {
          encoding: "utf8",
        },
      ).trim();
    t.after(() => {
      if (existsSync(app))
        spawnSync(app, ["--uninstall", "--quiet"], { env, timeout: 60000 });
      releases.close();
      rmSync(root, { recursive: true, force: true });
    });

    const setup = spawnSync(join(folder, "A-Setup.exe"), ["--quiet"], {
      env,
      stdio: "ignore",
      timeout: 120000,
    });
    assert.ifError(setup.error);
    assert.equal(setup.status, 0);
    const first = await until("the first server", serving, 120);
    assert.notEqual(first, build("b"));
    sql(
      "CREATE TABLE windows_update_test(kept TEXT); INSERT INTO windows_update_test VALUES('yes')",
    );

    manifest = "b.json";
    await until("the new server", () => serving() === build("b"), 300);
    await until("the new app", () => say(app, "--build") === build("b"), 120);
    assert.equal(say(engine, "version"), build("b"));
    const current = readFileSync(
      join(data, "runtime", "current"),
      "utf8",
    ).trim();
    assert(current.includes(build("b")), current);
    assert.equal(sql("SELECT kept FROM windows_update_test"), "yes");
    // The app that runs is the new one, and there is only one.
    await until(
      "one app, the new one",
      () => {
        const list = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "@(Get-CimInstance Win32_Process -Filter \"Name='mergeyard-app.exe'\" | ForEach-Object { $_.ExecutablePath }) -join ';'",
          ],
          { encoding: "utf8" },
        ).trim();
        return list.toLowerCase() === app.toLowerCase();
      },
      60,
    );

    // The next version ends at once when it starts. The server goes back.
    writeFileSync(join(data, "update", "test-start"), "crash");
    manifest = "c.json";
    const failed = await until(
      "the failed update",
      () => {
        try {
          return JSON.parse(
            readFileSync(join(data, "update", "failed"), "utf8"),
          );
        } catch {
          return null;
        }
      },
      300,
    );
    assert.equal(failed.to, build("c"));
    await until(
      "the earlier server again",
      () => serving() === build("b"),
      120,
    );
    assert.equal(say(engine, "version"), build("b"));
    assert.equal(sql("SELECT kept FROM windows_update_test"), "yes");
  },
);
