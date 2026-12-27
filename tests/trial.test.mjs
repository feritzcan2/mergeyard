import { server, commit } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

test("P03 P06 — same trial is listed once, no GitHub write, retries clear the issue", async (t) => {
  let fail = true,
    requests = 0,
    posts = 0;
  const mock = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/messages") {
      requests++;
      if (fail) res.writeHead(401);
      return res.end(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ text: "Review passed." }],
        }),
      );
    }
    if (req.method !== "GET") posts++;
    res.end(
      JSON.stringify(
        req.url.includes("/files")
          ? [{ filename: "src/a.ts", patch: "+1" }]
          : {
              title: "First change",
              head: { sha: commit("abc"), repo: { full_name: "org/repo" } },
              base: { sha: "def" },
              changed_files: 1,
            },
      ),
    );
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  const { origin, code, post } = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_NEW_RELIC_KEY: "test",
  });
  const cookie = (await post("/api/v1/pair", { code })).headers
    .get("set-cookie")
    .split(";")[0];
  const data = { repo: "org/repo", number: 8, key: "trial-0001" };
  const submit = async (body) => post("/api/v1/trials", body, cookie);
  const state = async () =>
    await (
      await fetch(origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const wait = async (target) => {
    for (let i = 0; i < 80; i++) {
      const s = await state();
      if (s.runs[0].state === target) return s;
      await delay(60);
    }
    assert.fail("timeout " + target);
  };
  const id = (await (await submit(data)).json()).id;
  assert.equal((await state()).runs[0].id, id);
  assert.equal((await (await submit(data)).json()).id, id);
  assert.equal((await submit({ ...data, number: 9 })).status, 409);
  assert.equal((await wait("Blocked")).problems.length, 1);
  fail = false;
  await submit({ ...data, key: "trial-0002" });
  const done = await wait("Done");
  assert.equal(done.runs.length, 2);
  assert.equal(done.problems.length, 0);
  assert.equal(done.runs[0].sha, commit("abc"));
  assert.equal(done.runs[0].result, "Review passed.");
  assert.equal(posts, 0);
  assert.equal(requests, 2);
});
