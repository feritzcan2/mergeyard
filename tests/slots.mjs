import { server } from "./fixture.mjs";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";

// Run separately after tests/runner.mjs. Never use a user's Lima home.
test(
  "P16–P19 — real guest isolation, measured capacity, exclusivity and recovery",
  { timeout: 300000 },
  async (t) => {
    const home = resolve("target/lima");
    const lima = (...args) =>
      execFileSync("limactl", args, {
        env: { ...process.env, LIMA_HOME: home },
        timeout: 60000,
        encoding: "utf8",
      }).trim();
    const status = () => lima("list", "--format", "{{.Status}}", "probe");
    assert.equal(status(), "Stopped");
    t.after(() => {
      if (status() === "Running") lima("stop", "probe");
    });
    const units = () =>
      Number(
        lima(
          "shell",
          "--workdir",
          "/",
          "probe",
          "bash",
          "-ec",
          "cd /sys/fs/cgroup/mergeyardjobs.slice && read -r quota period <cpu.max && test $quota -eq $((3*period)) && find . -name 'mergeyard-*.service' | wc -l",
        ),
      );
    const running = (r) =>
      r.state === "Preparing" &&
      r.memory > 0 &&
      r.result === "Running configured command";
    const repo = "org/slots";
    const archive = execFileSync("/usr/bin/tar", [
      "-czf",
      "-",
      "guest/test.sh",
    ]);
    let writes = 0;
    const mock = createServer((req, res) => {
      if (req.method !== "GET") writes++;
      if (req.url.includes("tarball")) return res.end(archive);
      res.end(
        JSON.stringify({
          title: "Fixture",
          state: "open",
          draft: false,
          head: { sha: "a".repeat(40), repo: { full_name: repo } },
          base: { sha: "b".repeat(40) },
        }),
      );
    });
    await new Promise((r) => mock.listen(0, "127.0.0.1", r));
    t.after(() => mock.close());
    let api = await server(t, {
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
      MERGEYARD_TEST_LIMA_HOME: home,
      MERGEYARD_GITHUB_TOKEN: "host-only",
    });
    const pair = async () =>
      (await api.post("/api/v1/pair", { code: api.code })).headers
        .get("set-cookie")
        .split(";")[0];
    let cookie = await pair();
    const post = async (path, data) => {
      const res = await api.post("/api/v1/" + path, data, cookie);
      assert(res.ok, path + " HTTP " + res.status);
      if (res.status === 200) return (await res.json()).id;
    };
    const wait = async (match) => {
      let s;
      for (let i = 0; i < 350; i++) {
        s = await (
          await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
        ).json();
        if (match(s)) return s;
        if (s.runs.some((r) => r.state === "Blocked"))
          assert.fail(JSON.stringify(s.problems));
        await delay(200);
      }
      assert.fail(JSON.stringify(s.runs));
    };
    await post("projects", { repo });
    execFileSync("sqlite3", [
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      "INSERT INTO runners VALUES('org/slots','probe','Stopped');",
    ]);
    const script = `set -eu
test ! -e /tmp/other-run
test ! -e "$HOME/.nuget/packages/dirty"
test ! -w /var/run/docker.sock
test ! -w /opt/mergeyard/dotnet
test -z "$(printenv MERGEYARD_GITHUB_TOKEN || true)"
mkdir -p "$HOME/.nuget/packages"
touch "$HOME/.nuget/packages/dirty"
git init -q
id -u >/tmp/other-run
printf 'uid=%s work=%s\\n' "$(id -u)" "$PWD"
sleep 6
test "$(cat /tmp/other-run)" = "$(id -u)"
test -d .git`;
    const step = (id, instructions, yes, exclusive = false) => ({
      id,
      name: id,
      agent: "command",
      instructions,
      yes,
      exclusive,
    });
    await post("workflows", {
      repo,
      version: 0,
      flow: {
        entry: "plain",
        steps: [
          step("plain", script, "fixed"),
          step(
            "fixed",
            "python3 -c 'import socket,time; s=socket.socket(); s.bind((\"127.0.0.1\",17777)); time.sleep(2)'",
            "heavy",
            true,
          ),
          step(
            "heavy",
            "python3 -c 'import time; data = bytearray(1450 * 1024 * 1024); time.sleep(5)'",
          ),
        ],
      },
    });
    const trial = (step, number) =>
      post("step-trials", {
        repo,
        version: 1,
        step,
        number,
        key: crypto.randomUUID(),
        approve: true,
      });
    // No fabricated scheduling history. Each definition must earn its
    // estimate with an independent, successful run in the actual guest.
    await trial("plain", 11);
    await trial("heavy", 12);
    await trial("plain", 13);
    const cold = await wait((s) =>
      s.runs.some(
        (r) => r.number === 12 && r.result?.includes("measure this step"),
      ),
    );
    assert.equal(cold.runs.find((r) => r.number === 11).memory, 6144);
    assert.equal(cold.runs.find((r) => r.number === 13).state, "Queued");
    const alone = await wait((s) =>
      s.runs.some((r) => r.number === 12 && running(r)),
    );
    assert.equal(alone.runs.find((r) => r.number === 12).memory, 6144);
    assert.equal(alone.runs.find((r) => r.number === 13).state, "Queued");
    const small = await wait((s) =>
      s.runs.some((r) => r.number === 13 && running(r)),
    );
    assert.equal(small.runs.find((r) => r.number === 13).memory, 2048);
    await trial("heavy", 14);
    const mixed = await wait((s) => s.runs.filter(running).length === 2);
    const large = mixed.runs.find((r) => r.number === 14);
    assert(large.memory > 2048 && large.memory <= 4096);
    assert.equal(large.cpu, 2);
    assert.equal(mixed.runs.find((r) => r.number === 13).cpu, 1);
    console.log("Measured concurrent allocations (MiB): 2048 +", large.memory);
    await post("limit", { repo, max: 1 });
    await trial("plain", 1);
    const limited = await wait((s) =>
      s.runs.some(
        (r) => r.number === 1 && r.result?.includes("project limit 1"),
      ),
    );
    assert.equal(limited.runs.find((r) => r.number === 1).state, "Queued");
    assert.equal(limited.runs.find((r) => r.number === 14).state, "Preparing");
    await wait((s) => s.runs.every((r) => r.number < 11 || r.state === "Done"));
    await post("limit", { repo, max: 3 });
    await trial("plain", 2);
    await trial("fixed", 3);
    await trial("fixed", 4);
    await wait(
      (s) =>
        s.runs.filter(running).length === 2 &&
        s.runs.some((r) => r.result === "Waiting for exclusive runner access"),
    );
    const first = await wait(
      (s) => s.runs.length === 8 && s.runs.every((r) => r.state === "Done"),
    );
    const plain = first.runs.filter((r) => r.step === "plain" && r.number < 10);
    for (const field of ["uid", "work"]) {
      const values = plain.map(
        (r) => r.result.match(new RegExp(field + "=(\\S+)"))[1],
      );
      assert.equal(new Set(values).size, 2);
    }
    assert(first.runs.every((r) => r.result.includes("Command decision: yes")));
    // Cancel one of three independent jobs. Its two siblings must finish
    // with their own Git metadata, temp file, package directory and processes.
    await trial("plain", 15);
    const cancelled = await trial("plain", 16);
    await trial("plain", 17);
    const triple = await wait((s) => s.runs.filter(running).length === 3);
    const active = triple.runs.filter((r) => r.memory);
    assert.equal(active.length, 3);
    assert.equal(
      active.reduce((sum, r) => sum + r.memory, 0),
      6144,
    );
    assert.equal(
      active.reduce((sum, r) => sum + r.cpu, 0),
      3,
    );
    await delay(1100);
    assert.equal(units(), 3);
    await post("runs/" + cancelled + "/cancel", {});
    const intact = await wait((s) =>
      [15, 17].every((n) =>
        s.runs.some((r) => r.number === n && r.state === "Done"),
      ),
    );
    const stopped = intact.runs.find((r) => r.number === 16);
    assert.equal(stopped.state, "Cancelled");
    assert.doesNotMatch(stopped.result, /Running configured command/);
    assert.equal(
      new Set(
        intact.runs
          .filter((r) => [15, 17].includes(r.number))
          .map((r) => r.result.match(/uid=(\d+)/)[1]),
      ).size,
      2,
    );
    await trial("plain", 5);
    await trial("plain", 6);
    await wait((s) => s.runs.filter(running).length === 2);
    await delay(1000);
    assert.equal(units(), 2);
    api = await api.restart();
    cookie = await pair();
    const after = await wait(
      (s) => s.projects[0].runner === "Stopped" && s.server.slots === 0,
    );
    assert.equal(after.runs.filter((r) => r.state === "Interrupted").length, 2);
    assert.equal(status(), "Stopped");
    await trial("plain", 7);
    const last = await wait(
      (s) => s.runs[0].state === "Done" && s.projects[0].runner === "Stopped",
    );
    assert.equal(last.runs.length, 14);
    assert.equal(last.server.slots, 0);
    assert.equal(writes, 0);
  },
);
