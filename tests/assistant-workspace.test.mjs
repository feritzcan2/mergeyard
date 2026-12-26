import test from "node:test";
import assert from "node:assert/strict";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";

const workspace = "@workspace";
const repo = "acme/orders";
const create = { kind: "createProject", owner: "acme", name: "orders" };
const watch = {
  kind: "project",
  operation: { type: "automation", watch: true, publish: false },
};
const agent = {
  kind: "agent",
  mode: "create",
  name: "Auditor",
  fields: { expertise: "Review correctness." },
};
const workflow = {
  kind: "workflow",
  flow: {
    entry: "check",
    steps: [
      {
        id: "check",
        name: "Order changes",
        agent: "read",
        actor: "Auditor",
        instructions: "Check rounding.",
      },
    ],
  },
};
const ask = (a, message, status = 200, token = a.cookie) =>
  a.call("assistant", { message }, status, token);
const pending = async (
  a,
  route = "assistant",
  cookie = a.cookie,
  status = 200,
) => {
  const response = await fetch(a.origin + "/api/v1/" + route, {
    headers: { cookie },
  });
  assert.equal(response.status, status);
  if (response.ok) return (await response.json()).preview;
};

test("P24D · reject a disconnected workflow before offering the first approval and keep the workspace clean", async (t) => {
  const api = await assistantServer(t, (_, res) => res.end("[]"));
  const message =
    "Create acme/orders and an Auditor, then set up a workflow and monitor it.";
  const broken = structuredClone(workflow);
  broken.flow.steps.push({
    id: "extra",
    name: "Unreachable",
    agent: "approval",
    instructions: "OK?",
  });
  const claim =
    "I have already created the repository and enabled publication.";
  api.responses.set(message, {
    reply: claim,
    actions: [create, agent, broken, watch],
  });
  const rejected = await ask(api, message, 400);
  assert.match(rejected.error, /Edit 3 of 4.*Unreachable/);
  assert.equal(await pending(api), null);
  const empty = () => {
    for (const table of [
      "projects",
      "agents",
      "workflows",
      "policies",
      "runs",
      "assistant_changes",
    ])
      assert.equal(api.sql("select count(*) from " + table), "0", table);
  };
  empty();
  api.responses.set(message, {
    reply: claim,
    actions: [create, agent, workflow, watch],
  });
  const { reply, preview } = await ask(api, message);
  assert.doesNotMatch(reply, /already created|enabled publication/);
  assert.match(reply, /4 changes.*review/i);
  assert.equal(preview.change.kind, "createProject");
  assert.deepEqual(preview.later, [
    "Agent · Auditor",
    "Workflow",
    "Start monitoring",
  ]);
  empty();
});

test("P24C · a clean workspace adds a project, binds the following changes to its new scope and leaves monitoring off until approval", async (t) => {
  const api = await assistantServer(t, (_, res) => res.end("[]"));
  const message =
    "Create acme/orders and set up an agent, its workflow and monitoring";
  api.responses.set(message, {
    reply: "Review each change.",
    actions: [watch, workflow, agent, create],
  });
  const { preview } = await ask(api, message);
  assert.equal(preview.repo, workspace);
  assert.equal(preview.change.kind, "createProject");
  assert.equal(preview.change.name, repo);
  assert.deepEqual(preview.later, [
    "Agent · Auditor",
    "Workflow",
    "Start monitoring",
  ]);
  assert.equal((await api.snapshot()).projects.length, 0);
  assert.equal((await pending(api)).id, preview.id);
  await api.apply({ ...preview, repo }, 409);
  await api.apply(preview, 400, undefined, false);
  const { createdProject, next } = await api.apply(preview, 200);
  assert.equal(createdProject, repo);
  assert.equal(next.repo, repo);
  assert.equal(next.change.kind, "agent");
  assert.ok(!(await pending(api)));
  const path = "projects/" + repo + "/assistant";
  assert.equal((await pending(api, path)).id, next.id);
  assert.ok(!(await pending(api, path, api.admin2)));
  assert.equal(api.sql("select paths from draft_policy"), "[]");
  assert.equal(api.sql("select publish from projects"), "0");
  assert.equal(api.sql("select count(*) from runs"), "0");
  await api.apply({ ...next, repo: workspace }, 409);
  const { next: second } = await api.apply(next, 200);
  assert.equal(second.change.kind, "workflow");
  const { next: third } = await api.apply(second, 200);
  assert.equal(third.change.operation.watch, true);
  assert.equal(api.sql("select count(*) from policies where enabled"), "0");
  await api.apply(third);
  assert.equal(api.sql("select count(*) from policies where enabled"), "1");
  assert.equal(
    api.sql("select count(*) from assistant_changes where repo='acme/orders'"),
    "4",
  );
  assert.equal(api.requests.length, 1);
});

test("P24C · workspace, project, device and creation boundaries are enforced by the server", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const { code } = await api.call(
    "devices/invite",
    { name: "Viewer", repo },
    200,
  );
  const viewer = await api.login(code);
  await ask(api, "add project", 403, viewer);
  await pending(api, "assistant", viewer, 403);
  await api.call("assistant/stop", { turn: "x" }, 403, viewer);
  assert.equal(api.requests.length, 0);
  api.suggest("add ACME/orders", { ...create, owner: "ACME" });
  await ask(api, "add ACME/orders", 409);
  api.suggest("new from project", { ...create, name: "private" });
  await api.ask(repo, "new from project", 400);
  for (const action of [
    watch,
    workflow,
    { kind: "inspect", view: "workflow" },
    { ...create, owner: "../acme" },
    { ...create, repo: "other/project" },
  ]) {
    api.suggest("unsafe", action);
    await ask(api, "unsafe", 400);
  }
  api.responses.set("several", {
    reply: "Try",
    actions: [create, { ...create, name: "other" }],
  });
  await ask(api, "several", 400);
  await api.call(
    "library/preview",
    { kind: "createProject", name: "org/surprise" },
    422,
  );
  api.suggest("add acme/shipping", { ...create, name: "shipping" });
  const { preview } = await ask(api, "add acme/shipping");
  await api.apply(preview, 409, api.admin2);
  await api.apply(preview, 403, viewer);
  await api.call("projects", { repo: "org/another" }, 204, api.admin2);
  await api.apply(preview, 409);
  assert.equal(
    api.sql(
      "select group_concat(repo) from (select repo from projects order by repo)",
    ),
    "acme/orders,org/another",
  );
  assert.equal(api.sql("select count(*) from assistant_changes"), "0");
});

test("P25 · local displays keep member lists, connection secrets and other projects out of initial context", async (t) => {
  const api = await assistantServer(t);
  for (const project of [repo, "org/private"])
    await api.call("projects", { repo: project });
  await api.call("devices/invite", { repo, name: "Alp" }, 200);
  await api.call("devices/invite", { repo: "org/private", name: "Selin" }, 200);
  api.sql(
    "insert into problems(repo,code,detail) values ('acme/orders','network','outage private-github-key'),('org/private','sync','hidden issue')",
  );
  for (const view of [
    "overview",
    "projects",
    "members",
    "problems",
    "runs",
    "requests",
    "health",
    "connections",
    "agents",
    "savedSteps",
  ]) {
    api.suggest(view, { kind: "inspect", view });
    const result = await ask(api, view);
    assert.ok(result.reply);
    assert.ok(!result.preview);
    assert.doesNotMatch(result.reply, /private-.*-key/);
    if (view === "projects") assert.match(result.reply, /org\/private/);
    if (view === "members") assert.match(result.reply, /Selin/);
    if (view === "problems") assert.match(result.reply, /hidden issue/);
    if (view === "connections") assert.match(result.reply, /Configured/);
    if (view === "projects") await api.ask(repo, view, 400);
    else {
      const project = await api.ask(repo, view);
      assert.doesNotMatch(
        project.reply,
        /Selin|org\/private|hidden issue|private-.*-key/,
      );
      if (view === "members") assert.match(project.reply, /Alp/);
      if (view === "problems") assert.match(project.reply, /outage/);
    }
  }
  for (const r of api.requests) {
    const data = assistantData(r);
    assert.ok([workspace, repo].includes(data.scope));
    assert.deepEqual(data.history, []);
    assert.deepEqual(data.results, []);
    assert.doesNotMatch(
      JSON.stringify(r),
      /org\/private|Selin|Alp|outage|hidden issue|private-.*-key/,
    );
  }
  assert.equal(api.sql("select count(*) from workspace_changes"), "0");
  assert.equal(api.sql("select count(*) from assistant_changes"), "0");
});

test("P24C · a shared definition is available before the first project, never a project operation without a target", async (t) => {
  const api = await assistantServer(t);
  api.responses.set("unbound", { reply: "try", actions: [agent, watch] });
  await ask(api, "unbound", 400);
  api.suggest("define", agent);
  const { preview } = await ask(api, "define");
  await api.apply(preview, 400, undefined, false);
  await api.apply(preview);
  assert.equal((await api.snapshot()).agents.length, 1);
  assert.equal(
    api.sql("select kind||' '||target from workspace_changes"),
    "agent Auditor",
  );
  assert.equal(api.sql("select count(*) from projects"), "0");
});

test("P24C · a proposed repository must match the administrator's complete name before the GitHub read", async (t) => {
  const checks = [];
  const api = await assistantServer(t, (req, res) => {
    checks.push([req.method, req.url, req.headers.authorization]);
    if (checks.length === 1)
      return res.end(JSON.stringify({ full_name: "Acme/Orders" }));
    if (checks.length === 2)
      return res.end(JSON.stringify({ full_name: "another/repository" }));
    return res.writeHead(302, { Location: "/repos/unexpected/followed" }).end();
  });
  for (const message of [
    "add orders",
    "add ACME/orders",
    "add other-acme/orders",
    "add acme/orders2",
    "add acme/orders/api",
    "add https://other.example/acme/orders",
  ]) {
    api.suggest(message, create);
    const why = await ask(api, message, 400);
    assert.match(JSON.stringify(why), /exact GitHub/);
  }
  assert.deepEqual(checks, []);
  for (const [i, message] of [
    "add acme/orders.",
    "add https://github.com/acme/orders.git",
    "add git@github.com:acme/orders.git",
  ].entries()) {
    api.suggest(message, create);
    const { preview } = await ask(api, message);
    assert.deepEqual(preview.change, { kind: "createProject", name: repo });
    assert.equal(
      preview.impact.warnings.some((w) => w.includes("could not be verified")),
      i !== 0,
    );
    assert.equal(checks.length, i + 1);
    assert.deepEqual(checks[i], [
      "GET",
      "/repos/acme/orders",
      "Bearer private-github-key",
    ]);
  }
  assert.equal((await api.snapshot()).projects.length, 0);
});

test("P24C · only the originating administrator recovers a pending sequence and changed settings retire the link", async (t) => {
  const api = await assistantServer(t);
  const links = async (cookie = api.cookie) => {
    const res = await fetch(api.origin + "/api/v1/assistant", {
      headers: { cookie },
    });
    assert.equal(res.status, 200);
    return (await res.json()).continuations ?? [];
  };
  const msg =
    "add acme/orders then create Auditor, start reviews and monitor it";
  api.responses.set(msg, {
    reply: "Review each change.",
    actions: [create, agent, workflow, watch],
  });
  const { preview } = await ask(api, msg);
  assert.equal(preview.total, 4);
  const { next } = await api.apply(preview, 200);
  assert.deepEqual(await links(), [{ repo, count: 3 }]);
  assert.deepEqual(await links(api.admin2), []);
  assert.equal(next.total, 4);
  const { next: flow } = await api.apply(next, 200);
  assert.deepEqual(await links(), [{ repo, count: 2 }]);
  assert.equal(flow.total, 4);
  await api.call("limit", { repo, max: 2 }, 204, api.admin2);
  assert.deepEqual(await links(), []);
  await api.apply(flow, 409);
  assert.equal((await api.snapshot()).projects[0].workflow, 0);
  assert.equal(api.requests.length, 1);
});

test("P24D · an unavailable model in a later group blocks the very first approval", async (t) => {
  const api = await assistantServer(t, (_, res) => res.end("[]"));
  const before = await api.snapshot();
  const message = "Create acme/orders and an agent, then set up a workflow.";
  api.responses.set(message, {
    reply: "Ready.",
    actions: [
      create,
      { ...agent, fields: { ...agent.fields, model: "unavailable" } },
      workflow,
    ],
  });
  const failure = await ask(api, message, 502);
  assert.match(failure.error, /Edit 2 of 3.*Cannot verify the model/);
  assert.deepEqual(api.other, ["GET /v1/models/unavailable"]);
  assert.equal(await pending(api), null);
  const state = await api.snapshot();
  assert.equal(state.cursor, before.cursor);
  assert.equal(state.projects.length, 0);
  assert.equal(state.agents.length, 0);
  assert.equal(api.sql("select count(*) from assistant_changes"), "0");
});

test("P24D · rehearsed runner setup and trial never reach workers or the live event stream, even after discard", async (t) => {
  const api = await assistantServer(t, (_, res) => res.end("[]"));
  const message =
    "Create acme/orders and Auditor, review orders, set up a runner and try Order changes on PR #19.";
  const before = await api.snapshot();
  const stream = await fetch(api.origin + "/api/v1/events", {
    headers: { cookie: api.cookie },
    signal: AbortSignal.timeout(6000),
  });
  const reader = stream.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /data: snapshot/);
  const next = reader.read().then(() => "changed");
  api.responses.set(message, {
    reply: "Review.",
    actions: [
      create,
      agent,
      workflow,
      { kind: "project", operation: { type: "setupRunner" } },
      {
        kind: "project",
        operation: { type: "stepTrial", step: "Order changes", number: 19 },
      },
    ],
  });
  const { preview } = await ask(api, message);
  assert.deepEqual(preview.later, [
    "Agent · Auditor",
    "Workflow",
    "Runner setup",
    "Step trial · PR #19",
  ]);
  await api.call("changes/discard", { repo: workspace, id: preview.id });
  assert.equal(
    await Promise.race([
      next,
      new Promise((r) => setTimeout(() => r("quiet"), 900)),
    ]),
    "quiet",
  );
  await reader.cancel();
  assert.equal((await api.snapshot()).cursor, before.cursor);
  assert.equal(await pending(api), null);
  assert.equal(api.requests.length, 1);
  for (const name of [
    "projects",
    "agents",
    "workflows",
    "runners",
    "commands",
    "runs",
    "assistant_changes",
  ])
    assert.equal(api.sql("SELECT count(*) FROM " + name), "0", name);
});
