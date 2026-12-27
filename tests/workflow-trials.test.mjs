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
      if (req.url.includes("/pulls?")) return res.end(JSON.stringify(listed));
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
    { entry: "", merged: { branch: "main", entry: "after" } },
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
    [run.automatic, run.manualChain, run.state, run.version],
    [1, null, "Awaiting approval", 1],
  );
  // Any administrator decides, and a timer is part of the path.
  await answer(api, id, 204, api.admin2);
  await waitFor(api, id + 1, "Waiting");
  await api.call("runs/" + (id + 1) + "/cancel", {});
  assert.equal((await start(api, body)).id, id);
  assert.notEqual((await start(api, trial())).id, id);
});
