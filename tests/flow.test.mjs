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
import { gitHttp } from "./git-fixture.mjs";
import { slack } from "./slack-fixture.mjs";

const installed = (process.env.PATH ?? "")
  .split(delimiter)
  .map((dir) => join(dir, "claude"))
  .find((file) => existsSync(file));
const bash = (command) =>
  tool("Bash", { command, description: "Work on the task" });
const mine = (name, input) => tool("mcp__mergeyard__" + name, input);

test(
  "review, fix and push a pull request, ask Assistant and answer in Slack",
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

    let opened = false;
    const failures = [];
    const seen = [];
    // Each kind of agent is known by its instructions. The number of its
    // earlier answers in the conversation says what comes next.
    const agents = [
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
            return bash(
              "echo 12 > price.txt; git commit -qam 'Correct the price' && git push -q origin HEAD:feature; echo pushed=$?",
            );
          },
          (last) => {
            assert.match(last, /pushed=0/);
            return "Set the price to 12.";
          },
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
              blocks: [
                {
                  type: "rich_text",
                  elements: [
                    {
                      type: "rich_text_section",
                      elements: [
                        {
                          type: "text",
                          text: "The price is 10 today. What should it be?",
                        },
                      ],
                    },
                  ],
                },
              ],
            });
          },
          () => "Done",
        ],
      ],
    ];
    const writes = [];
    const pushes = [];
    const access = gitHttp(join(repo, ".git"), pushes);
    const allowed = (contents) => ({ permissions: { contents } });
    const tokens = new Map([
      ["reader", allowed("read")],
      ["writer", allowed("write")],
    ]);
    const mock = await slack(t, (req, res) => access(req, res, { tokens }));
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
      if (req.url === "/user") return send({ id: 7, login: "octo" });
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
        return false;
      }
      if (path === "") return send({ default_branch: "main" });
      if (path === "/pulls") return send(opened ? [pr()] : []);
      if (path === "/pulls/1") return send(pr());
      if (path === "/pulls/1/files")
        return send([{ filename: "price.txt", patch: "-10\n+-1" }]);
      const object = { type: "commit", sha: pr().head.sha };
      if (path === "/git/matching-refs/heads/feature")
        return send([{ ref: "refs/heads/feature", object }]);
      if (path === "/git/ref/heads/main")
        return send({ object: { ...object, sha: base } });
      if (path.startsWith("/commits/")) {
        const email = git("show", "-s", "--format=%ce", path.slice(9));
        return send({ commit: { committer: { email } } });
      }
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

    // A person connects a computer that has its own Git and Claude Code, but no
    // sign-in for GitHub.
    const home = join(dir, "home");
    mkdirSync(home);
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

    await post("agents", {
      version: 0,
      name: "Developer",
      agent: {
        provider: "claude",
        model: "default",
        expertise: "Engineer",
      },
    });
    const actor = (await snapshot()).agents[0].id;
    const steps = [
      { id: "review", type: "read", name: "Review", actor, no: "fix" },
      {
        id: "fix",
        type: "write",
        name: "Correct",
        actor,
        instructions: "Correct the finding",
        inputs: ["review"],
        pushToBranch: true,
        yes: "again",
      },
      { id: "again", type: "read", name: "Check", actor, yes: "test" },
      {
        id: "test",
        type: "command",
        name: "Test",
        instructions: "grep -qx 12 price.txt || exit 10",
      },
    ];
    await post("workflows", {
      repo: "org/repo",
      version: 0,
      flow: { entry: "review", steps },
    });
    await post("policy", { repo: "org/repo", watch: true });
    await wait("first scan", (s) => s.projects[0].seeded);
    opened = true;

    // Claude Code pushes the fix. The next steps check that commit.
    const done = await wait("test of the fix", (s) => {
      const held = s.runs.some((r) => r.state === "Trial ready");
      if (held) void acceptHeld(api, cookie, s.runs).catch(() => {});
      const blocked = s.runs.find((r) => r.state === "Blocked");
      assert(!blocked, blocked?.result);
      return (
        s.runs.some((r) => r.step === "test" && r.state === "Done") && s.runs
      );
    });
    // The pull request named the repository's default branch. The workflow
    // page shows it for work that starts there.
    await wait("default branch", (s) => s.projects[0].branch === "main");
    const tip = git("rev-parse", "feature");
    const by = (step) => done.find((r) => r.step === step);
    assert.equal(by("again").result, "The price is right");
    assert.deepEqual([by("again").sha, by("fix").pushed], [tip, tip]);
    assert.equal(by("test").answer, 1);
    assert.equal(by("review").title, "Prices");
    assert.equal(git("show", "feature:price.txt"), "12");
    assert.equal(git("rev-parse", "feature~1"), first);
    assert.equal(git("log", "-1", "--format=%an", "feature"), "octo");
    // Where each step ran and on which code, for whoever looks into it later.
    const places = execFileSync(
      "sqlite3",
      [
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        "SELECT run||' '||sha||' '||branch FROM run_places",
      ],
      { encoding: "utf8" },
    );
    for (const [step, commit] of [
      ["review", first],
      ["fix", first],
      ["test", tip],
    ])
      assert(
        places.split("\n").includes(`${by(step).id} ${commit} feature`),
        step + "\n" + places,
      );
    // The server wrote nothing to GitHub, and the push started nothing.
    assert.deepEqual(writes, []);
    assert.deepEqual(pushes, ["writer"]);
    await delay(2500);
    assert.equal((await snapshot()).runs.length, done.length);

    // Assistant reads and proposes with MergeYard's tools. A person applies.
    const { reply, preview, thread } = await post(
      "projects/org/repo/assistant",
      { message: "Let the fixer explain its change" },
      200,
    );
    assert.match(reply, /^I prepared the new wording\.\n\nThe change is ready/);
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
      mock.posted[0].blocks[0].elements[0].elements[0].text,
      "The price is 10 today. What should it be?",
    );
    // A conversation keeps its folder for a while, or until somebody ends it.
    await post("projects/org/repo/assistant/stop", { thread }, 200);
    // Nothing is left on the computer but the shared copy of the repository.
    const work = join(dir, "work/work");
    await wait("cleanup", () =>
      readdirSync(work).every((d) => readdirSync(join(work, d)).length === 0),
    );
    assert.deepEqual(failures, []);
    t.diagnostic(seen.join(" "));
  },
);
