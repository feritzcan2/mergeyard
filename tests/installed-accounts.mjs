// Optional Mac smoke test. Never perform a login or logout. Point only
// new, empty app profiles at the user's already installed programs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assistantServer } from "./assistant-fixture.mjs";

test("P23 · installed programs resolve only the empty test profiles", async (t) => {
  assert.equal(process.platform, "darwin");
  const api = await assistantServer(t);
  const headers = { cookie: api.cookie };
  const { device } = await (
    await fetch(api.origin + "/api/v1/me", { headers })
  ).json();
  const home = api.options.env.MERGEYARD_HOME;
  const bin = join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "codex"]) {
    const installed = execFileSync("/usr/bin/which", [name], {
      encoding: "utf8",
    }).trim();
    assert(installed.startsWith("/"));
    symlinkSync(installed, join(bin, name));
    const path = join(home, "accounts", device, name);
    const id = crypto.randomUUID();
    mkdirSync(join(path, id), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "linked"), id, { mode: 0o600, flag: "wx" });
  }
  const response = await fetch(api.origin + "/api/v1/subscriptions", {
    headers,
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.accounts.length, 2);
  for (const account of result.accounts) {
    assert.equal(account.program, join(bin, account.provider));
    assert(!account.email);
    assert.equal(account.state, "unavailable");
    assert.match(account.problem, /account is signed out/);
    console.log(account.provider, "verified the empty isolated profile");
  }
  assert.equal(api.requests.length, 0);
});
