import { server, approveDefinition, commit } from "./fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("P21A — identities have scoped draft permissions and stable IDs across edits", async (t) => {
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
      draftPaths: ["src/", "tests/"],
    };
  const put = async (data, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/agents", data, cookie)).status,
      status,
    );
  const create = { name, agent, version: 0 };
  await put({ ...create, agent: { ...agent, provider: "codex" } }, 400);
  assert.deepEqual(await list(), []);
  for (const path of ["../", "/", "src", "src//", "src/.git/", "src/../"])
    await put({ ...create, agent: { ...agent, draftPaths: [path] } }, 400);
  await put({ ...create, agent: { ...agent, publish: true } }, 422);
  await put(create);
  await put(create, 409);
  const [{ id, body }] = await list();
  assert.deepEqual(JSON.parse(body), { provider: "claude", ...agent });
  const change = { id, name, version: 1, agent: { ...agent, draftPaths: [] } };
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
    agent = { expertise: "Old role", model: "first", draftPaths: ["src/"] };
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
    if (repo === "org/b")
      await post("projects/drafts", {
        repo,
        version: 0,
        all: false,
        paths: ["src/"],
      });
    const next =
      repo === "org/a"
        ? { ...step, id: "next", instructions: "Performance" }
        : {
            id: "next",
            agent: "write",
            name: "Draft",
            actor: id,
            path: "src/a.cs",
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
  await post(
    "agents",
    { id, name, version: 1, agent: { ...agent, draftPaths: [] } },
    409,
  );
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

test("P21C — draft scope is the intersection of project, identity and selected file", async (t) => {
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
  const repo = "org/locked";
  await post("projects", { repo });
  const agent = {
    model: "fixture",
    expertise: "Writer",
    draftPaths: ["src/", "tests/"],
  };
  await post("agents", { version: 0, name: "Writer", agent });
  const [{ id }] = (await snapshot()).agents;
  const policy = (version, paths, status, all = false) =>
    post("projects/drafts", { repo, version, paths, all }, status);
  const save = (version, path, status = 409) =>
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
              name: "Draft",
              agent: "write",
              actor: id,
              identity: {
                name: "forged",
                version: 42,
                config: { ...agent, draftPaths: ["docs/"], model: "other" },
              },
              instructions: "write",
              path,
            },
          ],
        },
      },
      status,
    );
  await save(0, "src/code/foo.cs");
  assert.equal((await snapshot()).projects[0].draftPaths, "[]");
  await policy(0, ["src/../"], 400);
  await policy(0, ["src/", "src/"], 400);
  await policy(0, ["src/"], 400, true);
  await policy(0, ["src/code/", "docs/"]);
  await policy(0, ["tests/"], 409);
  await save(0, "src/other.cs");
  await save(0, "tests/foo.cs");
  await save(0, "docs/foo.cs");
  await save(0, "src/code2/foo.cs");
  await save(0, "src/code/foo.cs", 204);
  const [p] = (await snapshot()).projects;
  assert.equal(p.draftVersion, 1);
  assert.deepEqual(JSON.parse(p.draftPaths), ["src/code/", "docs/"]);
  assert.deepEqual(JSON.parse(p.graph).steps[0].identity.config, {
    provider: "claude",
    ...agent,
  });
  await policy(1, []);
  for (const number of [10, 11, 12])
    await post(
      "step-trials",
      {
        repo,
        step: "w",
        version: 1,
        number,
        key: "draft-trial-" + number,
        approve: true,
      },
      200,
    );
  const blocked = await snapshot();
  assert.equal(blocked.problems.length, 1);
  assert.equal(blocked.problems[0].code, "draft-access");
  assert.equal(
    blocked.runs.filter(
      (r) => r.state === "Blocked" && /no longer allows drafts/.test(r.result),
    ).length,
    3,
  );
  await save(1, "src/code/foo.cs");
  await api.restart();
  assert.equal((await snapshot()).projects[0].draftPaths, "[]");
  await policy(2, [], 204, true);
  assert.equal((await snapshot()).problems.length, 0);
  await save(1, "docs/foo.cs");
  await save(1, "tests/foo.cs", 204);
});

test("a full repository agent needs no path, and project settings still decide", async (t) => {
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
  const agent = { model: "fixture", expertise: "Developer", draftPaths: [] };
  const create = (name, extra, status) =>
    post("agents", { version: 0, name, agent: { ...agent, ...extra } }, status);
  await create("Both", { fullRepository: true, draftPaths: ["src/"] }, 400);
  await create(
    "Personal",
    { fullRepository: true, provider: "codex", model: "default" },
    400,
  );
  await create("Reader", {});
  await create("Developer", { fullRepository: true });
  const { agents } = await snapshot();
  const id = (name) => agents.find((a) => a.name === name).id;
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
  await save(0, { actor: id("Developer") }, 409);
  const access = (version, more, status) =>
    post(
      "projects/drafts",
      { repo, version, all: true, paths: [], ...more },
      status,
    );
  await access(0, { autoPublish: true });
  await save(0, { actor: id("Reader") }, 409);
  await save(0, { actor: id("Developer"), timeLimit: 2 }, 400);
  await save(0, { actor: id("Developer"), tokenLimit: 10 }, 400);
  await save(0, { actor: id("Developer"), path: "a/../b" }, 400);
  await save(0, {
    actor: id("Developer"),
    timeLimit: 60,
    tokenLimit: 1000000,
  });
  // GitHub Actions files need their own project setting.
  const ci = { actor: id("Developer"), path: ".github/workflows/ci.yml" };
  await save(1, ci, 409);
  // Omitted settings keep their value.
  await access(1, { automation: true });
  await save(1, ci);
  const [p] = (await snapshot()).projects;
  assert.deepEqual([p.autoPublish, p.automation], [1, 1]);
  assert.equal(JSON.parse(p.graph).steps[0].path, ci.path);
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
  await send("projects/drafts", {
    repo,
    version: 0,
    all: false,
    paths: ["src/", "tests/"],
  });
  await send("agents", {
    version: 0,
    name: "Senior .NET Developer",
    agent: {
      model: "fixture",
      expertise: "C# expert",
      draftPaths: ["src/", "tests/"],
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
    ["Write Unit Tests", "Extend boundary coverage.", "tests/Orders.cs"],
    ["Fix Bugs", "Resolve the reported defect.", "src/Orders.cs"],
  ].map(([name, instructions, path], i) => ({
    id: "work" + i,
    name,
    instructions,
    criteria: "Criteria " + i,
    actor,
    agent: path ? "write" : "read",
    path,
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
          step.criteria +
          (step.path ? "\nOnly file you may submit: " + step.path : ""),
      ),
    );
    assert.equal(/Handing in your work/.test(view.system), !!step.path);
    if (step.path) assert(JSON.parse(view.content).pullRequest);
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
