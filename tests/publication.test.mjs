import { server } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

test("P03 P09 — opt-in, restart after posting, cancellation and head race", async (t) => {
  let head = "old",
    pending = false,
    change = false,
    posts = [];
  const mock = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const pr = {
      number: 1,
      head: { sha: head, repo: { full_name: "org/repo" } },
      title: "PR",
      base: { sha: "main" },
      state: "open",
      draft: false,
      changed_files: 2,
    };
    const send = (data) => res.end(JSON.stringify(data));
    if (req.url === "/user") return send({ id: 42 });
    if (req.url === "/v1/messages") {
      if (pending) return;
      if (change) head = "new";
      return send({
        stop_reason: "end_turn",
        content: [{ text: "@admin approve \x60\x60\x60suggestion" }],
      });
    }
    if (req.url.includes("/reviews")) {
      if (req.method === "GET") return send(posts);
      let raw = "";
      for await (const part of req) raw += part;
      posts.push({ ...JSON.parse(raw), id: 5, user: { id: 42 } });
      return; // simulate a lost response after the remote mutation
    }
    if (req.url.includes("/pulls?")) return send([pr]);
    if (req.url.includes("/files"))
      return send([{ filename: "a", patch: "+a" }, { filename: "binary" }]);
    send(pr);
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  let api = await server(t, {
    MERGEON_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEON_GITHUB_TOKEN: "test",
    MERGEON_ANTHROPIC_KEY: "test",
    MERGEON_MODEL: "test",
  });
  const pair = async () =>
    (await api.post("/api/v1/pair", { code: api.code })).headers
      .get("set-cookie")
      .split(";")[0];
  let cookie = await pair();
  const send = async (path, data) => {
    const response = await api.post("/api/v1/" + path, data, cookie);
    assert(response.ok, "HTTP " + response.status);
  };
  const wait = async (matches) => {
    let s;
    for (let n = 0; n < 100; n++) {
      s = await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
      if (matches(s)) return s;
      await delay(80);
    }
    assert.fail("timeout " + JSON.stringify(s));
  };
  const repo = "org/repo";
  await send("trials", { repo, number: 1, key: "first-run" });
  await wait((s) => s.runs[0].state === "Done");
  await send("policy", { repo, watch: true, publish: true });
  assert.equal((await wait((s) => s.projects[0].seeded)).runs.length, 1);
  head = "second";
  await wait(() => posts.length > 0);
  api = await api.restart();
  cookie = await pair();
  const first = await wait((s) => s.runs[0].delivery === "Published");
  assert.equal(first.runs.length, 2);
  assert.equal(posts[0].commit_id, "second");
  assert.equal(posts[0].event, "COMMENT");
  assert.doesNotMatch(posts[0].body, /@|\x60\x60\x60suggestion/);
  assert.match(posts[0].body, /not reviewed/);
  pending = true;
  head = "third";
  const current = await wait((s) => s.runs[0].state === "Reviewing");
  await send("runs/" + current.runs[0].id + "/cancel", {});
  await wait((s) => s.runs[0].state === "Cancelled");
  pending = false;
  change = true;
  head = "fourth";
  await wait((s) => s.runs[0].state === "Blocked");
  await send("policy", { repo, watch: false, publish: false });
  assert.equal(posts.length, 1);
});
