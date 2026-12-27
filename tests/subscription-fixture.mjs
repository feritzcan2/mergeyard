import { assistantServer } from "./assistant-fixture.mjs";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

// The app may remove a folder while it is being listed.
export function files(folder) {
  for (let i = 0; ; i++)
    try {
      return readdirSync(folder, { recursive: true });
    } catch (e) {
      if (e.code !== "ENOENT" || i === 20) throw e;
    }
}
export async function until(fn) {
  for (let i = 0; i < 200; i++) {
    const answer = await fn();
    if (answer) return answer;
    await delay(50);
  }
  assert.fail("Timed out waiting for the isolated subscription program");
}
export async function personal(t, env = {}, github, fallback) {
  const api = await assistantServer(t, github, fallback, env);
  const dir = realpathSync(api.options.env.HOME);
  assert.equal(dir, realpathSync(api.options.env.MERGEYARD_HOME));
  const folder = join(dir, ".local/bin");
  mkdirSync(folder, { recursive: true });
  const fixture = readFileSync("tests/cli-fixture.mjs", "utf8");
  for (const program of ["claude", "codex"]) {
    writeFileSync(join(folder, program), "#!/usr/bin/env node\n" + fixture, {
      mode: 0o700,
      flag: "wx",
    });
    const external = join(dir, "." + program);
    mkdirSync(external);
    writeFileSync(join(external, "test-session"), "original " + program);
  }
  const events = () =>
    existsSync(join(dir, "actions"))
      ? readFileSync(join(dir, "actions"), "utf8")
          .trim()
          .split("\n")
          .map((v) => JSON.parse(v))
      : [];
  const get = async (provider = "claude", cookie = api.cookie, app = api) => {
    const response = await fetch(app.origin + "/api/v1/subscriptions", {
      headers: { cookie },
    });
    const content = await response.text();
    assert.equal(response.status, 200, content);
    assert.doesNotMatch(
      content,
      /fake-login-secret|private-model-key|private-org|private-github-key/,
    );
    const item = JSON.parse(content).accounts.find(
      (a) => a.provider === provider,
    );
    assert.equal(realpathSync(item.program), join(folder, provider));
    return item;
  };
  return {
    ...api,
    dir,
    get,
    events,
    mode: (value) => {
      writeFileSync(join(dir, "mode"), value);
      const folder = join(dir, "accounts");
      if (existsSync(folder))
        for (const file of readdirSync(folder, { recursive: true }))
          if (file.endsWith("/linked")) {
            const profile = join(folder, file, "..");
            const id = readFileSync(join(folder, file), "utf8");
            writeFileSync(join(profile, id, "test-mode"), value);
          }
      // Another device signed in with a different Claude account.
      const saved = join(dir, "MERGEYARD_CLAUDE_TOKEN.secret");
      if (existsSync(saved)) {
        const token = readFileSync(saved, "utf8");
        const names = ["fixture_", "changed_"];
        if (value !== "changed") names.reverse();
        writeFileSync(saved, token.replaceAll(...names));
      }
    },
    action: (provider, action, fields = {}, status = 204, cookie) =>
      api.call(
        "subscriptions",
        { provider, action, ...fields },
        status,
        cookie,
      ),
    original: () => {
      for (const program of ["claude", "codex"])
        assert.equal(
          readFileSync(join(dir, "." + program, "test-session"), "utf8"),
          "original " + program,
        );
    },
  };
}

export async function desktop(api) {
  const s = createConnection(join(api.dir, "desktop.sock"));
  let line = "";
  for await (const part of s) line += part;
  const [url, code] = line.split(" ");
  assert.equal(url, api.origin);
  const cookie = await api.login(code);
  assert.equal((await api.post("/api/v1/pair", { code })).status, 401);
  const res = await fetch(url + "/api/v1/me", { headers: { cookie } });
  const actor = await res.json();
  assert.equal(actor.name, "This Mac");
  assert(!("profile" in actor));
  return { cookie, device: actor.device };
}

export async function connect(api, provider) {
  await api.action(provider, "login", { attempt: crypto.randomUUID() });
  const { identity } = await api.get(provider);
  await api.action(provider, "confirm", { identity });
  return { provider, identity, model: "default" };
}

export function turns(api) {
  const folder = join(api.dir, "accounts");
  return files(folder)
    .filter((name) => name.endsWith("/turns"))
    .flatMap((name) =>
      readFileSync(join(folder, name), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    );
}
