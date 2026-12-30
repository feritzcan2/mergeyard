import assert from "node:assert/strict";
import { test } from "node:test";
import { commit } from "./fixture.mjs";
import { assistantServer } from "./assistant-fixture.mjs";

const repo = "org/billing";
const gate = {
  id: "gate",
  name: "Human check",
  type: "approval",
  instructions: "Continue?",
};
const trial = (version = 1) => ({
  repo,
  number: 7,
  key: crypto.randomUUID(),
  version,
});
const save = (api, steps, version = 0, other = {}) =>
  api.call("workflows", {
    repo,
    version,
    flow: { entry: steps[0].id, steps, ...other },
  });
const start = (api, body, status = 200, cookie) =>
  api.call("workflow-trials", body, status, cookie);
const answer = (api, id, status = 204, cookie, sha = commit("abc")) =>
  api.call("runs/" + id + "/answer", { sha, yes: true }, status, cookie);
const count = (api, table) => Number(api.sql("SELECT count(*) FROM " + table));
async function until(ready) {
  for (let i = 0; i < 200; i++) {
    const value = await ready();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail("Timed out");
}
const state = (api, id) => api.sql("SELECT state FROM runs WHERE id=" + id);
const waitFor = (api, id, wanted) => until(() => state(api, id) === wanted);
async function fixture(t, seen = false) {
  const pr = {
    number: 7,
    title: "Billing change",
    state: "open",
    draft: false,
    user: { login: "dev", id: 12 },
    changed_files: 1,
    head: { sha: commit("abc"), ref: "billing", repo: { full_name: repo } },
    base: { sha: "def", ref: "main" },
  };
  const reads = [];
  const listed = seen ? [pr] : [];
  const api = await assistantServer(
    t,
    (req, res) => {
      assert.equal(req.method, "GET");
      if (req.url.includes("/pulls?"))
        return res.end(
          JSON.stringify(
            listed.filter(
              (p) =>
                p.state ===
                (req.url.includes("state=closed") ? "closed" : "open"),
            ),
          ),
        );
      reads.push(req.url);
      res.end(
        JSON.stringify(
          req.url.includes("/files?")
            ? [{ filename: "bill.cs", patch: "+fixed" }]
            : pr,
        ),
      );
    },
    () => ({ answer: true, report: "Reviewed" }),
    { MERGEYARD_FIXTURE_SCAN_SECONDS: "0" },
  );
  await api.call("projects", { repo });
  return { ...api, pr, reads, listed };
}
const seeded = (api) =>
  until(() => api.sql("SELECT seeded FROM policies") === "1");

test("Only an administrator starts the saved workflow, on an open PR and with automation on", async (t) => {
  const api = await fixture(t);
  await save(api, [gate]);
  const { code } = await api.call(
    "devices/invite",
    { name: "Viewer", repo },
    200,
  );
  const viewer = await api.login(code);
  const body = trial();
  await start(api, body, 403, viewer);
  await start(api, { ...body, key: "short" }, 400);
  await start(api, { ...body, number: 0 }, 400);
  await start(api, { ...body, publish: true }, 422);
  await start(api, trial(2), 409);
  await api.call("policy", { repo, watch: false });
  assert.match((await start(api, body, 409)).error, /Automation is off/);
  assert.equal(api.reads.length, 0);
  await api.call("policy", { repo, watch: true });
  for (const [object, key, value] of [
    [api.pr, "draft", true],
    [api.pr, "state", "closed"],
    [api.pr.head.repo, "full_name", "fork/other"],
    [api.pr, "number", 8],
  ]) {
    const old = object[key];
    object[key] = value;
    await start(api, body, 409);
    object[key] = old;
  }
  await save(
    api,
    [{ id: "after", name: "After", type: "command", instructions: "test" }],
    1,
    { entry: "", merged: [{ branch: "main", entry: "after" }] },
  );
  await start(api, trial(2), 400);
  assert.equal(count(api, "runs"), 0);
});

test("A started workflow is an ordinary run that no scan repeats, one at a time on a PR", async (t) => {
  const api = await fixture(t);
  await save(api, [
    { ...gate, yes: "pause" },
    { id: "pause", name: "Pause", type: "wait", delayMinutes: 60 },
  ]);
  await seeded(api);
  const body = trial();
  const [{ id }, again] = await Promise.all([
    start(api, body),
    start(api, body),
  ]);
  assert.equal(id, again.id);
  // The PR is new to the next scans, and its commit already has a run.
  api.listed.push(api.pr);
  const scans = () => Number(api.sql("SELECT success FROM github_sync"));
  const before = scans();
  await until(() => scans() > before + 1);
  assert.equal(count(api, "runs"), 1);
  assert.match(
    (await start(api, trial(), 409)).error,
    new RegExp("already running.*#" + id),
  );
  await start(api, { ...body, number: 8 }, 409);
  const [run] = (await api.snapshot()).runs;
  assert.deepEqual(
    [run.automatic, run.state, run.version],
    [1, "Awaiting approval", 1],
  );
  // Any administrator decides, and a timer is part of the path.
  await answer(api, id, 204, api.admin2);
  await waitFor(api, id + 1, "Waiting");
  await api.call("runs/" + (id + 1) + "/cancel", {});
  assert.equal((await start(api, body)).id, id);
  assert.notEqual((await start(api, trial())).id, id);
});

test("A manual merge run uses the merge commit and selected trigger, with replay and scan deduplication", async (t) => {
  const api = await fixture(t);
  await save(api, [gate, { ...gate, id: "merged", name: "After merge" }], 0, {
    merged: [{ branch: "main", entry: "merged" }],
  });
  await seeded(api);
  const body = { ...trial(), branch: "main" };
  await start(api, { ...body, branch: "other" }, 400);
  await start(api, body, 409);
  Object.assign(api.pr, {
    state: "closed",
    merged: true,
    merged_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    merge_commit_sha: commit("merged"),
  });
  for (const [object, key, value] of [
    [api.pr, "merged", false],
    [api.pr, "merge_commit_sha", "invalid"],
    [api.pr.base, "ref", "other"],
    [api.pr.head.repo, "full_name", "fork/repo"],
  ]) {
    const old = object[key];
    object[key] = value;
    await start(api, body, 409);
    object[key] = old;
  }
  const { id } = await start(api, body);
  api.listed.push(api.pr);
  const response = await fetch(
    api.origin + "/api/v1/projects/" + repo + "/pulls?branch=main",
    { headers: { cookie: api.cookie } },
  );
  assert.equal(response.status, 200);
  const list = await response.json();
  assert.deepEqual(
    list.pulls.map((p) => p.number),
    [7],
  );
  assert.equal((await start(api, body)).id, id);
  await start(api, { ...body, branch: undefined }, 409);
  await start(api, { ...trial(), branch: "main" }, 409);
  assert.equal(
    api.sql("SELECT sha FROM runs WHERE id=" + id),
    commit("merged"),
  );
  assert.equal(
    api.sql("SELECT base FROM automatic WHERE run=" + id),
    commit("merged"),
  );
  assert.equal(api.sql("SELECT branch FROM merged WHERE run=" + id), "main");
  assert.equal(api.sql("SELECT step FROM bindings WHERE run=" + id), "merged");
  assert.equal(count(api, "merge_seen"), 1);
  const before = Number(api.sql("SELECT success FROM github_sync"));
  await until(
    () => Number(api.sql("SELECT success FROM github_sync")) > before + 1,
  );
  assert.equal(count(api, "runs"), 1);
});

test("A merge-only workflow can be started manually", async (t) => {
  const api = await fixture(t);
  await save(api, [gate], 0, {
    entry: "",
    merged: [{ branch: "main", entry: "gate" }],
  });
  Object.assign(api.pr, {
    state: "closed",
    merged: true,
    merged_at: new Date().toISOString(),
    merge_commit_sha: commit("merged"),
  });
  const { id } = await start(api, { ...trial(), branch: "main" });
  assert.equal(api.sql("SELECT branch FROM merged WHERE run=" + id), "main");
});
