import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  readFile,
  readdir,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

async function legacy(t) {
  const root = await mkdtemp(join(tmpdir(), "mergeyard-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state", "state.v1.json");
  const state = {
    schema_version: 68,
    revision: 37,
    projects: [{ id: "p1", name: "Example", folder_path: "/private/checkout" }],
    tasks: [{ id: "t1", project_id: "p1", title: "Repair", status: "open" }],
    issue_links: [
      {
        taskId: "t1",
        provider: "pullRequest",
        externalRef: "org/example#51",
        headOid: "a".repeat(40),
      },
    ],
    task_source_configurations: [
      {
        projectId: "p1",
        provider: "githubPullRequests",
        enabled: true,
        onlyEnabledDevelopers: true,
        publishVerdicts: true,
        trackedBranches: ["dev"],
      },
    ],
    project_developers: [
      {
        projectId: "p1",
        developers: [{ login: "alex", enabled: true }, { login: "bob" }],
      },
    ],
    requests: [
      {
        projectId: "p1",
        id: "r1",
        title: "Original request",
        state: "waitingForApproval",
        thread: { threadKey: "1234.1", channelId: "C1" },
      },
    ],
    sessions: [],
    team_agents: {
      agents: [
        { id: "agent1", name: "Reviewer", instructions: "private-test-key" },
      ],
    },
    agent_accounts: [{ id: "account-1", home: "/private/home" }],
    pull_request_verdict_publications: [
      {
        taskId: "t1",
        commentId: 81,
        statuses: [{ commitOid: "a".repeat(40), state: "success" }],
      },
    ],
  };
  const history = join(root, "state", "agent-runs.v1");
  await mkdir(history, { recursive: true });
  await writeFile(path, JSON.stringify(state));
  const run = (kind, id) => ({
    line: "run",
    run: {
      kind,
      record: { id, projectId: "p1", outcome: "passed", taskId: "t1" },
    },
  });
  await writeFile(
    join(history, "p1.jsonl"),
    [
      run("check", "gone"),
      run("work", "retained"),
      { line: "checksDeleted" },
      run("check", "old"),
      run("check", "old"),
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  await writeFile(
    join(root, "state", "provider-cache.v1.json"),
    '{"secret":"private-test-key"}',
  );
  const home = join(root, "destination");
  const cmd = (...args) =>
    JSON.parse(
      execFileSync(
        join(process.env.CARGO_TARGET_DIR || "target", "debug", "mergeyard"),
        args,
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: { MERGEYARD_HOME: home },
        },
      ),
    );
  return {
    root,
    path,
    state,
    cmd,
    home,
    inspect: () => cmd("inspect-v68", root),
  };
}
test("P14 — inventory is repeatable, respects deleted checks and never opens a destination", async (t) => {
  const { root, path, state, inspect } = await legacy(t);
  const before = await readFile(path);
  const result = inspect();
  assert.deepEqual(inspect(), result);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.equal(result.projects.p1.pastRuns, 2);
  assert.equal(result.projects.p1.requiresNewApproval, 1);
  assert.deepEqual(result.projects.p1.repositoryHints, ["org/example"]);
  assert.equal(result.projects.p1.sources[0].selectedOnly, true);
  assert.equal(result.files, 3);
  assert.equal(result.quiesced, true);
  assert.deepEqual(result.projects.p1.pullRequests[0].publishedCommits, [
    "a".repeat(40),
  ]);
  assert.equal(result.projects.p1.openPrTasks, 1);
  await writeFile(
    path,
    JSON.stringify({
      ...state,
      agent_work: [{ projectId: "p1", state: "working" }],
      playbook_action_runs: [{ projectId: "p1", state: "unclear" }],
    }),
  );
  const live = inspect();
  assert.equal(live.quiesced, false);
  assert.equal(live.projects.p1.uncertain, 1);
  assert.equal(live.projects.p1.active, 1);
  await writeFile(path, before);
  assert.doesNotMatch(JSON.stringify(result), /private-test-key|\/private\//);
  assert.deepEqual(await readFile(path), before);
  assert.deepEqual(await readdir(root), ["state"]);
  await writeFile(path, JSON.stringify({ ...state, schema_version: 67 }));
  assert.throws(inspect);
  await writeFile(
    path,
    JSON.stringify({ ...state, projects: [{ id: "../bad" }] }),
  );
  assert.throws(inspect);
  await writeFile(path, before);
  await symlink(path, join(root, "state", "link"));
  assert.throws(inspect);
});
