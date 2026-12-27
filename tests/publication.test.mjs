import { acceptHeld, server, addAgent, commit } from "./fixture.mjs";
import test from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

test("P03 P09 P14 — opt-in, restart, cancellation and head race", async (t) => {
  let failSecondPage = true,
    head = "old",
    pending = false,
    change = false;
  const mock = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const pr = {
      number: 1,
      user: { login: "alice" },
      head: { sha: commit(head), repo: { full_name: "org/repo" } },
      title: "PR",
      base: { sha: "main" },
      state: "open",
      draft: false,
      changed_files: 2,
    };
    const send = (data) => res.end(JSON.stringify(data));
    if (req.url === "/user")
      return send({
        id: req.headers.authorization === "Bearer rotated" ? 84 : 42,
      });
    if (req.url === "/v1/models/fixture")
      return send({ type: "model", id: "fixture" });
    if (req.url === "/v1/messages") {
      let input = "";
      req.setEncoding("utf8");
      for await (const buf of req) input += buf;
      if (pending) return;
      if (change) head = "new";
      return send({
        stop_reason: "end_turn",
        content: [
          {
            text: JSON.parse(input).system.includes("boolean answer")
              ? JSON.stringify({ answer: true, report: "Fine" })
              : "trial",
          },
        ],
      });
    }
    if (failSecondPage && req.url.includes("/pulls?")) {
      if (req.url.endsWith("&page=2")) {
        res.statusCode = 503;
        return send({});
      }
      return send(
        Array.from({ length: 100 }, (_, i) => ({ ...pr, number: i + 1 })),
      );
    }
    if (req.url.includes("/pulls?"))
      return send([
        pr,
        { ...pr, number: 12, user: { login: "BOB" } },
        { ...pr, number: 13, user: null },
        { ...pr, number: 8, head: { ...pr.head, sha: commit("initial") } },
        { ...pr, number: 9, draft: true },
        {
          ...pr,
          number: 10,
          head: { ...pr.head, repo: { full_name: "fork/repo" } },
        },
      ]);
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
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_GITHUB_TOKEN: "test",

    MERGEYARD_NEW_RELIC_KEY: "test",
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
      if (await acceptHeld(api, cookie, s.runs)) continue;
      if (matches(s)) return s;
      await delay(80);
    }
    assert.fail("timeout " + JSON.stringify(s));
  };
  const empty = await wait(() => true);
  assert.deepEqual(empty.projects, []);
  assert.deepEqual(empty.runs, []);
  assert.deepEqual(empty.problems, []);
  await send("connections", {
    key: "MERGEYARD_GITHUB_WRITE_TOKEN",
    value: "publisher",
  });
  const repo = "org/repo";
  await send("projects", { repo, excluded: ["bob"] });
  assert.equal(
    (await api.post("/api/v1/projects", { repo: "ORG/REPO" }, cookie)).status,
    409,
  );
  await send("trials", { repo, number: 1, key: "first-run" });
  await wait((s) => s.runs[0].state === "Done");
  const actor = await addAgent(api, cookie);
  await send("workflows", {
    repo,
    version: 0,
    flow: {
      entry: "review",
      steps: [
        { id: "review", name: "Reviewer", actor, agent: "read", publish: true },
      ],
    },
  });
  await send("policy", { repo, watch: true, publish: true });
  const incomplete = await wait((s) => s.projects[0].error);
  assert(!incomplete.projects[0].seeded);
  assert.equal(incomplete.runs.length, 1);
  failSecondPage = false;
  assert.equal((await wait((s) => s.projects[0].seeded)).runs.length, 1);
  api = await api.restart();
  cookie = await pair();
  head = "second";
  const first = await wait(
    (s) => s.runs[0].sha === commit("second") && s.runs[0].state === "Done",
  );
  assert.equal(first.runs.length, 2);
  pending = true;
  head = "third";
  const current = await wait((s) => s.runs[0].state === "Preparing");
  assert.equal(current.runs[0].scope, 1);
  await send("projects", { repo, revision: 1, excluded: ["Bob", "CAROL"] });
  const edited = await wait((s) => s.projects[0].revision === 2);
  assert.equal(edited.runs[0].scope, 1);
  assert.equal(edited.runs[0].state, "Preparing");
  assert.equal(edited.projects[0].excluded, "bob,carol");
  assert.equal(
    (
      await api.post(
        "/api/v1/projects",
        { repo, revision: 1, excluded: [] },
        cookie,
      )
    ).status,
    409,
  );
  assert(edited.runs.every((r) => r.number === 1));
  await send("runs/" + current.runs[0].id + "/cancel", {});
  await wait((s) => s.runs[0].state === "Cancelled");
  pending = false;
  change = true;
  head = "fourth";
  await wait((s) => s.runs[0].state === "Superseded");
  change = false;
  await send("policy", { repo, watch: true, publish: false });
  head = "private";
  await wait(
    (s) => s.runs[0].sha === commit("private") && s.runs[0].state === "Done",
  );
  await send("policy", { repo, watch: false, publish: false });
  head = "while-disabled";
  await send("policy", { repo, watch: true, publish: true });
  const resumed = await wait((s) => s.projects[0].seeded);
  assert.equal(resumed.runs[0].scope, 2);
  assert.equal(resumed.runs[0].sha, commit("private"));
  assert(resumed.runs.every((r) => r.number === 1));
});
