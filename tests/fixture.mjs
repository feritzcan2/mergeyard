import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function server(t, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mergeyard-"));
  const binary = join(
    process.env.CARGO_TARGET_DIR || "target",
    "debug",
    "mergeyard",
  );
  const options = {
    env: { HOME: dir, PATH: "/usr/bin:/bin", MERGEYARD_HOME: dir, ...env },
  };
  let proc = spawn(binary, ["serve"], { ...options, stdio: "inherit" });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exit = once(proc, "exit");
      proc.kill();
      await exit;
    }
    await rm(dir, { recursive: true });
  });
  async function restart() {
    const exit = once(proc, "exit");
    proc.kill("SIGKILL");
    await exit;
    proc = spawn(binary, ["serve"], { ...options, stdio: "inherit" });
    return await connect();
  }
  return connect();
  async function connect() {
    for (let n = 0; n < 100; n++) {
      await delay(50);
      try {
        const [first, , code] = execFileSync(binary, ["pair"], {
          ...options,
          stdio: ["ignore", "pipe", "pipe"],
        })
          .toString()
          .trim()
          .split("\n");
        const origin = first.slice(5);
        const post = (path, body, cookie = "", source = origin) =>
          fetch(origin + path, {
            method: "POST",
            headers: {
              cookie,
              origin: source,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });
        return {
          restart,
          origin,
          code,
          post,
          binary,
          options,
          waitForExit: () =>
            proc.exitCode === null
              ? once(proc, "exit")
              : Promise.resolve([proc.exitCode]),
        };
      } catch (e) {
        if (n === 99) throw e;
      }
    }
  }
}
