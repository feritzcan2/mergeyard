import { server, sse, tool } from "./fixture.mjs";
import { claimProbe, home } from "./probe.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const token = "sk-ant-oat01-" + "fixture_".repeat(12);

// The official Claude Code for Linux with its own tools on a real VM. Only the
// model and GitHub are loopback servers. The first run downloads the program.
test(
  "Claude Code writes code in the VM with its own tools and a separate token",
  { timeout: 900000, skip: process.platform !== "darwin" },
  async (t) => {
    claimProbe(t);
    const dir = mkdtempSync(join(tmpdir(), "mergeyard-claude-"));
    t.after(() => rmSync(dir, { recursive: true }));
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (...args) => execFileSync("git", ["-C", repo, ...args]);
    git("init", "-q", "-b", "feature");
    writeFileSync(join(repo, "price.txt"), "-1\n");
    git("add", "-A");
    git(
      ..."-c user.name=T -c user.email=t@example.invalid commit -qm x".split(
        " ",
      ),
    );
    const sha = git("rev-parse", "HEAD").toString().trim();
    const archive = git("archive", "--prefix=repo/", "--format=tar.gz", sha);

    const failures = [];
    const lan = [];
    let port;
    const bash = (command) =>
      tool("Bash", { command, description: "Work on the task" });
    const done = (text) => ({ type: "text", text });
    // One model turn and the check of the tool result that follows it.
    const plans = {
      1: [
        [
          bash(
            `id -un; pwd; sudo id -un; env | grep -c MERGEYARD; cat price.txt; echo "own=$CLAUDE_CODE_OAUTH_TOKEN"; sudo cat /proc/$PPID/environ | tr "\\0" "\\n" | grep OAUTH`,
          ),
          (text) => {
            assert.match(
              text,
              /^myjob\d+\n\/var\/lib\/mergeyard-jobs\/\d+\/source\nroot\n0\n-1\nown=\nCLAUDE_CODE_OAUTH_TOKEN=sk-/,
            );
            assert.doesNotMatch(text, /host-only|publish-only|model-key/);
          },
        ],
        [
          bash(
            `docker run --rm -v "$PWD:/w" alpine:3.21 cat /w/price.txt; for how in "" sudo; do $how curl -sS -m 4 http://192.168.5.2:${port}/lan-agent || echo blocked; done; sudo docker run --rm --network host alpine:3.21 wget -T 4 -q -O- http://192.168.5.2:${port}/lan-host || echo blocked`,
          ),
          (text) => {
            assert.match(text, /-1/);
            assert.equal(text.match(/^blocked$/gm)?.length, 3, text);
          },
        ],
        [tool("Read", { file_path: "SOURCE/price.txt" })],
        [
          tool("Edit", {
            file_path: "SOURCE/price.txt",
            old_string: "-1",
            new_string: "12",
          }),
          (text) => assert.match(text, /updated/),
        ],
        [
          tool("Write", {
            file_path: "SOURCE/new/leak.txt",
            content: "key " + token + "\n",
          }),
        ],
        [done("First summary")],
        // The same conversation goes on after the application refused.
        [
          bash("rm -r new; sudo touch price.txt; git status --short"),
          (text) => assert.match(text, /^\s*M price\.txt$/),
        ],
        [done("Set the price to 12.")],
      ],
      2: [[done("Nothing to change.")]],
      3: [[bash("sleep 900")]],
      4: [
        [
          bash(
            "pgrep -fc '[s]leep 900'; sudo ls /etc/sudoers.d | grep -c mergeyard; getent passwd | grep -c myjob; printf 'sk-ant-%s' oat01-fix | sudo grep -rlFf - /var/lib/mergeyard-jobs /var/log | wc -l",
          ),
          (text) => assert.match(text, /^0\n1\n1\n0$/),
        ],
        [done("Clean.")],
      ],
    };
    let source;
    const seen = {};
    const mock = createServer(async (req, res) => {
      const send = (data) => res.end(JSON.stringify(data));
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (req.url.startsWith("/lan-")) {
        lan.push(req.url);
        return res.end("reached");
      }
      if (req.url.startsWith("/v1/messages") && req.method === "POST") {
        const body = JSON.parse(raw);
        const all = JSON.stringify(body.messages);
        const n = Number(all.match(/\\"number\\":(\d+)/)?.[1]);
        // Side requests, for example a title, are not part of the work.
        if (!body.tools?.some((x) => x.name === "Bash") || !n)
          return sse(res, [{ type: "text", text: "ok" }], "end_turn");
        try {
          assert.equal(req.headers.authorization, "Bearer " + token);
          assert.equal(req.headers["x-api-key"], undefined);
          const turn = (seen[n] = (seen[n] ?? -1) + 1);
          const plan = plans[n];
          if (!turn) {
            assert.match(JSON.stringify(body.system), /Task: Fix the price/);
            assert(!/"dontAsk"|submit_change/.test(raw));
          }
          source ??= raw.match(/\/var\/lib\/mergeyard-jobs\/\d+\/source/)[0];
          const before = plan[turn - 1];
          const result = body.messages
            .flatMap((m) => m.content)
            .find((p) => p?.tool_use_id && p.tool_use_id === before?.[0].id);
          if (before?.[0].type === "tool_use") {
            const text = [result.content]
              .flat()
              .map((p) => p.text ?? p)
              .join("");
            assert(!result.is_error, text);
            before[1]?.(text);
          }
          if (n === 1 && turn === 6) assert.match(all, /contains the access/);
          const next = JSON.parse(
            JSON.stringify(plan[turn][0]).replaceAll("SOURCE", source),
          );
          return sse(
            res,
            [next],
            next.type === "text" ? "end_turn" : "tool_use",
          );
        } catch (e) {
          failures.push(`PR ${n}, turn ${seen[n]}: ${e.message}`);
          res.writeHead(400);
          return send({
            type: "error",
            error: { type: "invalid_request_error", message: "stop" },
          });
        }
      }
      const path = req.url.replace("/repos/org/repo", "");
      if (path.startsWith("/tarball/")) return res.end(archive);
      if (/^\/pulls\/\d+\/files/.test(path))
        return send([{ filename: "price.txt", patch: "+-1" }]);
      if (/^\/pulls\/\d+$/.test(path))
        return send({
          number: Number(path.split("/")[2]),
          title: "Prices",
          body: "",
          state: "open",
          draft: false,
          user: { login: "alice" },
          changed_files: 1,
          base: { sha: "b".repeat(40), ref: "main" },
          head: { sha, ref: "feature", repo: { full_name: "org/repo" } },
        });
      if (path.startsWith("/pulls?")) return send([]);
      res.writeHead(404).end("{}");
    });
    await new Promise((r) => mock.listen(0, "127.0.0.1", r));
    port = mock.address().port;
    // The commands above were written before the port was known.
    plans[1][1][0].input.command = plans[1][1][0].input.command.replaceAll(
      "undefined",
      port,
    );
    t.after(() => {
      mock.closeAllConnections();
      mock.close();
    });
    const api = await server(t, {
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + port,
      MERGEYARD_TEST_LIMA_HOME: home,
      MERGEYARD_GITHUB_TOKEN: "host-only",
      MERGEYARD_GITHUB_WRITE_TOKEN: "publish-only",
      MERGEYARD_ANTHROPIC_KEY: "model-key",
      MERGEYARD_CLAUDE_TOKEN: token,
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
    const wait = async (what, ready, seconds = 60) => {
      const end = Date.now() + seconds * 1000;
      for (;;) {
        assert.deepEqual(failures, []);
        const s = await get("snapshot");
        const value = await ready(s.runs, s);
        if (value) return value;
        assert(
          Date.now() < end && !s.runs.some((r) => r.state === "Blocked"),
          `Stopped: ${what}\n` +
            JSON.stringify(s.runs.map((r) => [r.number, r.state, r.result])),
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
        provider: "claude",
        model: "opus",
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
    });
    await post("workflows", {
      repo: "org/repo",
      version: 0,
      flow: {
        entry: "fix",
        steps: [
          {
            id: "fix",
            agent: "write",
            name: "Fix",
            actor,
            instructions: "Fix the price",
          },
        ],
      },
    });
    const start = (number) =>
      post(
        "step-trials",
        {
          key: crypto.randomUUID(),
          repo: "org/repo",
          number,
          version: 1,
          step: "fix",
          approve: true,
        },
        200,
      );
    const finished = (n) =>
      wait("PR " + n, (runs) =>
        runs.find((r) => r.number === n && r.state === "Done"),
      );
    await start(1);
    const first = await finished(1);
    assert.match(first.result, /Set the price to 12\./);
    assert.equal(first.answer, 1);
    // Eight replies in two rounds of one session, each counted once.
    assert.match(first.result, /Model tokens: 120\./);
    const db = (sql) =>
      execFileSync("sqlite3", [
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        "-cmd",
        ".timeout 2000",
        sql,
      ]).toString();
    const [edit] = JSON.parse(
      db("SELECT body FROM drafts WHERE run=" + first.id),
    );
    assert.equal(edit.path, "price.txt");
    assert.equal(Buffer.from(edit.content, "base64").toString(), "12\n");
    // The work is visible. The token is not, although a command printed it.
    const activity = await get("runs/" + first.id + "/activity");
    assert(activity.some((a) => a.kind === "tool" && a.title.startsWith("Ed")));
    assert(activity.some((a) => a.body?.includes("[token]")));
    assert(!db(".dump").includes(token));
    assert.deepEqual(lan, []);

    await start(2);
    const second = await finished(2);
    assert.equal(second.answer, 0);

    // Stopping the job ends Claude Code and everything it was allowed to do.
    await start(3);
    const third = await wait("sleep", async (runs) => {
      const run = runs.find((r) => r.number === 3);
      return seen[3] === 0 && /command 1/.test(run?.result) && run;
    });
    await delay(1500);
    await post("runs/" + third.id + "/cancel", {});
    await wait("stop", (runs) =>
      runs.find((r) => r.id === third.id && r.state === "Cancelled"),
    );
    // The next job sees only itself on the machine.
    await start(4);
    await finished(4);
    await wait("clean stop", (_, s) => s.projects[0].runner === "Stopped");
  },
);
