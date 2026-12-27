// A deleted project is gone with its work, and the others do not notice.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { start } from "./github-accounts-fixture.mjs";
import { firstTrial } from "./first-fixture.mjs";

test("Deleting a project stops its work, removes it for everybody and leaves nothing to a new one", async (t) => {
  let free;
  const held = new Promise((resolve) => (free = resolve));
  t.after(() => free());
  const f = await firstTrial(t, () => held);
  const request = async (path, { cookie = f.cookie, body } = {}) => {
    const res = await fetch(f.origin + "/api/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin: f.origin, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { res, status: res.status, data: text && JSON.parse(text) };
  };
  const other = "org/other";
  assert.equal(await f.post("projects", { repo: other }), 204);
  const viewer = async (repo) => {
    const invite = { name: "Viewer", repo };
    const { data } = await request("devices/invite", { body: invite });
    const { res } = await request("pair", { body: { code: data.code } });
    return res.headers.get("set-cookie").split(";")[0];
  };
  const [own, neighbour] = [await viewer(f.repo), await viewer(other)];

  f.heads.set(1, "one");
  const running = await f.wait(
    (s) => f.calls.length && s.runs[0]?.state === "Preparing",
  );
  const [{ id }] = running.runs;
  assert.equal(f.sql("SELECT count(*) FROM leases"), "1");

  const remove = (repo, cookie) =>
    request("projects/delete", { body: { repo }, cookie });
  assert.equal((await remove(f.repo, own)).status, 403);
  assert.equal((await remove("org/PAYMENTS")).status, 409);
  const cursor = running.cursor;
  assert.equal((await remove(f.repo)).status, 204);

  // Open pages lose it with the next update.
  const { data: delta } = await request("updates?since=" + cursor);
  if (!delta.reset) {
    assert.deepEqual(
      delta.projects.map((p) => p.repo),
      [other],
    );
    assert.deepEqual(delta.runIds, []);
  }
  const after = await f.snapshot();
  assert.deepEqual(
    after.projects.map((p) => p.repo),
    [other],
  );
  assert.deepEqual([after.runs, after.problems], [[], []]);
  assert.equal((await request("runs/" + id)).status, 404);
  assert.equal((await request("snapshot", { cookie: own })).status, 401);
  assert.equal((await request("snapshot", { cookie: neighbour })).status, 200);
  assert.deepEqual((await remove(f.repo)).data, {
    error: "This project was already deleted.",
  });

  // The job ends on its computer, although its agent never answered.
  for (let i = 0; f.sql("SELECT count(*) FROM leases") !== "0"; i++) {
    assert(i < 100, "The job still has its place on the computer");
    await delay(50);
  }
  free();
  await delay(300);
  assert.equal(f.sql("SELECT count(*) FROM runs"), "0");
  assert.equal(f.sql("SELECT count(*) FROM problems"), "0");
  assert.equal(f.sql("PRAGMA foreign_key_check"), "");
  assert.deepEqual(f.posts, []);

  // The same repository starts over. A link to the old run stays dead.
  assert.equal(await f.post("projects", { repo: f.repo }), 204);
  const flow = { repo: f.repo, version: 0, flow: f.flow };
  assert.equal(await f.post("workflows", flow), 204);
  await f.wait((s) => s.projects.find((p) => p.repo === f.repo)?.seeded);
  f.heads.set(1, "two");
  const again = await f.wait((s) => s.runs.length);
  assert(again.runs[0].id > id);
  assert.equal((await request("runs/" + id)).status, 404);
});

test("A deleted project no longer has a GitHub account, also when it is added again", async (t) => {
  const { post, accounts } = await start(t);
  for (const repo of ["home/shop", "home/blog"])
    await post("projects", { repo }, 204);
  const { id } = await post("github-accounts", { read: "read-home" });
  const repos = ["home/shop", "home/blog"];
  await post("github-projects", { repos, account: id }, 204);
  await post("projects/delete", { repo: "home/shop" }, 204);
  assert.deepEqual((await accounts())[0].repos, ["home/blog"]);
  await post("projects", { repo: "home/shop" }, 204);
  assert.deepEqual((await accounts())[0].repos, ["home/blog"]);
});
