// Shared by the opt-in VM tests only. Never operate on a running VM or a user Lima home.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { resolve } from "node:path";

export const home = resolve("target/lima");
export function lima(...args) {
  return execFileSync("limactl", args, {
    env: { ...process.env, LIMA_HOME: home },
    timeout: 100000,
    encoding: "utf8",
  }).trim();
}
export const status = () => lima("list", "--format", "{{.Status}}", "probe");
export function verifyProbe() {
  const path = resolve(home, "probe");
  assert.equal(
    realpathSync(path),
    path,
    "Use a probe in this checkout without symlinks",
  );
  assert.equal(
    realpathSync(resolve(path, "lima.yaml")),
    resolve(path, "lima.yaml"),
  );
  const info = JSON.parse(lima("list", "--json", "probe"));
  assert.equal(info.name, "probe");
  assert.equal(
    info.status,
    "Stopped",
    "Stop the dedicated test probe before starting",
  );
  assert.equal(info.config.plain, true);
  assert.deepEqual(info.config.mounts ?? [], []);
}
export function claimProbe(t) {
  verifyProbe();
  const lock = resolve(home, ".probe-in-use");
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      "Probe locked. After a forced exit, verify there is no active test and the VM is stopped before removing " +
        lock,
    );
  }
  try {
    assert.equal(status(), "Stopped");
  } catch (error) {
    rmdirSync(lock);
    throw error;
  }
  t.after(() => {
    try {
      if (status() === "Running") lima("stop", "probe");
    } finally {
      rmdirSync(lock);
    }
  });
}
