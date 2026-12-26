import { server } from "./fixture.mjs";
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
  for (const path of ["../", "/", "src", "secrets/", "src/.github/", "src/../"])
    await put({ ...create, agent: { ...agent, draftPaths: [path] } }, 400);
  await put({ ...create, agent: { ...agent, publish: true } }, 422);
  await put(create);
  await put(create, 409);
  const [{ id, body }] = await list();
  assert.deepEqual(JSON.parse(body), agent);
  const change = { id, name, version: 1, agent: { ...agent, draftPaths: [] } };
  await put(change);
  await put(change, 409);
  await put({ id, name, version: 2 }, 400);
  assert.equal((await list())[0].id, id);
  await put({ id, name, version: 2, remove: true });
  await put(create);
  assert.notEqual((await list())[0].id, id);
  await put(change, 409);
});
