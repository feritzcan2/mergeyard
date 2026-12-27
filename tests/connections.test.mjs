import test from "node:test";
import { server } from "./fixture.mjs";
import { services } from "./connections-fixture.mjs";
import { readFile, stat } from "node:fs/promises";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
test("P08 — stored keys survive restart but never enter snapshots, trial uses only the read key", async (t) => {
  const auth = [];
  const mock = createServer((req, res) => {
    auth.push([
      req.method,
      req.headers.authorization,
      req.headers["x-api-key"],
    ]);
    if (req.url === "/v1/messages")
      return res.end(
        JSON.stringify({ stop_reason: "end_turn", content: [{ text: "ok" }] }),
      );
    res.end(
      JSON.stringify(
        req.url.includes("files")
          ? [{ filename: "example", patch: "+1" }]
          : {
              head: { sha: "main" },
              base: { sha: "base" },
              title: "Sample",
              changed_files: 1,
            },
      ),
    );
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  let api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_MODEL: "server-model",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const set = async (key, value, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/connections", { key, value }, cookie)).status,
      status,
    );
  await set("MERGEYARD_MODEL", "change", 409);
  await set("MERGEYARD_FIXTURE_URL", "x", 400);
  await set("../outside", "x", 400);
  for (const [key, value] of Object.entries({
    MERGEYARD_GITHUB_TOKEN: "private-read",
    MERGEYARD_GITHUB_WRITE_TOKEN: "private-write",
    MERGEYARD_ANTHROPIC_KEY: "private-model",
  })) {
    await set(key, value);
    assert.equal(
      (await stat(api.options.env.MERGEYARD_HOME + "/" + key + ".secret"))
        .mode & 0o777,
      0o600,
    );
  }
  api = await api.restart();
  const snapshot = async () => {
    const s = await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
    assert.doesNotMatch(JSON.stringify(s), /private-(read|write|model)/);
    return s;
  };
  const fields = (await snapshot()).connections;
  assert.deepEqual(
    fields
      .filter((c) => c.configured)
      .map((c) => c.key)
      .sort(),
    [
      "MERGEYARD_ANTHROPIC_KEY",
      "MERGEYARD_GITHUB_TOKEN",
      "MERGEYARD_GITHUB_WRITE_TOKEN",
      "MERGEYARD_MODEL",
    ],
  );
  assert.deepEqual(
    fields
      .filter((c) => !c.configured)
      .map((c) => c.key)
      .sort(),
    [
      "MERGEYARD_CLAUDE_TOKEN",
      "MERGEYARD_NEW_RELIC_KEY",
      "MERGEYARD_SLACK_APP_TOKEN",
      "MERGEYARD_SLACK_BOT_TOKEN",
    ],
  );
  assert.equal(
    (
      await api.post(
        "/api/v1/trials",
        { repo: "org/repo", number: 3, key: "credential-trial" },
        cookie,
      )
    ).status,
    200,
  );
  for (let i = 0; i < 80 && (await snapshot()).runs[0]?.state !== "Done"; i++)
    await delay(60);
  assert.equal((await snapshot()).runs[0].state, "Done");
  assert(auth.some(([method]) => method === "GET"));
  assert(auth.some(([method]) => method === "POST"));
  for (const [method, github, model] of auth) {
    assert.equal(github, method === "GET" ? "Bearer private-read" : undefined);
    assert.equal(model, method === "POST" ? "private-model" : undefined);
  }
  await set("MERGEYARD_GITHUB_TOKEN", null);
  assert.equal(
    (await snapshot()).connections.find(
      (c) => c.key === "MERGEYARD_GITHUB_TOKEN",
    ).configured,
    false,
  );
});

test("Connections — a value is tried before it replaces the saved one, and its result never outlives it", async (t) => {
  const mock = await services(t);
  let api = await server(t, { MERGEYARD_FIXTURE_URL: mock.url });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const snapshot = async () => {
    const text = await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).text();
    assert.doesNotMatch(text, /good-|bad-/);
    return JSON.parse(text);
  };
  const checks = async () => (await snapshot()).connectionChecks;
  const check = async (service, values = {}, status = 200) => {
    const res = await api.post(
      "/api/v1/connections/check",
      { service, values },
      cookie,
    );
    const text = await res.text();
    assert.equal(res.status, status, text);
    assert.doesNotMatch(text, /good-|bad-/);
    return text ? JSON.parse(text) : null;
  };
  const file = (key) =>
    readFile(api.options.env.MERGEYARD_HOME + "/" + key + ".secret", "utf8");
  const READ = "MERGEYARD_GITHUB_TOKEN",
    WRITE = "MERGEYARD_GITHUB_WRITE_TOKEN",
    KEY = "MERGEYARD_ANTHROPIC_KEY",
    MODEL = "MERGEYARD_MODEL",
    APP = "MERGEYARD_SLACK_APP_TOKEN",
    BOT = "MERGEYARD_SLACK_BOT_TOKEN",
    RELIC = "MERGEYARD_NEW_RELIC_KEY";

  await check("other", {}, 400);
  await check("github", {}, 400);
  await check("github", { [KEY]: "good-key" }, 400);
  await check("github", { [READ]: "has space" }, 400);
  await check("slack", { [APP]: "good-app" }, 400);
  assert.deepEqual(mock.calls, []);

  assert.equal(
    (await check("github", { [READ]: "good-read" })).state,
    "checked",
  );
  assert.equal((await checks()).read.detail, "Connected as octo");
  // One bad value stops the whole form.
  assert.equal(
    (await check("github", { [READ]: "good-new", [WRITE]: "bad-write" })).state,
    "rejected",
  );
  assert.equal(await file(READ), "good-read");
  assert.equal((await checks()).read.state, "ok");
  mock.down = true;
  assert.equal(
    (await check("github", { [READ]: "good-new" })).state,
    "unavailable",
  );
  assert.equal(await file(READ), "good-read");
  mock.down = false;

  // A project the token cannot read is a warning, not a failure.
  assert.equal(
    (await api.post("/api/v1/projects", { repo: "org/closed" }, cookie)).ok,
    true,
  );
  await check("github");
  assert.deepEqual(
    [(await checks()).read.state, (await checks()).read.detail],
    ["warning", "Connected as octo · Cannot read pull requests in org/closed"],
  );

  let reply = await check("anthropic", { [KEY]: "good-key" });
  assert.deepEqual(reply.models, [{ id: "model-1", name: "Model One" }]);
  reply = await check("anthropic", { [MODEL]: "gone" });
  assert.equal(reply.state, "rejected");
  assert.equal(reply.models.length, 1);
  reply = await check("anthropic", { [MODEL]: "../user" });
  assert.equal(reply.state, "rejected");
  assert.equal(
    (await check("anthropic", { [MODEL]: "alias" })).state,
    "checked",
  );
  assert.equal((await check("anthropic", { [MODEL]: null })).state, "checked");
  await assert.rejects(file(MODEL));
  assert.equal(
    (await check("anthropic", { [KEY]: "bad-key" })).state,
    "rejected",
  );

  reply = await check("slack", { [APP]: "bad-app", [BOT]: "good-bot" });
  assert.match(reply.message, /app token was rejected/);
  reply = await check("slack", { [APP]: "good-app", [BOT]: "bad-bot" });
  assert.match(reply.message, /bot token was rejected/);
  await assert.rejects(file(BOT));
  await check("slack", { [APP]: "good-app", [BOT]: "good-bot" });
  assert.equal((await checks()).slack.detail, "Tokens accepted for Acme");

  assert.equal(
    (await check("newrelic", { [RELIC]: "bad-relic" })).state,
    "rejected",
  );
  await check("newrelic", { [RELIC]: "good-relic" });
  assert.match((await checks()).newrelic.detail, /2 accounts/);

  // Saved credentials that stop working are reported and kept.
  mock.revoked = true;
  await check("github");
  assert.equal((await checks()).read.state, "rejected");
  assert.equal(await file(READ), "good-read");
  mock.revoked = false;
  await api.post(
    "/api/v1/connections",
    { key: READ, value: "good-other" },
    cookie,
  );
  assert.equal((await checks()).read, undefined);
  api = await api.restart();
  assert.deepEqual(await checks(), {});
  for (const call of mock.calls)
    assert.match(
      call,
      /^(GET \/(user|repos\/|v1\/models)|POST \/(graphql|api\/(auth\.test|apps\.connections\.open))$)/,
    );
});
