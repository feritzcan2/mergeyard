// The whole path with real programs: the server, `mergeyard connect`, Git and
// the installed Claude Code. Only the model, GitHub and Slack are local.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acceptHeld, server, sse, tool } from "./fixture.mjs";
import { gitObjects } from "./git-fixture.mjs";
import { slack } from "./slack-fixture.mjs";

const installed = (process.env.PATH ?? "")
  .split(delimiter)
  .map((dir) => join(dir, "claude"))
  .find((file) => existsSync(file));
const bash = (command) =>
  tool("Bash", { command, description: "Work on the task" });
const mine = (name, input) => tool("mcp__mergeyard__" + name, input);

test(
  "prepare, review, fix, test and push a pull request, ask Assistant and answer in Slack",
  { timeout: 170000, skip: !installed && "Claude Code is not installed" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "mergeyard-flow-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (...args) =>
      execFileSync("git", ["-C", repo, ...args])
        .toString()
        .trim();
    const commit = () => {
      git("add", "-A");
      git("-c", "user.name=T", "-c", "user.email=t@test.invalid", ..."commit -qm x".split(" ")); // prettier-ignore
    };
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "price.txt"), "10\n");
    commit();
    const base = git("rev-parse", "HEAD");
    git("switch", "-q", "-c", "feature");
    writeFileSync(join(repo, "price.txt"), "-1\n");
    commit();
    const first = git("rev-parse", "HEAD");
    git("switch", "-q", "--detach", "main");
    const objects = gitObjects(repo);

    let opened = false;
    const failures = [];
    const seen = [];
    const check = "grep -vq -- - price.txt || exit 10";
    // Each kind of agent is known by its instructions. The number of its
    // earlier answers in the conversation says what comes next.
    const agents = [
      [
        "prepare",
        /how one project is built and tested/,
        [
          () =>
            bash(
              `mkdir -p "$MERGEYARD_JOB/environment" && echo '${check}' > "$MERGEYARD_JOB/environment/test.sh"`,
            ),
          () => "The script checks the price.",
        ],
      ],
      [
        "review",
        /You review a change alone/,
        [
          () => bash("cat price.txt; git diff --stat HEAD"),
          (last) =>
            JSON.stringify(
              last.includes("-1")
                ? { answer: false, report: "price.txt:1 is negative" }
                : { answer: true, report: "The price is right" },
            ),
        ],
      ],
      [
        "fix",
        /Task: Correct the finding/,
        [
          (_, all) => {
            assert.match(all, /price\.txt:1 is negative/);
            return bash("git stash list; echo 12 > price.txt; cat price.txt");
          },
          () => "Set the price to 12.",
        ],
      ],
      [
        "assistant",
        /UNTRUSTED_DATA_JSON/,
        [
          () => mine("read", { view: "workflow" }),
          (last) => {
            assert.match(last, /Correct the finding/);
            return mine("propose", {
              actions: [
                {
                  kind: "step",
                  name: "Correct",
                  fields: { instructions: "Correct it and explain why" },
                },
              ],
            });
          },
          () => "I prepared the new wording.",
        ],
      ],
      [
        "slack",
        /as the agent of that channel/,
        [
          () => bash("cat price.txt"),
          (last) => {
            assert.match(last, /10/);
            return mine("reply", {
              kind: "question",
              text: "The price is 10 today. What should it be?",
            });
          },
          () => "Done",
        ],
      ],
    ];
    const writes = [];
    const mock = await slack(t);
    mock.other = (req, res, raw) => {
      const send = (data) => {
        res.end(JSON.stringify(data));
        return true;
      };
      if (req.url.startsWith("/v1/messages")) {
        const body = JSON.parse(raw);
        const system = JSON.stringify(body.system);
        const agent = agents.find(([, words]) => words.test(system));
        // Side requests, for example a title, are not part of the work.
        if (!agent || !body.tools?.some((x) => x.name === "Bash")) {
          sse(res, [{ type: "text", text: "ok" }], "end_turn");
          return true;
        }
        const [name, , plan] = agent;
        const turn = body.messages.filter((m) => m.role === "assistant").length;
        try {
          const last = JSON.stringify(
            body.messages.findLast((m) => m.role === "user"),
          );
          const next = plan[turn](last, JSON.stringify(body.messages));
          seen.push(name + turn);
          const block =
            typeof next === "string" ? { type: "text", text: next } : next;
          sse(res, [block], block.type === "text" ? "end_turn" : "tool_use");
          return true;
        } catch (e) {
          failures.push(`${name}, turn ${turn}: ${e.message}`);
          res.writeHead(400);
          return send({
            type: "error",
            error: { type: "invalid_request_error", message: "stop" },
          });
        }
      }
      if (!req.url.startsWith("/repos/org/repo")) return false;
      const path = decodeURIComponent(
        req.url.slice("/repos/org/repo".length).split("?")[0],
      );
      const pr = () => ({
        number: 1,
        title: "Prices",
        body: "",
        state: "open",
        draft: false,
        labels: [],
        user: { login: "alice", id: 5 },
        changed_files: 1,
        base: { sha: base, ref: "main", repo: { default_branch: "main" } },
        head: {
          sha: git("rev-parse", "feature"),
          ref: "feature",
          repo: { full_name: "org/repo" },
        },
      });
      if (req.method !== "GET") {
        writes.push(req.method + " " + path);
        const body = JSON.parse(raw);
        if (path === "/git/refs/heads/feature") {
          assert.equal(body.force, false);
          git("update-ref", "refs/heads/feature", body.sha);
          return send({ object: { sha: body.sha } });
        }
        return send(objects.write(path, body));
      }
      if (path === "") return send({ default_branch: "main" });
      if (path === "/pulls") return send(opened ? [pr()] : []);
      if (path === "/pulls/1") return send(pr());
      if (path === "/pulls/1/files")
        return send([{ filename: "price.txt", patch: "-10\n+-1" }]);
      if (path.startsWith("/git/")) return send(objects.read(path));
      return send([]);
    };

    const api = await server(
      t,
      {
        MERGEYARD_FIXTURE_URL: mock.url,
        MERGEYARD_FIXTURE_SCAN_SECONDS: "1",
        MERGEYARD_GITHUB_TOKEN: "reader",
        MERGEYARD_GITHUB_WRITE_TOKEN: "writer",
        MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
        MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
      },
      false,
    );
    const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
      .get("set-cookie")
      .split(";")[0];
    const post = async (path, body, status = 204) => {
      const res = await api.post("/api/v1/" + path, body, cookie);
      const reply = await res.text();
      assert.equal(res.status, status, path + ": " + reply);
      return reply && JSON.parse(reply);
    };
    const snapshot = async () =>
      (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
    const wait = async (what, ready) => {
      const end = Date.now() + 60000;
      for (;;) {
        assert.deepEqual(failures, []);
        const s = await snapshot();
        const value = ready(s);
        if (value) return value;
        assert(
          Date.now() < end,
          what +
            JSON.stringify([
              seen,
              s.problems,
              s.runs.map((r) => [r.step, r.state, r.result]),
            ]),
        );
        await delay(150);
      }
    };

    // A person connects a computer that has its own Git and Claude Code.
    const home = join(dir, "home");
    mkdirSync(home);
    execFileSync("git", [
      "config",
      "--file",
      join(home, ".gitconfig"),
      `url.${repo}.insteadOf`,
      "https://github.com/org/repo.git",
    ]);
    const { code } = await post("computers/invite", {}, 200);
    const program = spawn(
      api.binary,
      ["connect", api.origin, code, "org/repo"],
      {
        env: {
          HOME: home,
          SHELL: "/bin/sh",
          PATH: dirname(installed) + ":/usr/bin:/bin",
          MERGEYARD_WORK: join(dir, "work"),
          MERGEYARD_FIXTURE_URL: mock.url,
        },
        stdio: "ignore",
      },
    );
    t.after(async () => {
      const exit = once(program, "exit");
      if (program.kill()) await exit;
    });
    await wait("connection", (s) => s.server.online.length === 1);

    await post("projects/setup", { name: "Repo", repo: "org/repo" });
    await post("projects/environment", { repo: "org/repo" });
    const prepared = await wait("prepare", (s) =>
      s.runs.find((r) => ["Done", "Blocked"].includes(r.state)),
    );
    assert.equal(prepared.state, "Done", prepared.result);
    assert.match(prepared.result, /project's check passes/);

    await post("agents", {
      version: 0,
      name: "Developer",
      agent: {
        provider: "claude",
        model: "default",
        expertise: "Engineer",
        draftPaths: [],
        fullRepository: true,
      },
    });
    const actor = (await snapshot()).agents[0].id;
    await post("projects/drafts", {
      repo: "org/repo",
      version: 0,
      all: true,
      paths: [],
    });
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      "INSERT INTO push_policy(repo,mode) VALUES('org/repo',2) ON CONFLICT(repo) DO UPDATE SET mode=2",
    ]);
    const steps = [
      { id: "review", agent: "read", name: "Review", actor, no: "fix" },
      {
        id: "fix",
        agent: "write",
        name: "Correct",
        actor,
        instructions: "Correct the finding",
        inputs: ["review"],
        yes: "test",
      },
      {
        id: "test",
        agent: "command",
        name: "Test",
        instructions: "@check",
        yes: "push",
      },
      { id: "push", agent: "proposal", name: "Push", pushToBranch: true },
    ];
    await post("workflows", {
      repo: "org/repo",
      version: 0,
      flow: { entry: "review", steps },
    });
    await post("policy", { repo: "org/repo", watch: true, publish: true });
    await wait("first scan", (s) => s.projects[0].seeded);
    opened = true;

    // The fix is reviewed again as a new commit of the pull request.
    const done = await wait("second review", (s) => {
      const held = s.runs.some((r) => r.state === "Trial ready");
      if (held) void acceptHeld(api, cookie, s.runs).catch(() => {});
      const blocked = s.runs.find((r) => r.state === "Blocked");
      assert(!blocked, blocked?.result);
      return s.runs.find(
        (r) => r.sha && ![first, base].includes(r.sha) && r.state === "Done",
      );
    });
    assert.equal(done.result, "The price is right");
    assert.equal(done.title, "Prices");
    assert.equal(git("show", "feature:price.txt"), "12");
    assert.equal(git("rev-parse", "feature~1"), first);
    assert(writes.includes("PATCH /git/refs/heads/feature"));
    assert(!writes.includes("POST /pulls"));

    // Assistant reads and proposes with MergeYard's tools. A person applies.
    const { reply, preview } = await post(
      "projects/org/repo/assistant",
      { message: "Let the fixer explain its change" },
      200,
    );
    assert.match(reply, /^Review the proposed change/);
    assert.equal((await snapshot()).projects[0].workflow, 1);
    await post("changes/apply", {
      repo: "org/repo",
      id: preview.id,
      acknowledge: true,
    });
    assert.equal((await snapshot()).projects[0].workflow, 2);

    await post("slack/links", {
      repo: "org/repo",
      team: "T10001",
      channel: "C10001",
      requesters: "U10001",
      approvers: "U10002",
      prompt: "Clarify the price",
      enabled: true,
      respond: true,
      join: true,
      code: true,
    });
    await wait("Slack", (s) => s.slack[0]?.state === "Connected");
    await mock.event("events_api", {
      type: "event_callback",
      team_id: "T10001",
      event_id: "ev1",
      event: {
        type: "app_mention",
        channel: "C10001",
        user: "U10001",
        ts: "100.001",
        text: "<@UBOT01> Change the price",
      },
    });
    await wait("answer", () => mock.posted.length === 1);
    assert.equal(
      mock.posted[0].blocks[0].text.text,
      "The price is 10 today. What should it be?",
    );
    // Nothing is left on the computer but the shared copy of the repository.
    const work = join(dir, "work/work");
    await wait("cleanup", () =>
      readdirSync(work).every((d) => readdirSync(join(work, d)).length === 0),
    );
    assert.deepEqual(failures, []);
    t.diagnostic(seen.join(" "));
  },
);
