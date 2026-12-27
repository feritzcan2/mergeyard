import { test } from "node:test";
import assert from "node:assert/strict";
import { watchSetup } from "./watch-fixture.mjs";
import { until, turns } from "./subscription-fixture.mjs";

const mac = process.platform === "darwin";
test(
  "Desktop monitoring is explicit and bound to this version, device and Claude account",
  { skip: !mac },
  async (t) => {
    const { api, actor, repo, workflow, pr, calls, consent } =
      await watchSetup(t);
    const watch = (input = consent, code = 204, who = actor.cookie) =>
      api.call("local-watch", input, code, who);
    const pulls = async (name) =>
      fetch(api.origin + "/api/v1/projects/" + name + "/pulls", {
        headers: { cookie: actor.cookie },
      });
    assert.equal((await pulls("org/not-selected")).status, 400);
    assert.deepEqual(calls, []);
    const list = await (await pulls(repo)).json();
    assert.deepEqual(list.pulls, [
      { number: 1, title: pr.title, reason: "" },
      { number: 2, title: pr.title, reason: "Draft" },
    ]);
    assert.equal(api.sql("select count(*) from seen"), "0");
    assert.equal(api.sql("select count(*) from runs"), "0");
    await watch(consent, 409, api.cookie);
    await watch({ ...consent, version: 2 }, 409);
    await watch({ ...consent, identity: "f".repeat(64) }, 400);
    await api.call("policy", { repo, watch: true, publish: false }, 409);
    await watch({ ...consent, daily: 1 });
    await watch(consent, 409);
    await api.call("policy", { repo, watch: true, publish: true }, 409);
    await until(() => api.sql("select seeded from policies") === "1");
    assert.equal(api.sql("select count(*) from runs"), "0");
    assert.equal((await api.snapshot()).projects[0].localWatch, 1);
    assert(!JSON.stringify(await api.snapshot()).includes(consent.identity));
    await api.call("workflows", { ...workflow, version: 1 }, 409);
    pr.head.sha = "c".repeat(40);
    await until(
      () =>
        api.sql(
          "select count(*) from runs where state in ('Done','Trial ready','Blocked')",
        ) === "1",
    );
    const [run] = (await api.snapshot()).runs;
    assert.match(run.state, /^(Done|Trial ready)$/, run.result);
    assert.equal(run.automatic, 1);
    assert.equal(run.sha, pr.head.sha);
    assert.equal(turns(api).filter((t) => t.provider === "claude").length, 1);
    assert.equal(api.sql("select count(*) from effects"), "0");
    assert.equal(run.state, "Trial ready");
    await api.call(
      "runs/" + run.id + "/accept-trial",
      { sha: run.sha },
      409,
      api.cookie,
    );
    await api.call(
      "runs/" + run.id + "/accept-trial",
      { sha: run.sha },
      204,
      actor.cookie,
    );
    assert.equal(api.sql("select state from runs"), "Done");
    assert.equal(turns(api).length, 1);
    pr.head.sha = "d".repeat(40);
    await until(() => api.sql("select count(*) from seen") === "3");
    assert.match(api.sql("select error from policies"), /Daily workflow limit/);
    assert.equal(api.sql("select count(*) from runs"), "1");
    assert.equal(api.requests.length, 0);
    await api.call("policy", { repo, watch: false, publish: false });
    assert.equal(api.sql("select count(*) from local_watches"), "0");
    assert.equal(api.sql("select enabled from policies"), "0");
    await watch();
    api.sql(
      "UPDATE devices SET revoked=unixepoch() WHERE device='" +
        actor.device +
        "'",
    );
    assert.equal(api.sql("select count(*) from local_watches"), "0");
    assert.equal(api.sql("select enabled from policies"), "0");
    assert(calls.every((c) => c.startsWith("GET /repos/" + repo + "/pulls")));
    api.original();
  },
);
test(
  "A Codex agent cannot opt into the Claude desktop monitor",
  { skip: !mac },
  async (t) => {
    const { api, actor, consent } = await watchSetup(t, "codex");
    await api.call("local-watch", consent, 409, actor.cookie);
    assert.equal(api.sql("select count(*) from local_watches"), "0");
    assert.deepEqual(turns(api), []);
  },
);

test(
  "Restoring Claude access takes a new baseline and will not queue a backlog",
  { skip: !mac },
  async (t) => {
    const { api, actor, consent, pr } = await watchSetup(t);
    await api.call("local-watch", consent, 204, actor.cookie);
    await until(() => api.sql("select seeded from policies") === "1");
    await api.action("claude", "disconnect", {}, 204, actor.cookie);
    await until(() =>
      /monitoring paused/.test(api.sql("select error from policies")),
    );
    assert.equal(api.sql("select seeded from policies"), "0");
    pr.head.sha = "e".repeat(40);
    await api.action(
      "claude",
      "login",
      { attempt: crypto.randomUUID() },
      204,
      actor.cookie,
    );
    const { identity } = await api.get("claude", actor.cookie);
    assert.equal(identity, consent.identity);
    await api.action("claude", "confirm", { identity }, 204, actor.cookie);
    await until(() => api.sql("select seeded from policies") === "1");
    assert.equal(api.sql("select count(*) from runs"), "0");
    pr.head.sha = "8".repeat(40);
    await until(
      () =>
        api.sql("select count(*) from runs where state='Trial ready'") === "1",
    );
    assert.equal(api.sql("select sha from runs"), pr.head.sha);
    assert.equal(api.requests.length, 0);
    api.original();
  },
);

// Review with the desktop account, then a fix that needs no device.
async function fixing(api, agent, flow) {
  await api.call("agents", {
    version: 0,
    name: "Developer",
    agent: { ...agent, fullRepository: true },
  });
  const actor = (await api.snapshot()).agents.find(
    (a) => a.name === "Developer",
  ).id;
  await api.call("projects/drafts", {
    repo: "org/billing",
    version: 0,
    all: true,
    paths: [],
    branchPush: "auto",
  });
  flow.steps[0].no = flow.steps[0].yes = "fix";
  flow.steps.push(
    {
      id: "fix",
      name: "Fix",
      agent: "write",
      actor,
      instructions: "Fix it.",
      yes: "test",
    },
    {
      id: "test",
      name: "Test",
      agent: "command",
      instructions: "true",
      yes: "push",
    },
    { id: "push", name: "Push", agent: "proposal", pushToBranch: true },
  );
}
test(
  "Claude Code can review here, fix in the VM and publish only after its own opt-in",
  { skip: !mac },
  async (t) => {
    const { api, actor, consent, pr } = await watchSetup(t, "claude", fixing);
    const watch = (input, code) =>
      api.call("local-watch", input, code, actor.cookie);
    const refused = await watch({ ...consent, publish: true }, 409);
    assert.match(refused.error, /cannot write code yet/);
    await api.call("coding-token", {}, 204, actor.cookie);
    await watch({ ...consent, publish: true }, 204);
    assert.equal(api.sql("select publish from projects"), "1");
    await until(() => api.sql("select seeded from policies") === "1");
    pr.head.sha = "c".repeat(40);
    const review = await until(async () =>
      (await api.snapshot()).runs.find((r) => r.state === "Trial ready"),
    );
    await api.call(
      "runs/" + review.id + "/accept-trial",
      { sha: review.sha },
      204,
      actor.cookie,
    );
    const fix = await until(async () =>
      (await api.snapshot()).runs.find((r) => r.step === "fix"),
    );
    // The desktop account stays with the review. It never publishes.
    assert.equal(
      api.sql(
        "select b.step||a.publish from automatic a join bindings b on b.run=a.run order by b.run",
      ),
      "check0\nfix0",
    );
    assert.equal(fix.provider ?? null, null);
    assert.equal(turns(api).length, 1);
    assert.equal(api.requests.length, 0);
    await api.call("policy", {
      repo: "org/billing",
      watch: false,
      publish: false,
    });
    assert.equal(api.sql("select publish from projects"), "0");
    await watch(consent, 204);
    assert.equal(api.sql("select publish from projects"), "0");
    api.original();
  },
);
