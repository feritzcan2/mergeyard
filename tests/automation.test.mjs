// Automation is on unless someone chose otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

test("Automation — the first workflow of a project starts it, unless the project chose to stay manual", async (t) => {
  // GitHub without pull requests.
  const scans = [];
  const github = createServer((req, res) => {
    scans.push(req.url);
    res.end("[]");
  }).listen(0, "127.0.0.1");
  await once(github, "listening");
  t.after(() => github.close());
  const api = await server(
    t,
    { MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + github.address().port },
    false,
  );
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const send = async (path, body, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/" + path, body, cookie)).status,
      status,
      path + " " + JSON.stringify(body),
    );
  const projects = async () =>
    Object.fromEntries(
      (
        await (
          await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
        ).json()
      ).projects.map((p) => [p.repo.slice(4), p.enabled]),
    );
  const step = { id: "ask", name: "Ask", type: "approval" };
  const save = (repo, version) =>
    send("workflows", {
      repo,
      version,
      flow: {
        entry: "ask",
        steps: [{ ...step, instructions: "Proceed? " + version }],
      },
    });
  const [usual, manual, back, old] = ["usual", "manual", "back", "old"].map(
    (name) => "org/" + name,
  );
  for (const repo of [usual, manual, back, old])
    await send("projects", { repo });
  // Nobody chose, and nothing can start without a workflow.
  assert.deepEqual(await projects(), {
    usual: null,
    manual: null,
    back: null,
    old: null,
  });
  await send("policy", { repo: usual, watch: true }, 409);
  assert.deepEqual(scans, []);

  await save(usual, 0);
  // A project that chose to stay manual keeps its choice.
  await send("policy", { repo: manual, watch: false });
  await save(manual, 0);
  // The choice can be taken back while there is no workflow.
  await send("policy", { repo: back, watch: false });
  assert.equal((await projects()).back, 0);
  await send("policy", { repo: back, watch: true });
  assert.equal((await projects()).back, null);
  await save(back, 0);
  assert.deepEqual(await projects(), {
    usual: 1,
    manual: 0,
    back: 1,
    old: null,
  });
  // The started projects are read on GitHub, and only they.
  for (let i = 0; i < 100; i++) {
    if (["usual", "back"].every((n) => scans.some((u) => u.includes(n)))) break;
    await delay(50);
  }
  assert.deepEqual([...new Set(scans.map((u) => u.split("/")[3]))].sort(), [
    "back",
    "usual",
  ]);

  // Later versions change nothing: a stopped project stays stopped.
  await send("policy", { repo: usual, watch: false });
  await save(usual, 1);
  await send("policy", { repo: manual, watch: true });
  await save(manual, 1);
  // A project of an earlier version has a workflow and never chose. An update
  // starts nothing there.
  execFileSync("sqlite3", [
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    ".timeout 2000",
    `INSERT INTO workflows SELECT '${old}',version,body FROM workflows WHERE repo='${back}'`,
  ]);
  await save(old, 1);
  assert.deepEqual(await projects(), {
    usual: 0,
    manual: 1,
    back: 1,
    old: null,
  });
});
