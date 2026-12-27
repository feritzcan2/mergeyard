import { acceptHeld, server, sse, tool } from "./fixture.mjs";
import { gitObjects } from "./git-fixture.mjs";
import { claimProbe, home } from "./probe.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// Review, fix, failed test, second fix, push and a new review on a real VM.
// The model and GitHub are loopback servers over a real local repository.
test(
  "review findings are fixed on the pull request branch until the review passes",
  { timeout: 900000 },
  async (t) => {
    claimProbe(t);
    const dir = mkdtempSync(join(tmpdir(), "mergeyard-fixer-"));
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
    writeFileSync(join(repo, "origin.txt"), "main\n");
    writeFileSync(join(repo, "price.txt"), "10\n");
    line("add", "-A");
    line("commit", "-qm", "main");
    const main = line("rev-parse", "HEAD");
    line("checkout", "-qb", "feature");
    writeFileSync(join(repo, "origin.txt"), "feature\n");
    writeFileSync(join(repo, "price.txt"), "-1\n");
    line("commit", "-qam", "feature");
    const sha = line("rev-parse", "HEAD");
    const head = () => line("rev-parse", "refs/heads/feature");

    const failures = [];
    const contexts = [];
    const pushes = [];
    let reviews = 0;
    let open = false;
    let plan;
    const objects = gitObjects(repo);
    const run = (command) => tool("run_command", { command });
    const submit = tool("submit_change", { summary: "Done", changed: true });
    const mock = createServer(async (req, res) => {
      const send = (data) => res.end(JSON.stringify(data));
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (req.url.startsWith("/v1/models/"))
        return send({ type: "model", id: "fixture" });
      if (req.url === "/v1/messages") {
        const { messages, stream } = JSON.parse(raw);
        if (!stream) {
          reviews++;
          const answer = head() !== sha;
          const report = answer ? "Looks right." : "FINDING-A negative price";
          return send({
            content: [
              { type: "text", text: JSON.stringify({ answer, report }) },
            ],
            stop_reason: "end_turn",
          });
        }
        const turn = messages.filter((m) => m.role === "assistant").length;
        if (!turn) {
          contexts.push(JSON.parse(messages[0].content[0].text));
          plan = [
            [run("cat origin.txt price.txt")],
            // The first attempt is wrong on purpose.
            [run(`echo ${contexts.length === 1 ? 0 : 12} > price.txt`)],
            [submit],
          ];
        } else if (turn === 1)
          contexts.at(-1).seen = messages.at(-1).content[0].content;
        if (!plan[turn]) {
          failures.push("Unexpected turn: " + JSON.stringify(messages.at(-1)));
          return res.writeHead(400).end("{}");
        }
        return sse(res, [{ type: "text", text: "Working" }, ...plan[turn]]);
      }
      const path = req.url.replace("/repos/org/repo", "");
      if (path.startsWith("/tarball/"))
        return res.end(
          git(
            "archive",
            "--prefix=repo/",
            "--format=tar.gz",
            path.split("/")[2],
          ),
        );
      const pull = () => ({
        number: 1,
        title: "Prices",
        body: "",
        state: "open",
        draft: false,
        user: { login: "alice" },
        changed_files: 1,
        base: { sha: main, ref: "main", repo: { default_branch: "main" } },
        head: { sha: head(), ref: "feature", repo: { full_name: "org/repo" } },
      });
      if (path.startsWith("/pulls?state=open"))
        return send(open ? [pull()] : []);
      if (path.startsWith("/pulls/1/files"))
        return send([{ filename: "price.txt", patch: "-10\n+-1" }]);
      if (path === "/pulls/1") return send(pull());
      if (req.method === "PATCH") {
        assert.equal(path, "/git/refs/heads/feature");
        const body = JSON.parse(raw);
        pushes.push(body);
        line("merge-base", "--is-ancestor", head(), body.sha);
        line("update-ref", "refs/heads/feature", body.sha);
        return send({});
      }
      const found =
        req.method === "POST"
          ? objects.write(path, JSON.parse(raw))
          : objects.read(path);
      if (found) return send(found);
      failures.push(req.method + " " + path);
      res.writeHead(404).end("{}");
    });
    await new Promise((r) => mock.listen(0, "127.0.0.1", r));
    t.after(() => {
      mock.closeAllConnections();
      mock.close();
    });
    const api = await server(t, {
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
      MERGEYARD_TEST_LIMA_HOME: home,
      MERGEYARD_GITHUB_TOKEN: "host-only",
      MERGEYARD_GITHUB_WRITE_TOKEN: "publish-only",
      MERGEYARD_ANTHROPIC_KEY: "model-key",
      MERGEYARD_MODEL: "fixture",
    });
    const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
      .get("set-cookie")
      .split(";")[0];
    const get = async (path) =>
      (
        await fetch(api.origin + "/api/v1/" + path, { headers: { cookie } })
      ).json();
    const post = async (path, body, status = 204) => {
      const res = await api.post("/api/v1/" + path, body, cookie);
      assert.equal(res.status, status, path + ": " + (await res.text()));
    };
    const wait = async (what, ready, seconds = 240) => {
      const end = Date.now() + seconds * 1000;
      for (;;) {
        assert.deepEqual(failures, []);
        const s = await get("snapshot");
        await acceptHeld(api, cookie, s.runs);
        const value = ready(s.runs, s);
        if (value) return value;
        assert(
          Date.now() < end && !s.runs.some((r) => r.state === "Blocked"),
          `Stopped: ${what}\n` +
            JSON.stringify(
              s.runs.map((r) => [r.id, r.step, r.state, r.result]),
            ),
        );
        await delay(300);
      }
    };
    execFileSync("sqlite3", [
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      ".timeout 2000",
      "INSERT INTO projects(repo) VALUES('org/repo'); INSERT INTO runners VALUES('org/repo','probe','Stopped');",
    ]);
    await post("agents", {
      version: 0,
      name: "Developer",
      agent: {
        model: "fixture",
        expertise: "Engineer",
        draftPaths: [],
        fullRepository: true,
      },
    });
    const actor = (await get("snapshot")).agents[0].id;
    await post("projects/drafts", {
      repo: "org/repo",
      version: 0,
      all: true,
      paths: [],
      branchPush: "auto",
    });
    const fix = {
      id: "fix",
      agent: "write",
      name: "Fix",
      actor,
      instructions: "Fix the findings",
      yes: "verify",
    };
    const steps = [
      {
        id: "review",
        agent: "read",
        name: "Review",
        actor,
        instructions: "Review",
        no: "fix",
      },
      fix,
      {
        id: "verify",
        agent: "command",
        name: "Verify",
        // Also the first run of a command can download its tools.
        instructions:
          'curl -fsS -m 30 --retry 2 -o /dev/null https://nodejs.org/dist/index.json || exit 3; echo "price is $(cat price.txt)"; test "$(cat price.txt)" -gt 0 || exit 10',
        yes: "push",
        retry: { target: "fix", limit: 2 },
      },
      { id: "push", agent: "proposal", name: "Push", pushToBranch: true },
    ];
    await post("workflows", {
      repo: "org/repo",
      version: 0,
      flow: { entry: "review", steps },
    });
    await post("policy", { repo: "org/repo", watch: true, publish: true });
    await wait("first poll", (_, s) => s.projects[0].seeded);
    open = true;
    await wait("second review", (runs) =>
      runs.find(
        (r) => r.sha !== sha && r.step === "review" && r.state === "Done",
      ),
    );
    const { runs } = await get("snapshot");
    const path = runs
      .toSorted((a, b) => a.id - b.id)
      .map((r) => r.step + "/" + r.answer);
    assert.deepEqual(path, [
      "review/0",
      "fix/1",
      "verify/0",
      "fix/1",
      "verify/1",
      "push/null",
      "review/1",
    ]);
    assert.deepEqual(pushes, [{ sha: head(), force: false }]);
    assert.equal(line("rev-parse", head() + "^"), sha);
    assert.equal(git("show", head() + ":price.txt").toString(), "12\n");
    assert.equal(reviews, 2);
    // Each attempt learned why it was needed.
    assert.match(
      JSON.stringify(contexts[0].untrustedStepOutputs),
      /FINDING-A negative price/,
    );
    assert.match(
      JSON.stringify(contexts[1].untrustedStepOutputs),
      /price is 0/,
    );
    assert.match(contexts[1].seen, /feature\n0\n/);

    // The same kind of step, started from the pull request's target branch.
    await post("policy", { repo: "org/repo", watch: false, publish: false });
    await post("workflows", {
      repo: "org/repo",
      version: 1,
      flow: {
        entry: "fix",
        steps: [{ ...fix, yes: null, startFrom: "@target" }],
      },
    });
    await post(
      "step-trials",
      {
        key: crypto.randomUUID(),
        repo: "org/repo",
        number: 1,
        version: 2,
        step: "fix",
        approve: true,
      },
      200,
    );
    await wait("step from main", (all) =>
      all.find((r) => r.version === 2 && r.state === "Done"),
    );
    assert.equal(contexts[2].pullRequest.startedFrom, "main");
    assert.match(contexts[2].seen, /main\n10\n/);
    await wait("clean stop", (_, s) => s.projects[0].runner === "Stopped");
  },
);
