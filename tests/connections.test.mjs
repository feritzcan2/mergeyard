import test from "node:test";
import { server } from "./fixture.mjs";
import { stat } from "node:fs/promises";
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
