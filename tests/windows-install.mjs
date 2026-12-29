// Installs the Windows package for this user, as a person would, and removes it
// again: node tests/windows-install.mjs FOLDER, with MergeYard-Setup.exe in it.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const folder = resolve(process.argv[2]);
const linux = process.argv[3];
const digest = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

test("the installer and update ZIP match their published checksums", () => {
  const zip = "MergeYard-windows-x86_64.zip";
  const manifest = JSON.parse(
    readFileSync(join(folder, "MergeYard.windows.json")),
  );
  for (const name of ["MergeYard-Setup.exe", zip]) {
    const hash = digest(join(folder, name));
    const sum = readFileSync(join(folder, name + ".sha256"), "utf8").trim();
    assert.equal(sum, `${hash}  ${name}`);
    if (name === zip) assert.equal(manifest.sha256, hash);
  }
  assert.equal(manifest.arch, "x86_64");
  if (process.env.TAG && process.env.GITHUB_REPOSITORY) {
    assert.equal(
      manifest.url,
      `https://github.com/${process.env.GITHUB_REPOSITORY}/releases/download/${process.env.TAG}/${zip}`,
    );
  }
});

const RUN = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const UNINSTALL =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MergeYard";

function registry(key, value) {
  const done = spawnSync("reg.exe", ["query", key, "/v", value], {
    encoding: "utf8",
  });
  return done.status === 0 ? done.stdout : null;
}
async function until(what, check, seconds = 60) {
  for (let i = 0; i < seconds * 5; i++) {
    const value = await check();
    if (value) return value;
    await delay(200);
  }
  assert.fail(`Waited in vain: ${what}`);
}
function access(path) {
  const script = `$acl = Get-Acl -LiteralPath $env:TARGET
ConvertTo-Json -Compress @{
  me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  protected = $acl.AreAccessRulesProtected
  users = @($acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value })
}`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", script],
    {
      env: { ...process.env, TARGET: path },
      encoding: "utf8",
    },
  );
  return JSON.parse(out);
}

for (const quietly of [true, false])
  test(
    `the installer sets MergeYard up and uninstalls ${quietly ? "quietly" : "with dialogs"}`,
    { timeout: 240000 },
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "mergeyard-install-"));
      const data = join(root, "data");
      const unrelated = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        {
          stdio: "ignore",
        },
      );
      t.after(() => unrelated.kill());
      const programs = join(root, "Programs", "MergeYard");
      const env = {
        ...process.env,
        MERGEYARD_HOME: data,
        MERGEYARD_INSTALL: programs,
        // Never the connection of the person who runs the test.
        MERGEYARD_CONNECTION: join(root, "connection.json"),
      };
      const engine = join(programs, "mergeyard.exe");
      const app = join(programs, "mergeyard-app.exe");
      const pair = () =>
        spawnSync(engine, ["pair"], { env, encoding: "utf8", timeout: 20000 });
      t.after(() => {
        if (existsSync(app)) {
          spawnSync(app, ["--uninstall", "--quiet"], { env, timeout: 60000 });
        }
        rmSync(root, { recursive: true, force: true });
      });

      // The tray process lives beyond setup. Wait for the installer's exit,
      // without creating pipes that can stay open in a descendant.
      const setup = spawn(join(folder, "MergeYard-Setup.exe"), ["--quiet"], {
        env,
        stdio: "ignore",
        timeout: 120000,
      });
      const [status, signal] = await once(setup, "exit");
      assert.equal(status, 0, signal ?? undefined);
      for (const file of [
        "mergeyard-app.exe",
        "mergeyard.exe",
        "mergeyard-linux-x86_64",
      ]) {
        assert(existsSync(join(programs, file)), file);
      }
      if (linux) {
        assert.equal(
          digest(join(programs, "mergeyard-linux-x86_64")),
          digest(linux),
        );
      }
      assert.match(
        registry(RUN, "MergeYard"),
        /mergeyard-app\.exe" --background/,
      );
      assert.match(registry(UNINSTALL, "UninstallString"), /--uninstall/);

      // The app starts the server in the background.
      const code = await until("a code from the server", () => {
        const done = pair();
        return done.status === 0 && done.stdout;
      });
      const origin = code.match(/Open (http:\/\/127\.0\.0\.1:\d+)/)[1];
      assert.equal((await fetch(origin)).status, 200);
      const { me, protected: kept, users } = access(data);
      assert.equal(kept, true);
      assert.deepEqual(users, [me]);
      assert(
        existsSync(join(data, "runtime")),
        "the engine runs from the data folder",
      );

      const tell = async (word) => {
        const name = `\\\\.\\pipe\\mergeyard-app${data.replaceAll("\\", "/")}`;
        for (let attempt = 0; attempt < 50; attempt++) {
          let pipe;
          try {
            // The app's pipe accepts writes only, so a duplex socket cannot
            // open it. O_WRONLY also avoids trying to create or truncate it.
            pipe = openSync(name, constants.O_WRONLY);
            writeSync(pipe, `${word}\n`);
            return true;
          } catch (error) {
            if (error.code === "ENOENT") return false;
            if (error.code !== "EBUSY") throw error;
          } finally {
            if (pipe !== undefined) closeSync(pipe);
          }
          await delay(100);
        }
        assert.fail("The app pipe stayed busy");
      };
      assert(await tell("quit"));
      await until("the app exits", async () => !(await tell("")));
      await until("the server ends before restart", () => pair().status !== 0);
      // Sign-in after an earlier app left a PID-only file behind. This also
      // models a reused PID: the process now belongs to an unrelated program.
      writeFileSync(join(data, "connector.pid"), String(unrelated.pid));
      writeFileSync(join(data, "connect"), "1");
      const restarted = spawn(app, ["--background"], { env, stdio: "ignore" });
      t.after(() => restarted.kill());

      // A connection without a server ends, and the app stops asking for it.
      await until(
        "the app gives up a connection that was never made",
        () => !existsSync(join(data, "connect")),
      );
      assert.match(
        readFileSync(join(data, "connector.log"), "utf8"),
        /not connected/,
      );

      // A new-format stale record must also let supervision continue.
      writeFileSync(join(data, "connector.pid"), `${unrelated.pid} 1\n`);
      writeFileSync(join(data, "connect"), "1");
      await until(
        "the app ignores a reused PID with a different creation time",
        () => !existsSync(join(data, "connect")),
      );
      assert.equal(unrelated.exitCode, null);
      assert.equal(unrelated.signalCode, null);

      // A second start only hands over to the app that runs.
      const second = spawnSync(app, ["--background"], { env, timeout: 30000 });
      assert.equal(second.status, 0);

      // Uninstall must leave this unrelated process alone too.
      writeFileSync(join(data, "connector.pid"), `${unrelated.pid} 1\n`);
      if (quietly) {
        const removed = spawnSync(app, ["--uninstall", "--quiet"], {
          env,
          timeout: 120000,
        });
        assert.equal(removed.status, 0);
      } else {
        const removed = spawn(app, ["--uninstall"], {
          env,
          stdio: "ignore",
          timeout: 150000,
        });
        const exited = once(removed, "exit");
        const accept = async (text, seconds = 0) => {
          const { stdout } = await run(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-File",
              resolve("tests/windows-dialog.ps1"),
              "-ProcessId",
              String(removed.pid),
              "-Text",
              text,
              "-DelaySeconds",
              String(seconds),
            ],
            { timeout: 60000 },
          );
          t.diagnostic(stdout.trim());
        };
        try {
          await accept("Remove MergeYard from this computer?");
          // A person can leave the final message open past the old cleanup delay.
          await accept("MergeYard is removed.", 5);
          const [code, reason] = await exited;
          assert.equal(code, 0, reason ?? undefined);
        } finally {
          if (removed.exitCode === null && removed.signalCode === null)
            removed.kill();
        }
      }
      await delay(200);
      assert.equal(
        unrelated.exitCode,
        null,
        "uninstall must not kill a reused PID",
      );
      assert.equal(unrelated.signalCode, null);
      assert.equal(registry(RUN, "MergeYard"), null);
      assert.equal(registry(UNINSTALL, "UninstallString"), null);
      await until("the server ends", () => pair().status !== 0);
      await until("the programs are removed", () => !existsSync(programs));
      assert(existsSync(join(data, "mergeyard.db")), "the data stays");
    },
  );
