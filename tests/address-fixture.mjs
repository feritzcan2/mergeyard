// A server with its own computer, and a private Git server that asks for a name
// and a password. Only the agent is a stand-in.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { claude } from "./agent-fixture.mjs";
import { server } from "./fixture.mjs";
import { privateGit } from "./git-fixture.mjs";

export const SECRET = "secret-word-1";
export const PATH = "/group/sub/app.git";

/** `path` holds more programs and `env` more settings for the computer. */
export async function start(t, agent, { path = "", env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-project-"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Ana", "-c", "user.email=ana@example.org", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  const folder = join(dir, "projects", "app");
  mkdirSync(folder, { recursive: true });
  git("init", "-q", "-b", "main", folder);
  writeFileSync(join(folder, "price.txt"), "1\n");
  git("-C", folder, "add", ".");
  git("-C", folder, "commit", "-qm", "first");
  const bare = join(dir, "remote.git");
  git("clone", "-q", "--bare", folder, bare);

  const asked = [];
  const strangers = [];
  const turns = [];
  const remote = privateGit(bare, PATH, "ana:" + SECRET, asked);
  const http = createServer((req, res) => {
    if (remote(req, res)) return;
    if (req.url !== "/turn") {
      strangers.push(req.url);
      return res.writeHead(404).end("{}");
    }
    let raw = "";
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      const turn = JSON.parse(raw);
      turns.push(turn);
      res.end(JSON.stringify(agent(turn)));
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.close();
    http.closeAllConnections();
  });
  const base = "http://127.0.0.1:" + http.address().port;
  git("-C", folder, "remote", "add", "origin", base + PATH);

  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [name, text] of [
    ["claude", claude(process.execPath)],
    ["shell", '#!/bin/sh\nexec /bin/sh -c "$2"\n'],
  ]) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  // This runs after the server has ended, because hooks run in order.
  const api = await server(
    t,
    {
      MERGEYARD_LOCAL: "1",
      MERGEYARD_FIXTURE_URL: base,
      MERGEYARD_FIXTURE_SCAN_SECONDS: "0",
      SHELL: join(bin, "shell"),
      PATH: bin + ":" + path + "/usr/bin:/bin",
      ...(typeof env === "function" ? env(dir) : env),
    },
    false,
    true,
  );
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 9 }));
  // Without this, Git on a Mac looks for a keychain in this home folder, and
  // macOS shows a dialog about it.
  writeFileSync(
    join(api.options.env.HOME, ".gitconfig"),
    "[credential]\n\thelper =\n",
  );
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    const text = await res.text();
    assert.equal(res.status, status, path + ": " + text);
    return text && JSON.parse(text);
  };
  const snapshot = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const wait = async (what, ready) => {
    for (let i = 0; i < 300; i++) {
      const now = await snapshot();
      const found = ready(now);
      if (found) return found;
      if (i === 299)
        assert.fail(what + ": " + JSON.stringify([now.runs, now.problems]));
      await delay(100);
    }
  };
  await wait("computer", (s) =>
    s.computers.some((c) => /git version/.test(c.info)),
  );
  // The coding step works as the first shared agent.
  const actor = (await snapshot()).agents[0].id;
  const steps = plan.map((s) => (s.type === "write" ? { ...s, actor } : s));
  const inRemote = (...args) => git("-C", bare, ...args);
  return {
    dir,
    folder,
    base,
    asked,
    strangers,
    turns,
    api,
    cookie,
    post,
    snapshot,
    wait,
    inRemote,
    steps,
    /** A person's commit. */
    commit: (name, text, branch = "main") => {
      git("-C", folder, "fetch", "-q", bare, branch);
      git("-C", folder, "checkout", "-q", "--detach", "FETCH_HEAD");
      writeFileSync(join(folder, name), text);
      git("-C", folder, "add", ".");
      git("-C", folder, "commit", "-qm", "Change " + name);
      git("-C", folder, "push", "-q", bare, "HEAD:refs/heads/" + branch);
      return git("-C", folder, "rev-parse", "HEAD");
    },
    sql: (query) =>
      execFileSync(
        "sqlite3",
        [
          "-cmd",
          ".timeout 3000",
          api.options.env.MERGEYARD_HOME + "/mergeyard.db",
          query,
        ],
        { encoding: "utf8" },
      ).trim(),
  };
}
export const schedule = {
  on: "schedule",
  id: "daily",
  entry: "code",
  time: "03:00",
  zone: "UTC",
};
const plan = [
  {
    id: "code",
    name: "Code",
    type: "write",
    instructions: "Raise the price",
    yes: "polish",
    no: null,
  },
  {
    id: "polish",
    name: "Polish",
    type: "write",
    instructions: "Write a note",
    yes: "test",
    no: null,
  },
  {
    id: "test",
    name: "Test",
    type: "command",
    instructions: "grep -qx 2 price.txt && test -f note.txt",
    yes: null,
    no: null,
  },
];
