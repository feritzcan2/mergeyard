import test from "node:test";
import assert from "node:assert/strict";
import { setupServer } from "./setup-fixture.mjs";

test("Setup — a project and its VM start together, once", async (t) => {
  const api = await setupServer(t, { MERGEYARD_GITHUB_TOKEN: "secret-token" });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const setup = async (body, token = cookie) => {
    const res = await api.post("/api/v1/projects/setup", body, token);
    return [res.status, await res.json().catch(() => null)];
  };
  const get = (path, token = cookie) =>
    fetch(api.origin + "/api/v1/" + path, { headers: { cookie: token } });
  const input = {
    name: "  Ödemeler ",
    repo: "acme/payments",
    key: "setup-key-1",
    approve: true,
  };
  for (const wrong of [
    { name: "  " },
    { name: "x".repeat(81) },
    { name: "a\nb" },
    { repo: "payments" },
    { key: "short" },
    { approve: false },
  ])
    assert.equal((await setup({ ...input, ...wrong }))[0], 400);
  assert.equal((await setup(input, ""))[0], 401);
  assert.equal(api.sql("SELECT count(*) FROM projects"), "0");

  const [status, { id }] = await setup(input);
  assert.equal(status, 200);
  // A lost answer is asked for again with the same key.
  assert.deepEqual(await setup(input), [200, { id }]);
  assert.equal((await setup({ ...input, key: "setup-key-2" }))[0], 409);
  assert.equal(
    (await setup({ ...input, repo: "ACME/Payments", key: "setup-key-3" }))[0],
    409,
  );
  // A key that belongs to another project leaves no project behind.
  assert.equal((await setup({ ...input, repo: "acme/other" }))[0], 409);
  const { projects, runs } = await (await get("snapshot")).json();
  assert.deepEqual(
    projects.map((p) => [p.repo, p.name]),
    [["acme/payments", "Ödemeler"]],
  );
  assert.deepEqual(
    runs.map((r) => [r.id, r.repo, r.setup]),
    [[id, "acme/payments", 1]],
  );
  assert.equal(api.sql("SELECT count(*) FROM runners"), "1");
  api.failVm();
});

test("Setup — repositories come from the saved token, without archived ones", async (t) => {
  const api = await setupServer(t, { MERGEYARD_GITHUB_TOKEN: "secret-token" });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const list = () =>
    fetch(api.origin + "/api/v1/repositories", { headers: { cookie } });
  const { repositories, more } = await (await list()).json();
  assert.equal(more, false);
  assert.equal(repositories.length, 100);
  assert.deepEqual(repositories[0], { repo: "acme/payments", private: true });
  assert.equal(repositories.at(-1).repo, "acme/last");
  assert(!repositories.some((r) => r.repo === "acme/old"));
  api.state.refuse = true;
  const refused = await list();
  assert.equal(refused.status, 502);
  assert.doesNotMatch(await refused.text(), /secret-token/);
  assert.equal((await fetch(api.origin + "/api/v1/repositories")).status, 401);
});
