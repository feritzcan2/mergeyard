import { server, approveDefinition, commit } from "./fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("P21A — identities keep stable IDs across edits and ignore the permissions of earlier versions", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const list = async () =>
    (
      await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json()
    ).agents;
  const name = "Senior .NET Developer",
    agent = {
      model: "test-model",
      expertise: "Review .NET code",
    };
  const put = async (data, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/agents", data, cookie)).status,
      status,
    );
  const create = { name, agent, version: 0 };
  await put({ ...create, agent: { ...agent, provider: "codex" } }, 400);
  assert.deepEqual(await list(), []);
  await put({ ...create, agent: { ...agent, publish: true } }, 422);
  const old = { draftPaths: ["src/"], fullRepository: false };
  await put({ ...create, agent: { ...agent, ...old } });
  await put(create, 409);
  const [{ id, body }] = await list();
  assert.deepEqual(JSON.parse(body), { provider: "claude", ...agent });
  const change = { id, name, version: 1, agent: { ...agent } };
  await put(change);
  await put(change, 409);
  await put({ id, name, version: 2 }, 400);
  assert.equal((await list())[0].id, id);
  await put({ id, name, version: 2, remove: true }, 409);
  assert.equal(
    await approveDefinition(api, cookie, "agent", {
      id,
      name,
      version: 2,
      remove: true,
    }),
    204,
  );
  await put(create);
  assert.notEqual((await list())[0].id, id);
  await put(change, 409);
});

test("P21B — shared edits atomically refresh two current graphs and preserve the original run", async (t) => {
  const { createServer } = await import("node:http");
  const { setTimeout: delay } = await import("node:timers/promises");
  const calls = [];
  let release;
  const mock = createServer(async (req, res) => {
    const send = (x) => res.end(JSON.stringify(x));
    if (req.url === "/v1/models/first")
      return send({ type: "model", id: "first" });
    if (req.url === "/v1/models/second")
      return send({ type: "model", id: "second" });
    if (req.url === "/v1/messages") {
      let raw = "";
      req.setEncoding("utf8");
      for await (const buf of req) raw += buf;
      calls.push(JSON.parse(raw));
      if (calls.length === 1) await new Promise((r) => (release = r));
      return send({
        stop_reason: "end_turn",
        content: [{ text: JSON.stringify({ answer: true, report: "ok" }) }],
      });
    }
    send(
      req.url.includes("/files")
        ? [{ filename: "x.cs", patch: "+1" }]
        : {
            title: "PR",
            state: "open",
            head: {
              sha: commit("one"),
              repo: { full_name: /repos\/([^/]+\/[^/]+)/.exec(req.url)[1] },
            },
            base: { sha: "base" },
            changed_files: 1,
          },
    );
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => {
    release?.();
    mock.closeAllConnections();
    mock.close();
  });
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_NEW_RELIC_KEY: "fixture",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const snapshot = async () =>
    await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const post = async (path, data, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/" + path, data, cookie)).status,
      status,
      path,
    );
  const wait = async (match) => {
    for (let i = 0; i < 120; i++) {
      const s = await snapshot();
      if (match(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify((await snapshot()).runs));
  };
  const name = "Developer",
    agent = { expertise: "Old role", model: "first" };
  await post("agents", { name, version: 0, agent });
  const [{ id }] = (await snapshot()).agents;
  const step = {
    id: "check",
    agent: "read",
    actor: id,
    name: "Review",
    instructions: "First task",
    criteria: "No authorization regressions",
  };
  await post("profiles", { name: "Shared", version: 0, step });
  for (const repo of ["org/a", "org/b"]) {
    await post("projects", { repo });
    const next =
      repo === "org/a"
        ? { ...step, id: "next", instructions: "Performance" }
        : {
            id: "next",
            agent: "write",
            name: "Draft",
            actor: id,
            instructions: "Fix",
          };
    await post("workflows", {
      repo,
      version: 0,
      flow: {
        entry: "check",
        steps: [
          {
            ...step,
            yes: "next",
            origin: { name: "Shared", version: 1, linked: true },
          },
          next,
        ],
      },
    });
  }
  const trial = (version) =>
    post(
      "step-trials",
      {
        repo: "org/a",
        number: 3,
        key: "shared-trial-key-" + version,
        version,
        step: "check",
        approve: true,
      },
      200,
    );
  const preview = await (
    await api.post("/api/v1/workflows/preview", { repo: "org/a", step }, cookie)
  ).json();
  assert.equal(preview.model, "first");
  assert.match(preview.content, /PR diff/);
  assert.equal(calls.length, 0);
  await trial(1);
  await wait(() => release);
  await post("agents", { id, name, version: 1, agent: { ...agent } }, 409);
  await post("agents", { id, name, version: 1, remove: true }, 409);
  await post("profiles", { name: "Shared", version: 1, step: null }, 409);
  assert((await snapshot()).projects.every((p) => p.workflow === 1));
  assert.equal(
    await approveDefinition(api, cookie, "agent", {
      id,
      name: "Renamed",
      version: 1,
      agent: { ...agent, expertise: "New role", model: "second" },
    }),
    204,
  );
  assert.equal(
    await approveDefinition(api, cookie, "savedStep", {
      name: "Shared",
      version: 1,
      step: { ...step, instructions: "Second task" },
    }),
    204,
  );
  for (const p of (await snapshot()).projects) {
    const [a, b] = JSON.parse(p.graph).steps;
    assert.equal(p.workflow, 3);
    assert.equal(a.yes, b.id);
    assert.equal(a.instructions, "Second task");
    assert.equal(a.identity.name, "Renamed");
    assert.equal(b.identity.version, 2);
  }
  release();
  await wait((s) => s.runs[0].state === "Done");
  await trial(3);
  const done = await wait(
    (s) => s.runs.length === 2 && s.runs[0].state === "Done",
  );
  assert.deepEqual(
    done.runs.map((r) => r.version),
    [3, 1],
  );
  assert.deepEqual(
    calls.map((c) => c.model),
    ["first", "second"],
  );
  assert.equal(calls[0].system, preview.system);
  assert.match(
    calls[0].system,
    /Old role.*First task.*No authorization regressions/s,
  );
  assert.match(calls[1].system, /New role.*Second task/s);
});

test("P21B — local targets stay local when shared settings change", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const send = async (path, data) =>
    assert.equal((await api.post("/api/v1/" + path, data, cookie)).status, 204);
  const step = {
    name: "Build",
    id: "build",
    agent: "dotnet",
    project: "example.csproj",
  };
  await send("profiles", { name: "Build", version: 0, step });
  for (const repo of ["org/first", "org/second"]) {
    await send("projects", { repo });
    await send("workflows", {
      repo,
      version: 0,
      flow: {
        entry: "build",
        steps: [
          {
            ...step,
            project: repo + ".csproj",
            origin: { name: "Build", version: 1, linked: true },
          },
        ],
      },
    });
  }
  assert.equal(
    await approveDefinition(api, cookie, "savedStep", {
      name: "Build",
      version: 1,
      step: { ...step, project: "new.csproj", exclusive: true },
    }),
    204,
  );
  const s = await (
    await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
  ).json();
  assert.equal(s.projects.length, 2);
  for (const p of s.projects) {
    const [local] = JSON.parse(p.graph).steps;
    assert.equal(local.project, p.repo + ".csproj");
    assert(local.exclusive);
    assert.equal(local.origin.version, 2);
  }
});

test("a coding step needs an agent and sensible limits, but no permission of its own", async (t) => {
  const api = await server(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const snapshot = async () =>
    await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const post = async (path, data, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/" + path, data, cookie)).status,
      status,
      JSON.stringify(data),
    );
  const repo = "org/free";
  await post("projects", { repo });
  const agent = { model: "fixture", expertise: "Developer" };
  await post("agents", { version: 0, name: "Developer", agent });
  const [{ id: actor }] = (await snapshot()).agents;
  const save = (version, step, status) =>
    post(
      "workflows",
      {
        repo,
        version,
        flow: {
          entry: "w",
          steps: [
            {
              id: "w",
              name: "Build it",
              agent: "write",
              instructions: "Do the work",
              ...step,
            },
          ],
        },
      },
      status,
    );
  await save(0, {}, 409);
  await save(0, { actor, timeLimit: 2 }, 400);
  await save(0, { actor, tokenLimit: 10 }, 400);
  await save(0, { actor, startFrom: "main", pushToBranch: true }, 400);
  const identity = { name: "forged", version: 42, config: { model: "other" } };
  await save(0, { actor, timeLimit: 60, tokenLimit: 1000000 });
  await save(1, { actor, identity: { ...identity, config: agent } });
  const [p] = (await snapshot()).projects;
  assert.deepEqual(JSON.parse(p.graph).steps[0].identity, {
    name: "Developer",
    version: 1,
    config: { provider: "claude", ...agent },
  });
});

test("P21C — one agent supplies four task prompts, credentials never appear in preview", async (t) => {
  const api = await server(t, {
    MERGEYARD_NEW_RELIC_KEY: "fixture-private-value",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const repo = "org/four";
  const send = async (path, data, status = 204) => {
    const res = await api.post("/api/v1/" + path, data, cookie);
    assert.equal(res.status, status, path);
    if (status === 200) return res.json();
  };
  await send("projects", { repo });
  await send("agents", {
    version: 0,
    name: "Senior .NET Developer",
    agent: {
      model: "fixture",
      expertise: "C# expert",
    },
  });
  const snap = async () =>
    await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const [{ id: actor }] = (await snap()).agents;
  const steps = [
    ["Security Review", "Check access control."],
    ["Performance Review", "Review query plans."],
    ["Write Unit Tests", "Extend boundary coverage.", true],
    ["Fix Bugs", "Resolve the reported defect.", true],
  ].map(([name, instructions, writes], i) => ({
    id: "work" + i,
    name,
    instructions,
    criteria: "Criteria " + i,
    actor,
    agent: writes ? "write" : "read",
    yes: i < 3 ? "work" + (i + 1) : null,
  }));
  const flow = { entry: "work0", steps };
  for (const index of [0, 2])
    await send(
      "workflows",
      {
        repo,
        version: 0,
        flow: {
          ...flow,
          steps: steps.map((s, i) =>
            i === index ? { ...s, actor: undefined } : s,
          ),
        },
      },
      409,
    );
  await send("workflows", { repo, version: 0, flow });
  for (const step of steps) {
    const view = await send("workflows/preview", { repo, step }, 200);
    assert.equal(view.model, "fixture");
    assert(
      view.system.endsWith(
        "Expertise: C# expert\nTask: " +
          step.instructions +
          "\nSuccess criteria: " +
          step.criteria,
      ),
    );
    const writes = step.agent === "write";
    assert.equal(/open one draft pull request/.test(view.system), writes);
    if (writes) assert(JSON.parse(view.content).pullRequest);
    else assert.match(view.content, /PR diff/);
  }
  const masked = await send(
    "workflows/preview",
    { repo, step: { ...steps[0], instructions: "fixture-private-value" } },
    200,
  );
  assert(!JSON.stringify(masked).includes("fixture-private-value"));
  assert.match(masked.system, /redacted/);
  const old = await send(
    "workflows/preview",
    { repo, step: { ...steps[0], criteria: undefined } },
    200,
  );
  assert.match(old.system, /The task requirements above are satisfied/);
  assert(!old.system.includes("No concrete bugs"));
  assert.equal((await snap()).runs.length, 0);
});
