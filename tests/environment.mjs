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
const bin = "/usr/local/bin/mergeyard-probe-";
const install = (name) =>
  `printf '#!/bin/sh\\necho ${name} works\\n' >${bin}${name}; chmod 755 ${bin}${name}`;
const check = `for name in $(cat tools.txt); do mergeyard-probe-$name; done; test "$(cat price.txt)" = 12 || exit 10`;

// The official Claude Code on a real VM. Only the model and GitHub are
// loopback servers. The project needs tools that the machine does not have.
test(
  "Claude Code prepares a project's machine, proves it and repairs it later",
  { timeout: 900000, skip: process.platform !== "darwin" },
  async (t) => {
    claimProbe(t);
    const dir = mkdtempSync(join(tmpdir(), "mergeyard-environment-"));
    t.after(() => rmSync(dir, { recursive: true }));
    const git = (...args) => execFileSync("git", ["-C", dir, ...args]);
    git("init", "-q", "-b", "main");
    const commit = (tools, price) => {
      writeFileSync(join(dir, "tools.txt"), tools + "\n");
      writeFileSync(join(dir, "price.txt"), price + "\n");
      git("add", "-A");
      git(
        ..."-c user.name=T -c user.email=t@example.invalid commit -qm x".split(
          " ",
        ),
      );
      const sha = git("rev-parse", "HEAD").toString().trim();
      archives[sha] = git("archive", "--prefix=r/", "--format=tar.gz", sha);
      return sha;
    };
    const archives = {};
    const main = commit("widget", 12);
    const heads = {
      1: main,
      2: commit("widget", 13),
      3: commit("widget gadget", 12),
      4: commit("widget nowhere", 12),
      5: main,
    };

    const failures = [];
    const bash = (command) =>
      tool("Bash", { command, description: "Work on the machine" });
    const say = (text) => ({ type: "text", text });
    const write = (file, text) =>
      `printf '%s' '${Buffer.from(text).toString("base64")}' | base64 -d >~/environment/${file}`;
    // One answer of the model and what the next request must contain.
    const plans = {
      prepare: [
        [
          bash(
            `sudo rm -f ${bin}*; ls ~/environment; sudo -u nobody mktemp >/dev/null && sudo id -un; cat tools.txt; ${write("setup.sh", "echo broken-setup; exit 3")}; ${write("test.sh", check)}`,
          ),
          /setup\.sh.*test\.sh.*root.*widget/s,
        ],
        [say("First try"), /setup\.sh does not work.*broken-setup/s],
        [bash(write("setup.sh", "id -un; echo no tool"))],
        [
          say("Second try"),
          /check stopped with status 127.*mergeyard-probe-widget/s,
        ],
        [bash(write("setup.sh", install("widget")))],
        [say("The project needs widget.")],
      ],
      repair: [
        [
          bash(
            `cat ~/environment/setup.sh; echo '${install("gadget").replaceAll("'", `'\\''`)}' >>~/environment/setup.sh; echo 'exit 0' >~/environment/test.sh`,
          ),
          /mergeyard-probe-widget/,
        ],
        [say("Added gadget.")],
      ],
      giveUp: [[say("The code asks for a tool that does not exist.")]],
    };
    const seen = {};
    const mock = createServer(async (req, res) => {
      const send = (data) => res.end(JSON.stringify(data));
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (req.url.startsWith("/v1/messages") && req.method === "POST") {
        const body = JSON.parse(raw);
        const system = JSON.stringify(body.system ?? "");
        const all = JSON.stringify(body.messages);
        const kind = system.includes("You prepare a private Linux machine")
          ? "prepare"
          : !system.includes("A check of this project stopped")
            ? null
            : all.includes("probe-nowhere")
              ? "giveUp"
              : "repair";
        // Side requests, for example a title, are not part of the work.
        if (!kind || !body.tools?.some((x) => x.name === "Bash"))
          return sse(res, [say("ok")], "end_turn");
        try {
          assert.equal(req.headers.authorization, "Bearer " + token);
          const turn = (seen[kind] = (seen[kind] ?? -1) + 1);
          const expected = plans[kind][turn - 1]?.[1];
          if (expected)
            assert.match(JSON.stringify(body.messages.slice(-2)), expected);
          const next = plans[kind][turn][0];
          return sse(
            res,
            [next],
            next.type === "text" ? "end_turn" : "tool_use",
          );
        } catch (e) {
          failures.push(`${kind}, turn ${seen[kind]}: ${e.message}`);
          res.writeHead(400);
          return send({
            type: "error",
            error: { type: "invalid_request_error", message: "stop" },
          });
        }
      }
      const path = req.url.replace("/repos/org/repo", "");
      if (path === "") return send({ default_branch: "main" });
      if (path === "/git/ref/heads/main")
        return send({ object: { sha: main } });
      const archive = archives[path.split("/")[2]];
      if (path.startsWith("/tarball/") && archive) return res.end(archive);
      if (/^\/pulls\/\d+$/.test(path)) {
        const number = Number(path.split("/")[2]);
        return send({
          number,
          title: "Prices",
          body: "",
          state: "open",
          draft: false,
          user: { login: "alice" },
          changed_files: 1,
          base: { sha: "b".repeat(40), ref: "main" },
          head: {
            sha: heads[number],
            ref: "feature-" + number,
            repo: { full_name: "org/repo" },
          },
        });
      }
      if (path.startsWith("/pulls?")) return send([]);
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
    const db = (sql) =>
      execFileSync("sqlite3", [
        api.options.env.MERGEYARD_HOME + "/mergeyard.db",
        "-cmd",
        ".timeout 2000",
        sql,
      ])
        .toString()
        .trim();
    const finished = async (number, state = "Done") => {
      const end = Date.now() + 240000;
      for (;;) {
        assert.deepEqual(failures, []);
        const { runs } = await get("snapshot");
        const run = runs.find((r) => r.number === number);
        if (run?.state === state) return run;
        assert(
          Date.now() < end && !["Done", "Blocked"].includes(run?.state),
          JSON.stringify(runs.map((r) => [r.number, r.state, r.result])),
        );
        await delay(300);
      }
    };
    const prepare = (status) =>
      post("projects/environment", { repo: "org/repo", note: "hint" }, status);

    db("INSERT INTO projects(repo) VALUES('org/repo')");
    await prepare(409);
    db("INSERT INTO runners VALUES('org/repo','probe','Stopped')");
    await post("workflows", {
      repo: "org/repo",
      version: 0,
      flow: {
        entry: "test",
        steps: [
          {
            id: "test",
            agent: "command",
            name: "Test",
            instructions: "@check",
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
          step: "test",
          approve: true,
        },
        200,
      );

    // Two scripts that do not work are refused before the third is kept.
    await prepare();
    await prepare(409);
    const first = await finished(0);
    assert.equal(first.agent, "prepare");
    assert.match(first.result, /needs widget.*check passes.*widget works/s);
    const saved = JSON.parse((await get("snapshot")).projects[0].environment);
    assert.equal(saved.setup, install("widget"));
    assert.equal(saved.test, check);
    const activity = await get("runs/" + first.id + "/activity");
    assert(activity.some((a) => a.title.includes("test.sh")));

    // The saved check judges the code without the agent.
    await start(1);
    assert.equal((await finished(1)).answer, 1);
    await start(2);
    assert.equal((await finished(2)).answer, 0);
    assert.equal(seen.repair, undefined);

    // A missing tool is added and the same check decides again.
    await start(3);
    const third = await finished(3);
    assert.equal(third.answer, 1);
    assert.match(
      third.result,
      /setup was corrected.*Added gadget.*gadget works/s,
    );
    assert.match(db("SELECT setup FROM environments"), /probe-gadget/);
    // Work on a pull request never changes how it is judged.
    assert.equal(db("SELECT test FROM environments"), check);

    // The code is the cause, so nothing is saved and the run says why.
    const version = db("SELECT version FROM environments");
    await start(4);
    const fourth = await finished(4, "Blocked");
    assert.match(fourth.result, /status 127.*does not exist/s);
    assert.equal(db("SELECT version FROM environments"), version);

    // A new machine gets the setup before its first check. This also removes
    // the tools from the test machine.
    db(
      `UPDATE environments SET vm='old',setup='rm -f ${bin}*; echo clean',test='! ls ${bin}*'`,
    );
    await start(5);
    assert.equal((await finished(5)).answer, 1);
    assert.equal(db("SELECT vm,applied=version FROM environments"), "probe|1");
    assert(!db(".dump").includes(token));
  },
);
