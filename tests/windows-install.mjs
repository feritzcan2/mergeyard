// Installs the Windows package for this user, as a person would, and removes it
// again: node tests/windows-install.mjs FOLDER, with MergeYard-Setup.exe in it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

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

test(
  "the installer sets MergeYard up for this user, and it is removed again",
  { timeout: 240000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "mergeyard-install-"));
    const data = join(root, "data");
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

    const setup = spawnSync(join(folder, "MergeYard-Setup.exe"), ["--quiet"], {
      env,
      encoding: "utf8",
      timeout: 120000,
    });
    assert.equal(setup.status, 0, setup.stderr);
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

    // A connection without a server ends, and the app stops asking for it.
    writeFileSync(join(data, "connect"), "1");
    await until(
      "the app gives up a connection that was never made",
      () => !existsSync(join(data, "connect")),
    );
    assert.match(
      readFileSync(join(data, "connector.log"), "utf8"),
      /not connected/,
    );

    // A second start only hands over to the app that runs.
    const second = spawnSync(app, ["--background"], { env, timeout: 30000 });
    assert.equal(second.status, 0);

    const removed = spawnSync(app, ["--uninstall", "--quiet"], {
      env,
      timeout: 120000,
    });
    assert.equal(removed.status, 0);
    assert.equal(registry(RUN, "MergeYard"), null);
    assert.equal(registry(UNINSTALL, "UninstallString"), null);
    await until("the server ends", () => pair().status !== 0);
    await until("the programs are removed", () => !existsSync(programs));
    assert(existsSync(join(data, "mergeyard.db")), "the data stays");
  },
);
