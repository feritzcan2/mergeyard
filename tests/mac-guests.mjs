// Opt-in P13 exercise with two brand new, unmounted, app-managed VMs.
// The caller owns an isolated HOME, a packaged engine and its data directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Inspect executable names only. Do not query or mutate other Lima homes.
export function requireIdleHost() {
  const processes = execFileSync("/bin/ps", ["-ax", "-o", "comm="], {
    encoding: "utf8",
  });
  const busy = processes
    .split("\n")
    .some((line) =>
      /^(limactl|qemu-system-.*|com\.apple\.Virtualization\.VirtualMachine)$/.test(
        line.trim().split("/").at(-1),
      ),
    );
  assert.ok(!busy, "Run this test only on an idle Mac without another VM.");
}

export function guests(home, data, app) {
  const root = join(data, "lima");
  // The old package is complete even if copying the replacement fails.
  const prior = join(home, "prior.app");
  const ctl = (...args) =>
    execFileSync(
      join(
        existsSync(prior) ? prior : app,
        "Contents/Resources/lima/bin/limactl",
      ),
      args,
      {
        encoding: "utf8",
        timeout: 100000,
        env: {
          HOME: home,
          PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
          LIMA_HOME: root,
        },
      },
    ).trim();
  assert.ok(!existsSync(root), "Use an empty test home");
  const list = () => {
    if (!existsSync(root)) return [];
    assert.equal(realpathSync(root), root);
    const rows = ctl("list", "--json")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    for (const vm of rows) {
      assert.match(vm.name, /^m[a-f0-9]{10}$/);
      assert.equal(realpathSync(join(root, vm.name)), join(root, vm.name));
      assert.equal(vm.config.plain, true);
      assert.deepEqual(vm.config.mounts ?? [], []);
    }
    return rows;
  };
  return {
    cleanup() {
      for (const row of list())
        if (row.status === "Running") ctl("stop", row.name);
      assert.ok(
        list().every((vm) => vm.status === "Stopped"),
        "Leave failed test home intact if VM shutdown cannot be verified",
      );
    },
    async start(post, snapshot) {
      const first = "example/east",
        second = "example/west";
      const save = async (path, body) => {
        const res = await post(path, body);
        assert.ok(res.ok, path + " request failed with HTTP " + res.status);
        if (res.status === 200) return (await res.json()).id;
      };
      // The scheduler runs both guests on this machine if this is not 1.
      const server = (await snapshot()).server;
      assert.equal(
        server.capacity,
        1,
        "Use a host with capacity for just one 8 GiB VM",
      );
      assert.ok(server.free > 20000, "At least 20 GiB of test space needed");
      assert.ok(!server.runnerIssue, server.runnerIssue);
      console.log(
        "Host",
        server.ram,
        "GiB,",
        server.cores,
        "cores, capacity",
        server.capacity,
      );
      const wait = async (label, check) => {
        let last;
        for (let i = 0; i < 3600; i++) {
          const { runs, projects } = await snapshot();
          const failed = runs.find((r) => r.state === "Blocked");
          if (failed)
            assert.fail(
              label + " · " + failed.repo + ": " + failed.result?.slice(-1000),
            );
          assert.ok(
            projects.filter((p) => p.runner === "Busy").length <= 1,
            "Host capacity exceeded",
          );
          const used = runs.filter((r) => r.memory > 0);
          assert.ok(
            new Set(used.map((r) => r.repo)).size <= 1,
            "Reservations from two VMs",
          );
          const summary =
            projects.map((p) => p.repo + " " + p.runner).join(", ") +
            " / " +
            runs.map((r) => "#" + r.id + " " + r.state).join(", ");
          if (last !== summary) {
            console.log(label, summary);
            last = summary;
          }
          const result = check(runs, projects);
          if (result) return result;
          await delay(500);
        }
        assert.fail("Timed out waiting for " + label);
      };
      const trial = (repo, number) =>
        save("step-trials", {
          repo,
          number,
          step: "run",
          version: 1,
          key: crypto.randomUUID(),
          approve: true,
        });
      const run = (id, ls) => ls.find((r) => r.id === id);
      const allDone = (runs, projects) =>
        runs.every((r) => r.state === "Done") &&
        [first, second].every(
          (repo) => projects.find((p) => p.repo === repo)?.runner === "Stopped",
        );
      for (const repo of [first, second]) {
        await save("projects", { repo });
        await save("workflows", {
          repo,
          version: 0,
          flow: {
            entry: "run",
            steps: [
              {
                id: "run",
                name: "Run isolated job",
                agent: "command",
                instructions:
                  'set -eu\n[ -z "$(findmnt -nt virtiofs,9p)" ]\n[ -z "$(printenv MERGEYARD_GITHUB_TOKEN || true)" ]\necho \'job-verified\'\nsleep 18',
              },
            ],
          },
        });
        await save("commands", {
          repo,
          number: 0,
          key: crypto.randomUUID(),
          setup: true,
          approve: true,
        });
      }
      await wait("VM admission", (runs) =>
        runs.some(
          (r) =>
            r.repo === second &&
            r.state === "Queued" &&
            r.result === "Waiting for host capacity",
        ),
      );
      await wait("Prepare both VMs", allDone);
      const initial = list();
      assert.equal(initial.length, 2);
      assert.ok(initial.every((v) => v.status === "Stopped"));
      // The first successful execution gives the scheduler a measured small
      // job. The next one must not admit a younger job ahead of the other VM.
      await trial(first, 10);
      await wait("Measure a real command", allDone);
      const active = await trial(first, 11);
      const ready = await wait("Working command", (runs) => {
        const job = run(active, runs);
        return job?.result === "Running configured command" && job;
      });
      assert.equal(ready.memory, 2048);
      const older = await trial(second, 12);
      const later = await trial(first, 13);
      await wait("Check cross-project queue", (runs) => {
        assert.equal(run(active, runs).state, "Preparing");
        return [older, later].every(
          (id) => run(id, runs).result === "Waiting for host capacity",
        );
      });
      function live() {
        const rows = list();
        assert.equal(rows.filter((vm) => vm.status === "Running").length, 1);
        assert.equal(rows.filter((vm) => vm.status === "Stopped").length, 1);
      }
      live();
      return {
        async during() {
          live();
          const { runs } = await snapshot();
          assert.equal(run(active, runs).state, "Preparing");
          assert.equal(run(active, runs).result, "Running configured command");
        },
        drained(sql, backup) {
          assert.equal(
            sql("SELECT state FROM runs WHERE id=" + active, backup),
            "Done",
          );
          for (const id of [older, later])
            assert.equal(
              sql("SELECT state FROM runs WHERE id=" + id, backup),
              "Queued",
            );
          assert.equal(sql("SELECT count(*) FROM reservations", backup), "0");
          assert.ok(list().every((v) => v.status === "Stopped"));
        },
        async finish() {
          await wait("Recover oldest waiting project", (runs) => {
            assert.equal(run(later, runs).state, "Queued");
            return run(older, runs).result === "Running configured command";
          });
          await wait("Finish both projects", allDone);
          const { runs, projects } = await snapshot();
          assert.equal(
            projects.find((p) => p.repo === "example/upgrade")?.runner,
            null,
          );
          assert.equal(runs.length, 7);
          for (const id of [active, older, later]) {
            assert.equal(runs.filter((r) => r.id === id).length, 1);
            assert.match(run(id, runs).result, /job-verified/);
          }
          assert.ok(list().every((v) => v.status === "Stopped"));
        },
      };
    },
  };
}
