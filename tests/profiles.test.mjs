import { serverWithModels, addAgent, approveDefinition } from "./fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
test("P08 — agent library drops routing and publication, version checks protect edits", async (t) => {
  const api = await serverWithModels(t);
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const snapshot = async () =>
    await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const put = async (version, step, status = 204) =>
    assert.equal(
      (
        await api.post(
          "/api/v1/profiles",
          { name: "Reviewer", version, step },
          cookie,
        )
      ).status,
      status,
    );
  const actor = await addAgent(api, cookie);
  const step = {
    id: "read",
    actor,
    agent: "read",
    name: "Review",
    instructions: "First",
    yes: "next",
    publish: true,
  };
  await put(0, { ...step, actor: undefined }, 400);
  await put(0, step);
  await put(0, step, 409);
  const first = await snapshot();
  assert.ok(first.server.cores > 0);
  const config = JSON.parse(first.profiles[0].body);
  assert.equal(config.publish, false);
  assert.equal(config.yes, null);
  await put(1, { ...step, agent: "proposal" }, 400);
  await put(1, { ...step, instructions: "Second" });
  await put(1, null, 409);
  await put(2, null, 409);
  assert.equal(
    await approveDefinition(api, cookie, "savedStep", {
      name: "Reviewer",
      version: 2,
      step: null,
    }),
    204,
  );
  assert.equal((await snapshot()).profiles.length, 0);
  await put(0, { ...step, actor: undefined }, 400);
  await put(0, step);
  await put(1, step, 409);
  assert.equal((await snapshot()).profiles[0].version, 4);
});
