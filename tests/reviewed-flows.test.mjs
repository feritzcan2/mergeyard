import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assistantServer } from "./assistant-fixture.mjs";
import { addAgent } from "./fixture.mjs";

const repo = "org/approved";
const flow = (...steps) => ({ entry: steps[0].id, steps });
const step = (id, agent, fields = {}) => ({ id, agent, name: id, ...fields });
const gate = (id, fields = {}) =>
  step(id, "approval", { instructions: "Continue?", ...fields });
const find = (s, n, id) => s.runs.find((r) => r.number === n && r.step === id);
const target = (n) => n.toString(16).padStart(40, "0");

async function fixture(t) {
  const pulls = new Map();
  const create = (number, title = "Change") =>
    pulls.set(number, {
      number,
      title,
      state: "open",
      draft: false,
      user: { login: "dev", id: 12 },
      head: { sha: target(number), repo: { full_name: repo } },
      base: { sha: "base", ref: "main" },
      changed_files: 1,
    });
  const api = await assistantServer(
    t,
    (req, res) => {
      assert.equal(req.method, "GET");
      const send = (data) => res.end(JSON.stringify(data));
      if (req.url.includes("/pulls?")) return send([...pulls.values()]);
      if (req.url.includes("/files?"))
        return send([{ filename: "a", patch: "+line" }]);
      if (req.url.includes("/deployments?"))
        return send([
          {
            id: 1,
            sha: new URL(req.url, "http://fixture").searchParams.get("sha"),
            environment: "test",
          },
        ]);
      if (req.url.includes("/deployments/1/statuses?"))
        return send([{ state: "success" }]);
      return send(pulls.get(Number(req.url.split("/").pop())));
    },
    () => ({ answer: true, report: "Evidence" }),
  );
  await api.call("projects", { repo });
  const actor = await addAgent(api, api.cookie, ["src/"]);
  const read = (id, fields = {}) =>
    step(id, "read", { actor, instructions: "Review", ...fields });
  const wait = async (test) => {
    let s;
    for (let i = 0; i < 150; i++) {
      s = await api.snapshot();
      if (test(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify({ runs: s.runs, problems: s.problems }));
  };
  const propose = async (graph) => {
    api.suggest("Set up the workflow", { kind: "workflow", flow: graph });
    return (await api.ask(repo, "Set up the workflow")).preview;
  };
  const monitor = async (publish = false) => {
    await api.call("policy", { repo, watch: true, publish });
    await wait((s) => s.projects[0].seeded);
  };
  return { ...api, actor, create, read, wait, propose, monitor };
}

test("P25 · only a confirmed Assistant version runs read-only branches, conditions and checks straight to the human gate", async (t) => {
  const api = await fixture(t);
  const { call, create, read, wait, propose, apply, sql } = api;
  const grants = () =>
    sql("SELECT repo,version FROM reviewed_flows ORDER BY version");
  await call("workflows", {
    repo,
    version: 0,
    flow: flow(gate("before", { yes: "security" }), read("security")),
  });
  await api.monitor();
  create(1);
  const earlier = find(
    await wait((s) => find(s, 1, "before")?.state === "Awaiting approval"),
    1,
    "before",
  );
  const branches = ["security", "performance", "quality"];
  const graph = flow(
    step("reviews", "parallel", { branches, join: "summary" }),
    ...branches.map((id) => read(id)),
    read("summary", { inputs: branches, yes: "condition" }),
    step("condition", "condition", {
      condition: {
        mode: "all",
        rules: [
          { field: "outcome", step: "summary", op: "equals", value: "yes" },
        ],
      },
      yes: "deployed",
    }),
    step("deployed", "deployment", {
      check: { interval: 1, timeout: 3 },
      instructions: "test",
      yes: "human",
    }),
    gate("human"),
  );
  const preview = await propose(graph);
  assert.deepEqual(preview.impact.projects[0].trials, []);
  assert.equal(grants(), "");
  const invite = await call("devices/invite", { name: "Viewer", repo }, 200);
  const viewer = await api.login(invite.code);
  await apply(preview, 403, viewer);
  await apply(preview, 409, api.admin2);
  await apply(preview, 400, api.cookie, false);
  assert.equal(grants(), "");
  await apply(preview);
  await apply(preview, 409);
  assert.equal(grants(), repo + "|2");

  // The old chain reaches a new step only after the new version is approved.
  await call("runs/" + earlier.id + "/answer", { sha: earlier.sha, yes: true });
  const old = await wait(
    (s) => find(s, 1, "security")?.state === "Trial ready",
  );
  assert.equal(find(old, 1, "security").version, 1);
  create(2);
  const pending = await wait(
    (s) => find(s, 2, "human")?.state === "Awaiting approval",
  );
  const current = pending.runs.filter((r) => r.number === 2);
  assert.equal(current.length, 8);
  assert.ok(
    current.every(
      (r) =>
        r.version === 2 &&
        r.trialKey === null &&
        (r.step === "human" || r.state === "Done"),
    ),
  );
  assert.equal(find(pending, 1, "security").state, "Trial ready");
  const human = find(pending, 2, "human");
  await call("runs/" + human.id + "/accept-trial", { sha: human.sha }, 409);
  await call(
    "runs/" + human.id + "/answer",
    { sha: human.sha, yes: true },
    403,
    viewer,
  );
  await call("runs/" + human.id + "/answer", { sha: human.sha, yes: true });
  assert.equal(
    sql("SELECT count(*) FROM approvals WHERE run=" + human.id),
    "1",
  );
  assert.equal(sql("SELECT count(*) FROM first_trials"), "1");

  // An identical graph saved outside the reviewed transaction earns no grant.
  await call("workflows", { repo, version: 2, flow: graph });
  create(3);
  const direct = await wait((s) =>
    branches.every((id) => find(s, 3, id)?.state === "Trial ready"),
  );
  assert.equal(find(direct, 3, "summary"), undefined);
  assert.equal(grants(), repo + "|2");
  assert.equal(
    sql("SELECT count(*) FROM first_trials WHERE accepted IS NOT NULL"),
    "0",
  );
  assert.deepEqual(api.other, []);
});

test("P25 · activating publication restores the review gate without giving the model or the old run permission to publish", async (t) => {
  const api = await fixture(t);
  const graph = flow(
    api.read("review", { publish: true, yes: "decision" }),
    gate("decision"),
  );
  const preview = await api.propose(graph);
  assert.deepEqual(preview.impact.projects[0].trials, []);
  await api.apply(preview);
  await api.monitor(false);
  api.create(1);
  const local = await api.wait(
    (s) => find(s, 1, "decision")?.state === "Awaiting approval",
  );
  assert.equal(find(local, 1, "review").trialKey, null);
  assert.equal(find(local, 1, "review").canPublish, 0);
  await api.monitor(true);
  api.create(2);
  const held = await api.wait(
    (s) => find(s, 2, "review")?.state === "Trial ready",
  );
  assert.equal(find(held, 1, "decision").state, "Superseded");
  const review = find(held, 2, "review");
  assert.equal(review.canPublish, 1);
  assert.equal(review.answer, null);
  assert.equal(review.trialAnswer, 1);
  assert.equal(find(held, 2, "decision"), undefined);
  await api.call(
    "runs/" + review.id + "/accept-trial",
    { sha: target(1) },
    409,
  );
  assert.equal(api.sql("SELECT count(*) FROM effects"), "0");
  graph.steps[1].instructions = "Continue after review?";
  const changed = await api.propose(graph);
  assert.deepEqual(changed.impact.projects[0].trials, ["review"]);
  assert.deepEqual(api.other, []);
});

test("P25 · approved routing never bypasses drafts, commands, test execution or notifications", async (t) => {
  const api = await fixture(t);
  const route = (id, yes, no) =>
    step(id, "condition", {
      condition: {
        mode: "all",
        rules: [{ field: "title", op: "equals", value: yes }],
      },
      yes,
      no,
    });
  const graph = flow(
    route("chooseDraft", "draft", "chooseCommand"),
    route("chooseCommand", "script", "chooseTests"),
    route("chooseTests", "tests", "chooseNotify"),
    route("chooseNotify", "notify", "query"),
    step("draft", "write", {
      path: "src/a.rs",
      actor: api.actor,
      instructions: "Edit",
    }),
    step("script", "command", { instructions: "echo test", yes: "proposal" }),
    step("tests", "dotnet"),
    step("notify", "notify", { instructions: "Review done" }),
    step("query", "newrelic", {
      instructions: "SELECT count(*) AS result FROM Transaction",
      check: { account: 1, region: "EU", interval: 1, timeout: 3 },
    }),
    step("proposal", "proposal"),
  );
  api.suggest("Enable drafts", {
    kind: "project",
    operation: { type: "draftAccess", all: false, add: ["src/"] },
  });
  const access = (await api.ask(repo, "Enable drafts")).preview;
  await api.apply(access, 400, api.cookie, false);
  assert.equal(api.sql("SELECT paths FROM draft_policy"), "[]");
  await api.apply(access);
  const preview = await api.propose(graph);
  const protectedSteps = ["draft", "script", "tests", "notify"];
  assert.deepEqual(preview.impact.projects[0].trials, protectedSteps);
  await api.apply(preview, 400, api.cookie, false);
  assert.equal(api.sql("SELECT count(*) FROM reviewed_flows"), "0");
  await api.apply(preview);
  await api.monitor();
  protectedSteps.forEach((name, index) => api.create(index + 1, name));
  // There is no runner or connected Slack account in this fixture.
  const snapshot = await api.wait(
    (s) =>
      find(s, 4, "notify")?.state === "Trial ready" &&
      protectedSteps
        .slice(0, 3)
        .every((id, i) => find(s, i + 1, id)?.state === "Blocked"),
  );
  for (const [index, name] of protectedSteps.entries()) {
    const r = find(snapshot, index + 1, name);
    assert.ok(r.trialKey);
    assert.equal(r.answer, null);
  }
  assert.equal(api.sql("SELECT count(*) FROM first_trials"), "4");
  for (const table of ["runners", "notices", "effects", "proposals", "drafts"])
    assert.equal(api.sql("SELECT count(*) FROM " + table), "0");
  assert.deepEqual(api.other, []);
});

test("P25 · a shared agent update cannot transfer approval to a propagated version", async (t) => {
  const api = await fixture(t);
  const graph = flow(api.read("review"));
  await api.call(
    "library/preview",
    { kind: "workflow", version: 0, flow: graph },
    403,
  );
  await api.apply(await api.propose(graph));
  const update = await api.call(
    "library/preview",
    {
      kind: "agent",
      id: api.actor,
      version: 1,
      name: "Test agent",
      agent: {
        model: "fixture",
        expertise: "Changed expertise",
        draftPaths: ["src/", "tests/"],
      },
    },
    200,
  );
  assert.deepEqual(update.impact.projects[0].trials, ["review"]);
  await api.apply(update, 400, api.cookie, false);
  await api.apply(update);
  await api.monitor();
  api.create(1);
  const snapshot = await api.wait(
    (s) => find(s, 1, "review")?.state === "Trial ready",
  );
  assert.equal(find(snapshot, 1, "review").version, 2);
  assert.equal(api.sql("SELECT version FROM reviewed_flows"), "1");
});
