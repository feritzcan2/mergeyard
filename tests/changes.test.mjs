import { firstTrial } from "./first-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { addAgent, serverWithModels } from "./fixture.mjs";
import { execFileSync } from "node:child_process";

test("P21D · effect preview, version guard, atomic update, undo and device binding", async (t) => {
  const api = await serverWithModels(t);
  const login = async (code) =>
    (await api.post("/api/v1/pair", { code })).headers
      .get("set-cookie")
      .split(";")[0];
  const cookie = await login(api.code);
  const admin2 = await login(
    execFileSync(api.binary, ["pair"], api.options)
      .toString()
      .trim()
      .split("\n")
      .at(-1),
  );
  const call = async (path, data, status = 204, token = cookie) => {
    const response = await api.post("/api/v1/" + path, data, token);
    const text = await response.text();
    assert.equal(response.status, status, path + " " + text);
    return text && response.headers.get("content-type").includes("json")
      ? JSON.parse(text)
      : text;
  };
  const snapshot = async () =>
    await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const create = async (repo, step) => {
    await call("projects", { repo });
    await call("workflows", {
      repo,
      version: 0,
      flow: { entry: step.id, steps: [step] },
    });
  };
  const id = await addAgent(api, cookie, ["src/"]);
  const step = {
    id: "check",
    agent: "read",
    actor: id,
    name: "Review",
    instructions: "First task",
  };
  await call("profiles", { name: "Checklist", version: 0, step });
  const linked = {
    ...step,
    origin: { linked: true, name: "Checklist", version: 1 },
  };
  await create("org/a", linked);
  await create("org/b", { ...step, name: "Second team" });
  const before = await snapshot();
  const change = {
    kind: "agent",
    id,
    name: "Developer",
    version: 1,
    agent: {
      model: "fixture",
      expertise: "Look closely.",
      draftPaths: ["src/", "tests/"],
    },
  };
  const { kind, ...direct } = change;
  assert.match(
    (await call("agents", direct, 409)).error,
    /Review the shared change/,
  );
  const p = await call("library/preview", change, 200);
  assert.deepEqual(p.impact.projects, [
    { repo: "org/a", version: 2, steps: ["Review"], trials: ["Review"] },
    {
      repo: "org/b",
      version: 2,
      steps: ["Second team"],
      trials: ["Second team"],
    },
  ]);
  assert.match(p.impact.warnings.join(" "), /tests\//);
  assert.deepEqual(p.impact.profiles, ["Checklist"]);
  const snap = await snapshot();
  assert.equal(snap.cursor, before.cursor);
  assert.deepEqual(snap.agents, before.agents);
  assert.deepEqual(snap.projects, before.projects);
  const apply = (id, status = 204, token = cookie) =>
    call("changes/apply", { id, acknowledge: true }, status, token);
  await apply(p.id, 409, admin2);
  await call("changes/apply", { id: p.id }, 400);
  await call(
    "changes/apply",
    { id: p.id, repo: "org/b", acknowledge: true },
    409,
  );
  await call("changes/apply", { id: p.id, change }, 422);
  await create("org/c", linked);
  assert.match((await apply(p.id, 409)).error, /affected projects/);
  assert.equal((await snapshot()).agents[0].version, 1);
  assert.ok((await snapshot()).projects.every((p) => p.workflow === 1));
  const next = await call("library/preview", change, 200);
  assert.equal(next.impact.projects.length, 3);
  const both = await Promise.all(
    [0, 1].map(() =>
      api.post(
        "/api/v1/changes/apply",
        { id: next.id, acknowledge: true },
        cookie,
      ),
    ),
  );
  assert.deepEqual(both.map((r) => r.status).sort(), [204, 409]);
  const a = await snapshot();
  assert.equal(a.agents[0].canUndo, 1);
  assert.equal(a.agents[0].name, "Developer");
  assert.ok(
    a.projects.every(
      (p) =>
        p.workflow === 2 &&
        JSON.parse(p.graph).steps[0].identity.config.expertise ===
          "Look closely.",
    ),
  );
  const undo = await call(
    "library/previous",
    { kind: "agent", key: id, version: 2 },
    200,
  );
  assert.equal(undo.change.name, "Test agent");
  await apply(undo.id);
  const b = await snapshot();
  assert.equal(b.agents[0].version, 3);
  assert.equal(b.agents[0].body, before.agents[0].body);
  assert.ok(b.projects.every((p) => p.workflow === 3));
  const redo = await call(
    "library/previous",
    { kind: "agent", key: id, version: 3 },
    200,
  );
  assert.equal(redo.change.name, "Developer");
  await call("changes/apply", { id: redo.id }, 400);
  await apply(redo.id);
  assert.equal((await snapshot()).agents[0].name, "Developer");
  const profile = {
    kind: "savedStep",
    name: "Checklist",
    version: 1,
    step: {
      ...step,
      instructions: "Second task",
      yes: "ignore",
      publish: true,
    },
  };
  const stepPlan = await call("library/preview", profile, 200);
  assert.equal(stepPlan.change.step.publish, false);
  assert.equal(stepPlan.change.step.yes, null);
  assert.deepEqual(
    stepPlan.impact.projects.map((p) => p.repo),
    ["org/a", "org/c"],
  );
  await apply(stepPlan.id);
  const stepUndo = await call(
    "library/previous",
    { kind: "savedStep", key: "Checklist", version: 2 },
    200,
  );
  await apply(stepUndo.id);
  const c = await snapshot();
  assert.equal(c.profiles[0].version, 3);
  assert.equal(JSON.parse(c.profiles[0].body).instructions, "First task");
  assert.equal(c.projects.find((p) => p.repo === "org/b").workflow, 4);
  assert.equal(c.projects.find((p) => p.repo === "org/a").workflow, 6);
  const invalid = await call(
    "library/preview",
    { kind: "savedStep", version: 3, name: "Checklist", step: null },
    409,
  );
  assert.match(invalid.error, /org\/a.*Review/);
  await call(
    "library/preview",
    { kind: "savedStep", version: 3, name: "Checklist" },
    422,
  );
  const unchanged = await snapshot();
  assert.equal(unchanged.cursor, c.cursor);
  assert.deepEqual(unchanged.projects, c.projects);
  const { code } = await call(
    "devices/invite",
    { name: "Viewer", repo: "org/a" },
    200,
  );
  const viewer = await login(code);
  await call("library/preview", change, 403, viewer);
  await call(
    "library/previous",
    { kind: "agent", key: id, version: 4 },
    403,
    viewer,
  );
  await apply(p.id, 403, viewer);
  const toRevoke = await call(
    "library/preview",
    { ...change, version: 4, name: "Copy" },
    200,
    admin2,
  );
  await call("logout", {}, 204, admin2);
  await apply(toRevoke.id, 401, admin2);
  assert.equal((await snapshot()).agents[0].version, 4);
});

test("P21D · a run starting after preview keeps its settings without invalidating the edit", async (t) => {
  const { heads, actor, origin, cookie, post, wait, snapshot } =
    await firstTrial(t);
  const response = await fetch(origin + "/api/v1/library/preview", {
    method: "POST",
    headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({
      kind: "agent",
      id: actor,
      version: 1,
      name: "Team",
      agent: { model: "fixture", expertise: "Investigate.", draftPaths: [] },
    }),
  });
  const { id, impact } = await response.json();
  assert.equal(impact.active, 0);
  heads.set(1, "a1");
  await wait((s) => s.runs[0]?.state === "Trial ready");
  assert.equal(await post("changes/apply", { id, acknowledge: true }), 204);
  const { runs, projects } = await snapshot();
  assert.equal(runs[0].state, "Trial ready");
  assert.equal(runs[0].version, 1);
  assert.equal(projects[0].workflow, 2);
});
