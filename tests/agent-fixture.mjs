// Agents that really use Git. The server, `mergeyard connect` and Git are the
// real programs. GitHub is a server of the test with a real repository behind
// it. In place of Claude Code stands a small program that asks the test what
// to run, and runs it the way Claude Code runs its commands.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";
import { gitHttp } from "./git-fixture.mjs";
import { appGithub, saveApp } from "./github-app-fixture.mjs";

/** The program for a computer whose Node is at this path. */
export const claude = (node) => `#!${node}
const { execFileSync, spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") return console.log("0.0.0 (test)");
if (args[0] === "auth") return console.log('{"loggedIn":true}');
const after = (name) => args[args.indexOf(name) + 1];
const ask = async (body) => {
  const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/turn", {
    method: "POST", body: JSON.stringify(body),
  });
  return res.json();
};
(async () => {
  const turn = {
    system: readFileSync(after("--append-system-prompt-file"), "utf8"),
    prompt: readFileSync(0, "utf8"),
  };
  for (;;) {
    const next = await ask(turn);
    if (next.run === undefined) {
      console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: next.say }));
      return;
    }
    const id = "t" + Math.random();
    const say = (type, part) => console.log(JSON.stringify({ type, message: { content: [part] } }));
    say("assistant", { type: "tool_use", id, name: "Bash", input: { command: next.run } });
    const env = process.env.CLAUDE_ENV_FILE;
    const done = spawnSync("bash", ["-c", (env ? '. "$CLAUDE_ENV_FILE"\\n' : "") + "exec 2>&1\\n" + next.run], { encoding: "utf8" });
    turn.out = done.stdout;
    turn.code = done.status;
    say("user", { type: "tool_result", tool_use_id: id, content: done.stdout });
  }
})();
`;

/** GitHub's program for the test's GitHub. */
const gh = (url) => `#!/bin/sh
send() {
  curl -sS -o /dev/null -w "%{http_code}" -H "authorization: Bearer $GH_TOKEN" -d "$2" ${url}/repos/org/repo/pulls$1
}
case "$1 $2" in
"pr create") send "" "{\\"head\\":\\"$3\\",\\"base\\":\\"$4\\",\\"title\\":\\"Work\\",\\"draft\\":true}" ;;
"pr review") send "/$3/reviews" "{\\"event\\":\\"COMMENT\\",\\"commit_id\\":\\"$4\\",\\"body\\":\\"$5\\"}" ;;
*) echo "gh $GH_TOKEN $GITHUB_TOKEN" ;;
esac
`;

/** `agent(turn)` returns {run} or {say}. A turn has the system prompt, the
 * prompt and the output of the last command. `computer` changes how the
 * computer connects. */
export async function agents(
  t,
  { agent, settings = {}, env = {}, tokens = {}, computer = {} },
) {
  const dir = mkdtempSync(join(tmpdir(), "mergeyard-agent-"));
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  const git = (...args) =>
    execFileSync(
      "git",
      [
        ..."-c user.name=Dev -c user.email=dev@example.invalid -C".split(" "),
        seed,
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  const inOrigin = (...args) =>
    execFileSync("git", ["-C", origin, ...args], { encoding: "utf8" }).trim();
  /** A commit of a person on a branch. */
  const commit = (branch, files, from = branch) => {
    git("checkout", "-q", "-B", branch, ...(from ? [from] : []));
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(seed, name), text);
    git("add", "-A");
    git("commit", "-qm", "Work on " + branch);
    git("push", "-q", origin, branch);
    return git("rev-parse", "HEAD");
  };
  commit("main", { "price.txt": "-1\n" }, "");
  commit("feature", { "note.txt": "new\n" }, "main");

  /** A person's commit on top of what is on GitHub now. */
  const person = (branch, files) => {
    git("fetch", "-q", origin, branch);
    return commit(branch, files, "FETCH_HEAD");
  };

  const github = { pulls: [], reviews: [], comments: [], pushes: [] };
  const head = (branch) =>
    inOrigin("rev-parse", "--verify", "refs/heads/" + branch);
  const exists = (branch) => {
    try {
      return !!head(branch);
    } catch {
      return false;
    }
  };
  const show = (pr) => ({
    changed_files: 1,
    labels: [],
    merged: false,
    ...pr,
    head: {
      ref: pr.head,
      sha: (pr.sha = exists(pr.head) ? head(pr.head) : pr.sha),
      repo: { full_name: "org/repo" },
    },
    base: {
      ref: pr.base,
      sha: head(pr.base),
      repo: { full_name: "org/repo", default_branch: "main" },
    },
  });
  github.open = (head, base = "main", more = {}) => {
    const pr = {
      number: github.pulls.length + 7,
      title: "Change " + head,
      body: "",
      state: "open",
      draft: false,
      user: { login: "alice", id: 1 },
      head,
      base,
      ...more,
    };
    github.pulls.push(pr);
    return pr;
  };
  const route = ({ method, path, url, body, limits, token }) => {
    const part = decodeURIComponent(path.replace("/repos/org/repo", ""));
    const query = new URL(url, "http://localhost").searchParams;
    const may = (name) => limits?.permissions[name] === "write";
    const denied = { status: 403, data: { message: "Not accessible" } };
    if (part === "") return { data: { default_branch: "main" } };
    if (part === "/pulls" && method === "GET") {
      const state = query.get("state") ?? "open";
      const from = query.get("head")?.split(":")[1];
      return {
        data: github.pulls
          .filter((p) => state === "all" || p.state === state)
          .filter((p) => !from || p.head === from)
          .map(show),
      };
    }
    if (part === "/pulls" && method === "POST") {
      if (!may("pull_requests")) return denied;
      const user = { login: "mergeyard-org[bot]", id: 9001 };
      return {
        status: 201,
        data: show(github.open(body.head, body.base, { ...body, user })),
      };
    }
    const [, number, rest] = part.match(/^\/pulls\/(\d+)(\/.*)?$/) ?? [];
    if (number) {
      const pr = github.pulls.find((p) => p.number === Number(number));
      if (!pr) return;
      if (!rest) return { data: show(pr) };
      if (rest === "/files") {
        const files = pr.files ?? [{ filename: "note.txt", patch: "+new" }];
        const end = Number(query.get("page") ?? 1) * 100;
        return { data: files.slice(end - 100, end) };
      }
      if (rest === "/commits") {
        const list = inOrigin(
          "rev-list",
          "--reverse",
          `${pr.base}..${pr.head}`,
        );
        return { data: list.split("\n").map((sha) => ({ sha })) };
      }
      if (rest === "/reviews" && method === "POST") {
        if (!may("pull_requests")) return denied;
        const review = {
          ...body,
          id: github.reviews.length + 1,
          number: pr.number,
          token,
        };
        github.reviews.push(review);
        return { data: review };
      }
      if (rest === "/reviews")
        return { data: github.reviews.filter((r) => r.number === pr.number) };
    }
    const ref = part.match(/^\/git\/ref\/heads\/(.+)$/)?.[1];
    if (ref)
      return exists(ref)
        ? { data: { object: { type: "commit", sha: head(ref) } } }
        : undefined;
    const start = part.match(/^\/git\/matching-refs\/(heads\/.+)$/)?.[1];
    if (start) {
      const refs = inOrigin(
        "for-each-ref",
        "--format=%(refname) %(objectname)",
      );
      return {
        data: refs
          .split("\n")
          .map((line) => line.split(" "))
          .filter(([ref]) => ref.startsWith("refs/" + start))
          .map(([ref, sha]) => ({ ref, object: { type: "commit", sha } })),
      };
    }
    const one = part.match(/^\/commits\/(\w+)$/)?.[1];
    if (one) {
      const email = inOrigin("show", "-s", "--format=%ce", one);
      return { data: { sha: one, commit: { committer: { email } } } };
    }
    const range = part.match(/^\/compare\/(\w+)\.\.\.(\w+)$/);
    if (range) {
      const count = (a, b) =>
        Number(inOrigin("rev-list", "--count", a + ".." + b));
      const [behind, ahead] = [
        count(range[2], range[1]),
        count(range[1], range[2]),
      ];
      const status =
        !behind && !ahead
          ? "identical"
          : !behind
            ? "ahead"
            : !ahead
              ? "behind"
              : "diverged";
      const names = inOrigin("diff", "--name-only", range[1], range[2]);
      const files = names
        .split("\n")
        .filter(Boolean)
        .map((filename) => ({ filename }));
      return { data: { status, ahead_by: ahead, behind_by: behind, files } };
    }
  };
  const failures = [];
  const turns = [];
  const access = gitHttp(origin, github.pushes);
  const app = await appGithub(t, route, (req, res, state) => {
    if (req.url !== "/turn") return access(req, res, state);
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const turn = JSON.parse(raw);
      if (turn.out === undefined) turns.push(turn);
      let next;
      try {
        next = await agent(turn);
      } catch (e) {
        failures.push(e);
        next = { say: "The test failed" };
      }
      res.end(JSON.stringify(next));
    });
    return true;
  });
  Object.assign(app.permissions, settings.permissions);
  // Saved tokens of a person, by what they may do.
  for (const [token, level] of Object.entries(tokens))
    app.tokens.set(token, {
      permissions: { contents: level, pull_requests: level },
    });
  const api = await server(
    t,
    {
      MERGEYARD_FIXTURE_URL: app.url,
      MERGEYARD_FIXTURE_SCAN_SECONDS: "0",
      ...env,
    },
    false,
  );
  if (settings.app !== false) saveApp(api);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const get = async (path) =>
    (
      await fetch(api.origin + "/api/v1/" + path, { headers: { cookie } })
    ).json();
  const post = async (path, body = {}, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    const reply = await res.text();
    assert.equal(res.status, status, path + ": " + reply);
    return reply && JSON.parse(reply);
  };
  const db = (sql) =>
    execFileSync(
      "sqlite3",
      [
        "-cmd",
        ".timeout 3000",
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        sql,
      ],
      { encoding: "utf8" },
    ).trim();
  const wait = async (what, ready, seconds = 30) => {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      if (failures.length) throw failures[0];
      const { runs } = await get("snapshot");
      const value = await ready(runs);
      if (value) return value;
      assert(
        Date.now() < end,
        `Stopped: ${what}\n` +
          JSON.stringify(
            runs.map((r) => [r.id, r.number, r.step, r.state, r.result]),
          ),
      );
      await delay(100);
    }
  };
  const ended = (id) =>
    wait("run " + id, (runs) =>
      runs.find(
        (r) =>
          r.id === id &&
          !["Queued", "Preparing", "Reviewing", "Publishing"].includes(r.state),
      ),
    );

  // The computer, with settings of its user that must not decide anything.
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  // What the user reaches with their own sign-in. It is a folder, so nothing
  // here can leave this computer, whatever a job does with its access.
  const own = join(dir, "own");
  mkdirSync(join(own, "org"), { recursive: true });
  symlinkSync(origin, join(own, "org/repo.git"));
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), claude(process.execPath));
  chmodSync(join(bin, "claude"), 0o755);
  // A login shell would add this machine's own programs, such as its real gh.
  writeFileSync(join(bin, "shell"), '#!/bin/sh\nexec /bin/sh -c "$2"\n');
  chmodSync(join(bin, "shell"), 0o755);
  writeFileSync(join(bin, "gh"), gh(app.url));
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(
    join(home, ".gitconfig"),
    `[user]
	name = Owner
	email = owner@example.invalid
[credential]
	helper =
	helper = "!echo username=owner; echo password=owner-token; :"
[url "${own}/"]
	insteadOf = https://github.com/
	pushInsteadOf = https://github.com/
`,
  );
  const { code } = await post("computers/invite", {}, 200);
  const connect = (...args) =>
    spawn(api.binary, ["connect", ...args], {
      env: {
        HOME: home,
        SHELL: join(bin, "shell"),
        PATH: bin + ":/usr/bin:/bin",
        MERGEYARD_WORK: join(dir, "mergeyard"),
        MERGEYARD_FIXTURE_URL: app.url,
        GITHUB_TOKEN: "computer-secret",
        ...(typeof computer.env === "function"
          ? computer.env(bin)
          : computer.env),
      },
      stdio: ["ignore", "ignore", "inherit"],
    });
  let proc = connect(...(computer.options ?? []), api.origin, code, "org/repo");
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exit = once(proc, "exit");
      proc.kill();
      await exit;
    }
  });
  // These hooks run in order. Everything that uses the folder has ended now.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 9 }));
  await wait("connection", async () => {
    const { computers } = await get("snapshot");
    const ready = computer.ready ?? ((c) => /git version/.test(c.info));
    return computers.some(ready);
  });
  await post("projects/setup", { name: "Repo", repo: "org/repo" });
  return Object.assign(api, {
    app,
    commit,
    db,
    dir,
    ended,
    get,
    git: inOrigin,
    github,
    head,
    home,
    /** The computer's program ends without a chance to clean up. */
    crash: async () => {
      const exit = once(proc, "exit");
      proc.kill("SIGKILL");
      await exit;
      return () => (proc = connect());
    },
    json: post,
    person,
    turns,
    wait,
  });
}
