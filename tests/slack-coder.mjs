import { gitObjects } from "./git-fixture.mjs";
import { acceptHeld, sse, tool } from "./fixture.mjs";
import { claimProbe, home } from "./probe.mjs";
import { channel, workspace } from "./slack-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// A request in Slack, its approval, code, a failed test, a second attempt, a
// review and a draft PR on a real VM. Slack, the model and GitHub are loopback
// servers over a real local repository.
test(
  "an approved Slack request is built, tested and opened as a draft PR",
  { timeout: 900000 },
  async (t) => {
    claimProbe(t);
    const dir = mkdtempSync(join(tmpdir(), "mergeyard-slack-coder-"));
    t.after(() => rmSync(dir, { recursive: true }));
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (...args) =>
      execFileSync("git", ["-C", repo, ...args], { maxBuffer: 64 << 20 });
    const line = (...args) =>
      git(...args)
        .toString()
        .trim();
    line("init", "-q", "-b", "main");
    line("config", "user.name", "Test");
    line("config", "user.email", "test@example.invalid");
    line("config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "price.txt"), "10\n");
    line("add", "-A");
    line("commit", "-qm", "main");
    const started = line("rev-parse", "HEAD");

    const failures = [];
    const contexts = [];
    const reviews = [];
    const pulls = [];
    const objects = gitObjects(repo);
    const run = (command) => tool("run_command", { command });
    const submit = tool("submit_change", { summary: "Done", changed: true });
    let plan;
    const f = await workspace(t, {
      MERGEYARD_TEST_LIMA_HOME: home,
      MERGEYARD_GITHUB_WRITE_TOKEN: "publish-only",
      MERGEYARD_MODEL: "fixture",
    });
    const { mock, api, call, snap, apply, propose, say, press } = f;
    mock.answer = { kind: "definition", text: "The price becomes 12." };
    // Answers GitHub and the coding agent before the Slack stand-in does.
    mock.other = (req, res, raw) => {
      const send = (data) => {
        res.end(JSON.stringify(data));
        return true;
      };
      if (req.url === "/v1/messages") {
        const { messages, stream } = JSON.parse(raw);
        if (!stream) {
          if (!JSON.stringify(messages).includes("slackRequest")) return false;
          reviews.push(JSON.parse(messages[0].content));
          return send({
            content: [
              {
                type: "text",
                text: JSON.stringify({ answer: true, report: "As defined." }),
              },
            ],
            stop_reason: "end_turn",
          });
        }
        const turn = messages.filter((m) => m.role === "assistant").length;
        if (!turn) {
          contexts.push(JSON.parse(messages[0].content[0].text));
          // The default branch moves on while the agent works.
          if (contexts.length === 1)
            line("commit", "-q", "--allow-empty", "-m", "moved");
          plan = [
            [run("cat price.txt; git log --oneline | wc -l")],
            // The first attempt is wrong on purpose.
            [run(`echo ${contexts.length === 1 ? 0 : 12} > price.txt`)],
            [submit],
          ];
        } else if (turn === 1)
          contexts.at(-1).seen = messages.at(-1).content[0].content;
        if (!plan[turn]) {
          failures.push("Unexpected turn: " + JSON.stringify(messages.at(-1)));
          res.writeHead(400).end("{}");
          return true;
        }
        sse(res, [{ type: "text", text: "Working" }, ...plan[turn]]);
        return true;
      }
      if (!req.url.startsWith("/repos/org/repo")) return false;
      const path = decodeURIComponent(req.url.replace("/repos/org/repo", ""));
      if (!path) return send({ default_branch: "main" });
      if (path.startsWith("/tarball/")) {
        res.end(
          git(
            "archive",
            "--prefix=repo/",
            "--format=tar.gz",
            path.split("/")[2],
          ),
        );
        return true;
      }
      if (path.startsWith("/pulls?")) return send([]);
      if (path === "/pulls" && raw) {
        const body = JSON.parse(raw);
        pulls.push(body);
        return send({
          number: 5,
          body: body.body,
          head: {
            ref: body.head,
            sha: line("rev-parse", "refs/heads/" + body.head),
            repo: { full_name: "org/repo" },
          },
          base: { ref: body.base },
        });
      }
      let found;
      try {
        found =
          req.method === "POST"
            ? objects.write(path, JSON.parse(raw))
            : objects.read(path);
      } catch {
        // A branch that does not exist yet.
      }
      if (found) return send(found);
      if (!path.startsWith("/git/ref/")) failures.push(req.method + " " + path);
      res.writeHead(404).end("{}");
      return true;
    };
    const wait = async (what, ready, seconds = 240) => {
      const end = Date.now() + seconds * 1000;
      for (;;) {
        assert.deepEqual(failures, []);
        const s = await snap();
        await acceptHeld(api, f.cookie, s.runs);
        const value = ready(s);
        if (value) return value;
        assert(
          Date.now() < end && !s.runs.some((r) => r.state === "Blocked"),
          `Stopped: ${what}\n` +
            JSON.stringify([
              s.runs.map((r) => [r.id, r.step, r.state, r.result]),
              s.problems,
              s.requests,
            ]),
        );
        await delay(300);
      }
    };
    execFileSync("sqlite3", [
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      ".timeout 2000",
      "INSERT INTO runners VALUES('org/repo','probe','Stopped');",
    ]);
    await call("agents", {
      version: 0,
      name: "Developer",
      agent: {
        model: "fixture",
        expertise: "Engineer",
        draftPaths: [],
        fullRepository: true,
      },
    });
    await call("projects/drafts", {
      repo: "org/repo",
      version: 0,
      all: true,
      paths: [],
      branchPush: "off",
      autoPublish: true,
    });
    await apply(
      await propose(
        channel({
          channel: "billing",
          ask: { add: ["ada"] },
          approve: { add: ["alan"] },
          reply: true,
        }),
      ),
    );
    const add = (after, step) => ({
      kind: "addStep",
      after,
      branch: "yes",
      step,
    });
    await apply(
      await propose(
        add("Approve", {
          id: "code",
          name: "Write code",
          agent: "write",
          actor: "@only",
          instructions: "Build it",
        }),
        add("Write code", {
          id: "check",
          name: "Check",
          agent: "read",
          actor: "@only",
          instructions: "Is it what the definition says?",
        }),
        add("Check", {
          id: "test",
          name: "Test",
          agent: "command",
          instructions:
            'echo "price is $(cat price.txt)"; test "$(cat price.txt)" -gt 0 || exit 10',
        }),
        add("Test", { id: "pr", name: "Open PR", agent: "proposal" }),
        {
          kind: "step",
          name: "Test",
          fields: { retry: { target: "Write code", limit: 2 } },
        },
      ),
    );
    await call("policy", { repo: "org/repo", watch: true, publish: true });
    await wait(
      "first poll",
      (s) => s.projects.find((p) => p.repo === "org/repo").seeded,
    );
    await say("100.001", "Raise the price");
    await wait("definition", () => mock.posted.length > 0);
    await press(mock.posted[0], "Approve");
    const pull = await wait("draft PR", (s) => s.requests[0].pull);
    assert.equal(pull, 5);
    const { runs } = await snap();
    assert.deepEqual(
      runs
        .toSorted((a, b) => a.id - b.id)
        .map((r) => [r.step + "/" + r.answer, r.sha]),
      [
        "code/1",
        "check/1",
        "test/0",
        "code/1",
        "check/1",
        "test/1",
        "pr/null",
      ].map((step) => [step, started]),
    );
    // Every attempt knew the definition.
    for (const context of contexts) {
      assert.deepEqual(
        [context.slackRequest.definition, context.slackRequest.startedFrom],
        ["The price becomes 12.", "main"],
      );
    }
    // Both saw the one commit of the start. The second continued the first.
    assert.deepEqual(
      contexts.map((c) => c.seen.trim().split(/\s+/)),
      [
        ["10", "1"],
        ["0", "1"],
      ],
    );
    assert.match(
      JSON.stringify(contexts[1].untrustedStepOutputs),
      /price is 0/,
    );
    const [change] = reviews.at(-1).slackRequest.changes;
    assert.deepEqual([change.path, change.after], ["price.txt", "12"]);
    const [{ head, base, draft, title }] = pulls;
    assert.deepEqual(
      [base, draft, title, pulls.length],
      ["main", true, "Raise the price", 1],
    );
    assert.equal(line("rev-parse", head + "^"), started);
    assert.equal(git("show", head + ":price.txt").toString(), "12\n");
    assert.notEqual(line("rev-parse", "main"), started);
    for (let i = 0; i < 100; i++) {
      if (mock.posted.at(-1).text.startsWith("Draft PR #5")) break;
      await delay(100);
    }
    assert.match(mock.posted.at(-1).text, /^Draft PR #5 is open for review/);
    await wait(
      "clean stop",
      (s) => s.projects.find((p) => p.repo === "org/repo").runner === "Stopped",
    );
  },
);
