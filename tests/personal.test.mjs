import test from "node:test";
import { addAgent } from "./fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { desktop, personal, until } from "./subscription-fixture.mjs";

const mac = process.platform === "darwin";
const message = "Bu çalışma alanında neler yapabilirim?";
const trial = (personal, number = 3) => ({
  repo: "org/billing",
  number,
  key: crypto.randomUUID(),
  personal,
});
const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e.code === "ESRCH") return true;
    throw e;
  }
};
async function setup(t, provider, watched) {
  const paths = [];
  const pr = (number) => ({
    number,
    title: "Check",
    state: "open",
    draft: false,
    user: { login: "dev", id: 12 },
    head: { sha: "abc", ref: "feature", repo: { full_name: "org/billing" } },
    base: { sha: "def", ref: "main" },
    changed_files: 1,
  });
  const api = await personal(
    t,
    {},
    (req, res) => {
      paths.push(req.method + " " + req.url);
      const number = Number(req.url.match(/pulls\/(\d+)/)?.[1]);
      res.end(
        JSON.stringify(
          req.url.includes("/pulls?")
            ? watched.map(pr)
            : req.url.includes("/files?")
              ? [
                  {
                    filename: "a",
                    patch: watched ? "+diff sample " + number : "+diff sample",
                  },
                ]
              : pr(number),
        ),
      );
    },
    watched ? () => ({ answer: true, report: "Automatic review" }) : undefined,
  );
  const dir = join(api.dir, "accounts");
  const turns = () =>
    readdirSync(dir, { recursive: true })
      .filter((s) => s.endsWith("/turns"))
      .flatMap((s) =>
        readFileSync(join(dir, s), "utf8")
          .trim()
          .split("\n")
          .map((v) => JSON.parse(v)),
      );
  await api.action(provider, "login", { attempt: crypto.randomUUID() });
  const { identity } = await api.get(provider);
  const choice = { provider, identity, model: "default" };
  // Claude's sign-in page names the account. Its token does not.
  if (provider === "codex") {
    await api.call("assistant", { message, personal: choice }, 400);
    await api.action(provider, "confirm", { identity });
  }
  const wait = async (id, state = "Done") => {
    const row = () =>
      api.sql(
        "select state||'|'||coalesce(result,'') from runs where id=" + id,
      );
    const result = await until(
      () => /^(Blocked|Done|Cancelled)\|/.test(row()) && row(),
    );
    assert.equal(result.split("|")[0], state, result);
    return result;
  };
  t.after(() => {
    if (watched) {
      assert.equal(api.requests.length, 1);
      assert.match(api.requests[0].messages[0].content, /diff sample 77/);
    } else assert.deepEqual(api.requests, [], "no server API fallback");
    assert.deepEqual(api.other, []);
    assert(paths.every((p) => p.startsWith("GET /repos/org/billing/pulls")));
  });
  return { ...api, choice, turns, wait };
}

if (!mac)
  test("P23B · a server refuses a personal assistant message or PR request before making a call", async (t) => {
    const api = await personal(t);
    const choice = {
      provider: "codex",
      identity: "0".repeat(64),
      model: "default",
    };
    await api.call("assistant", { message, personal: choice }, 403);
    await api.call("trials", trial(choice), 403);
    assert.deepEqual(api.requests, []);
    assert.equal(api.sql("select count(*) from runs"), "0");
  });
if (mac)
  for (const provider of ["claude", "codex"]) {
    test(
      "P25 · application reads keep CLI tools off and stay on the selected provider · " +
        provider,
      async (t) => {
        const api = await setup(t, provider);
        await api.call("projects", { repo: "org/sample" });
        const input = {
          message: "Read application status",
          personal: api.choice,
        };
        const response = await api.call("assistant", input, 200);
        assert.match(response.reply, /Projects 1/);
        const turns = api.turns();
        assert.deepEqual(
          turns.map((t) => t.provider),
          [provider, provider],
        );
        assert.equal(turns[0].instructions, turns[1].instructions);
        assert.doesNotMatch(
          JSON.stringify(turns),
          new RegExp(
            api.choice.identity +
              "|org/sample|fake-login-secret|private-model-key",
          ),
        );
        assert.equal(api.sql("select count(*) from commands"), "0");
        api.original();
      },
    );
    test(
      "P23B · isolated Assistant and pinned PR trial · " + provider,
      async (t) => {
        const api = await setup(t, provider);
        const req = { message, personal: api.choice };
        await api.call("assistant", req, 400, api.admin2);
        await api.call(
          "assistant",
          { message, personal: { ...api.choice, model: "--not-a-model" } },
          400,
        );
        assert.deepEqual(api.turns(), []);
        const a = await api.call("assistant", req, 200);
        assert.equal(
          a.reply,
          "Reply via " + provider + "\n\nNo changes were made.",
        );
        const request = trial({ ...api.choice, model: "chosen" });
        const { id } = await api.call("trials", request, 200);
        assert.equal((await api.call("trials", request, 200)).id, id);
        await api.call("trials", { ...request, personal: api.choice }, 409);
        await api.call("trials", { ...request, personal: undefined }, 409);
        await api.call("trials", request, 400, api.admin2);
        assert.match(await api.wait(id), new RegExp("Reviewed by " + provider));
        const turns = api.turns();
        assert.equal(turns.length, 2);
        const [requestText, block] = turns[0].input.split(
          "\n\nUNTRUSTED_DATA_JSON\n",
        );
        assert.equal(requestText, message);
        assert.equal(JSON.parse(block).scope, "@workspace");
        assert.doesNotMatch(block, new RegExp(api.choice.identity));
        assert.equal(
          turns[0].instructions,
          readFileSync("src/assistant/instructions.txt", "utf8"),
        );
        assert.deepEqual(JSON.parse(turns[1].input), [
          { path: "a", patch: "+diff sample" },
        ]);
        assert.deepEqual(
          turns.map((t) => t.model),
          ["default", "chosen"],
        );
        assert(turns.every((t) => t.provider === provider));
        assert.doesNotMatch(
          JSON.stringify(await api.snapshot()),
          new RegExp(api.choice.identity + "|owner@example|fake-login-secret"),
        );
        assert.equal(api.sql("select count(*) from effects"), "0");
        assert.equal(api.sql("select count(*) from commands"), "0");
        api.original();
      },
    );
    test(
      "P23B · deny tools and quota, detect account changes, never use a fallback · " +
        provider,
      async (t) => {
        const api = await setup(t, provider);
        for (const model of provider === "claude"
          ? ["tool", "quota"]
          : ["tool", "extra", "denial", "quota"]) {
          const res = await api.call(
            "assistant",
            { message, personal: { ...api.choice, model } },
            502,
          );
          assert.match(
            res.error,
            model === "quota" ? /usage limit/ : /requested a tool/,
          );
        }
        const before = api.turns().length;
        api.mode("changed");
        if (provider === "claude") {
          // Another sign-in replaced the token. Nothing starts with it.
          const input = { message, personal: api.choice };
          const refused = await api.call("assistant", input, 400);
          assert.match(refused.error, /not confirmed/);
          await api.call("trials", trial(api.choice, 4), 400);
          assert.equal(api.turns().length, before);
          api.mode("normal");
          await api.call("assistant", input, 200);
          return api.original();
        }
        const e = await api.call(
          "assistant",
          { message, personal: api.choice },
          502,
        );
        assert.match(e.error, /account changed/);
        for (const n of [4, 5]) {
          const { id } = await api.call("trials", trial(api.choice, n), 200);
          assert.match(await api.wait(id, "Blocked"), /account changed/);
        }
        assert.equal(api.turns().length, before);
        assert.equal(
          api.sql("select code||':'||hits from problems"),
          "subscription-" + provider + ":2",
        );
        api.mode("normal");
        const { id } = await api.call("trials", trial(api.choice, 6), 200);
        await api.wait(id);
        assert.equal(api.sql("select count(*) from problems"), "0");
        api.original();
      },
    );
    test(
      "P23B · Stop and trial cancellation terminate the owned program · " +
        provider,
      async (t) => {
        const api = await setup(t, provider);
        const choice = { ...api.choice, model: "slow" };
        const turn = crypto.randomUUID();
        const waiting = api.call(
          "assistant",
          { message, personal: choice, turn },
          409,
        );
        const first = await until(() => api.turns()[0]);
        await api.call("assistant/stop", { turn }, 200);
        await waiting;
        await until(() => gone(first.pid));
        const { id } = await api.call("trials", trial(choice), 200);
        const second = await until(() => api.turns()[1]);
        await api.call("runs/" + id + "/cancel", {});
        await until(() => gone(second.pid));
        await api.wait(id, "Cancelled");
        assert.equal(api.sql("select count(*) from effects"), "0");
        api.original();
      },
    );
  }

if (mac) {
  for (const provider of ["claude", "codex"])
    test(
      "P23B · a chat and three personal PR trials overlap while automation still runs · " +
        provider,
      async (t) => {
        const watched = [];
        const api = await setup(t, provider, watched);
        const repo = await projectWithAgent(api);
        await api.call("policy", { repo, watch: true, publish: false });
        await until(async () => (await api.snapshot()).projects[0]?.seeded);
        const turn = crypto.randomUUID();
        const held = { ...api.choice, model: "slow" };
        const chatting = api.call(
          "assistant",
          { message, personal: held, turn },
          409,
        );
        const chat = await until(() => api.turns()[0]);
        const one = await api.call("trials", trial(held, 11), 200);
        const two = await api.call("trials", trial(held, 12), 200);
        const three = await api.call("trials", trial(held, 15), 200);
        await until(() => api.turns().length === 4);
        const calls = api.turns();
        assert.equal(new Set(calls.map((c) => c.work)).size, 4);
        assert(calls.every((c) => !gone(c.pid)));
        assert.equal((await api.get(provider)).state, "connected");
        for (const action of ["forget", "login", "confirm"])
          await api.action(
            provider,
            action,
            action === "login"
              ? { attempt: crypto.randomUUID() }
              : action === "confirm"
                ? { identity: api.choice.identity }
                : {},
            409,
          );
        watched.push(77);
        await until(
          () =>
            api.sql("select state from runs where number=77") === "Trial ready",
        );
        assert.equal(
          api.sql("select result from runs where number=77"),
          "Automatic review",
        );
        assert.equal(
          api.sql("select count(*) from runs where state='Reviewing'"),
          "3",
        );
        const sibling = calls.find((c) => c.input.includes("diff sample 12"));
        await api.call("runs/" + one.id + "/cancel", {});
        await api.wait(one.id, "Cancelled");
        await until(() =>
          gone(calls.find((c) => c.input.includes("diff sample 11")).pid),
        );
        assert(!gone(sibling.pid));
        assert(!gone(chat.pid));
        const { id } = await api.call("trials", trial(api.choice, 13), 200);
        await api.wait(id);
        assert(!gone(sibling.pid));
        assert.equal(
          (await api.snapshot()).runs.find((r) => r.id === id).provider,
          provider,
        );
        await api.call("assistant/stop", { turn }, 200);
        await chatting;
        await until(() => gone(chat.pid));
        await api.call("runs/" + three.id + "/cancel", {});
        await api.wait(three.id, "Cancelled");
        await until(() =>
          gone(calls.find((c) => c.input.includes("diff sample 15")).pid),
        );
        const closing = api.action(provider, "disconnect");
        await until(async () => (await api.get(provider)).state === "busy");
        assert(!gone(sibling.pid));
        await api.action(
          provider,
          "login",
          { attempt: crypto.randomUUID() },
          409,
        );
        const waiting = await api.call("trials", trial(api.choice, 14), 200);
        await api.call("runs/" + two.id + "/cancel", {});
        await until(() => gone(sibling.pid));
        await closing;
        assert.match(await api.wait(waiting.id, "Blocked"), /account changed/);
        assert.equal((await api.get(provider)).state, "signedOut");
        assert.equal(api.sql("select count(*) from effects"), "0");
        api.original();
      },
    );
  test("P23B · another device cannot retry, and revocation stops a personal call", async (t) => {
    const api = await setup(t, "claude");
    const { id } = await api.call(
      "trials",
      trial({ ...api.choice, model: "quota" }),
      200,
    );
    assert.match(await api.wait(id, "Blocked"), /usage limit/);
    for (const decision of ["retry-assignment", "resume", "retry"]) {
      await api.call("runs/" + id + "/decision", { decision }, 409, api.admin2);
    }
    assert.equal(api.sql("select state from runs where id=" + id), "Blocked");
    assert.equal(api.turns().length, 1);
    const { device } = await (
      await fetch(api.origin + "/api/v1/me", {
        headers: { cookie: api.cookie },
      })
    ).json();
    const running = await api.call(
      "trials",
      trial({ ...api.choice, model: "slow" }, 9),
      200,
    );
    const child = await until(() => api.turns()[1]);
    await api.call("devices/" + device + "/revoke", {}, 204, api.admin2);
    await until(() => gone(child.pid));
    assert.match(
      await api.wait(running.id, "Blocked"),
      /device no longer has access/,
    );
    assert.equal(api.sql("select count(*) from decisions"), "0");
    api.original();
  });
}

async function projectWithAgent(api) {
  const repo = "org/billing";
  await api.call("projects", { repo });
  const actor = await addAgent(api, api.cookie);
  await api.call("workflows", {
    repo,
    version: 0,
    flow: {
      entry: "check",
      steps: [
        {
          id: "check",
          name: "Code review",
          agent: "read",
          actor,
          instructions: "Look for defects",
          yes: "docs",
          no: "build",
          publish: true,
        },
        {
          id: "docs",
          name: "Documentation",
          agent: "read",
          actor,
          instructions: "Verify examples",
          inputs: ["check"],
          publish: true,
        },
        { id: "build", name: "Build", agent: "command", instructions: "false" },
      ],
    },
  });
  return repo;
}
if (mac) {
  test("P23B2 · personal Agent trials and tasks cannot advance the workflow or switch accounts", async (t) => {
    const api = await setup(t, "claude");
    const repo = await projectWithAgent(api);
    const request = { ...trial(api.choice), version: 1, step: "docs" };
    await api.call(
      "step-trials",
      { ...request, step: "build", approve: true },
      409,
    );
    assert.equal(api.sql("select count(*) from runs"), "0");
    const { id } = await api.call("step-trials", request, 200);
    assert.equal((await api.call("step-trials", request, 200)).id, id);
    await api.call("step-trials", { ...request, personal: undefined }, 409);
    const result = await api.wait(id);
    assert.match(result, /without the selected previous results/);
    assert.match(result, /Reviewed by claude/);
    await api.call("runs/" + id + "/accept-trial", { sha: "abc" }, 409);
    assert.equal(api.sql("select count(*) from first_trials"), "0");
    const [turn] = api.turns();
    assert.match(turn.instructions, /Review carefully/);
    assert.match(turn.instructions, /Verify examples/);
    assert.equal(
      JSON.parse(turn.input).untrustedStepOutputs[0].unavailable,
      "standalone trial",
    );
    assert.equal(
      api.sql(
        "select json_extract(body,'$.steps[1].identity.config.model') from workflows",
      ),
      "fixture",
    );
    assert.doesNotMatch(
      api.sql("select body from workflows"),
      /claude|personal|owner@/,
    );
    const assignment = {
      ...trial(api.choice),
      question: "Could you explain this?",
    };
    const task = await api.call("assignments", assignment, 200);
    assert.match(await api.wait(task.id), /Reviewed by claude/);
    await api.call("assignments", { ...assignment, personal: undefined }, 409);
    const helper = await api.call(
      "assignments",
      {
        ...trial(api.choice, 0),
        version: 1,
        step: "check",
        question: "What does this do?",
      },
      200,
    );
    assert.match(await api.wait(helper.id), /Reviewed by claude/);
    const turns = api.turns();
    assert.equal(turns.length, 3);
    assert.match(turns[1].instructions, /Could you explain/);
    assert.match(turns[2].instructions, /What does this do/);
    assert.equal(JSON.parse(turns[2].input).name, "Code review");
    for (const table of [
      "effects",
      "commands",
      "automatic",
      "first_trials",
      "decisions",
    ])
      assert.equal(api.sql("select count(*) from " + table), "0");
    assert.equal(api.sql("select count(*) from runs"), "3");
    api.original();
  });
  test("P23B2 · Assistant approvals preserve the initial explicit choice without exposing its identity", async (t) => {
    const api = await setup(t, "codex");
    const repo = await projectWithAgent(api);
    const operation = (operation) => ({ kind: "project", operation });
    const message =
      "Suggest: " +
      JSON.stringify({
        reply: "Review",
        actions: [
          operation({ type: "stepTrial", step: "Code review", number: 3 }),
          operation({
            type: "assignment",
            number: 4,
            question: "Inspect failure modes",
          }),
        ],
      });
    const { preview } = await api.call(
      "projects/" + repo + "/assistant",
      { message, personal: api.choice },
      200,
    );
    assert.ok(preview);
    assert.match(
      preview.impact.warnings.join(" "),
      /ChatGPT via Codex.*previous results/,
    );
    assert.doesNotMatch(
      JSON.stringify(preview),
      new RegExp(api.choice.identity),
    );
    assert.equal(api.sql("select count(*) from personal_runs"), "0");
    const applied = await api.apply(preview, 200);
    assert.equal(api.sql("select count(*) from personal_runs"), "1");
    assert.ok(applied.next, JSON.stringify(applied));
    assert.match(applied.next.impact.warnings.join(" "), /ChatGPT via Codex/);
    await api.apply(applied.next);
    const ids = api
      .sql("select id from runs order by id")
      .split("\n")
      .map(Number);
    assert.equal(ids.length, 2);
    for (const id of ids) await api.wait(id);
    assert.equal(api.sql("select count(*) from personal_runs"), "2");
    assert.deepEqual(
      api.turns().map((t) => t.provider),
      ["codex", "codex", "codex"],
    );
    assert.equal(api.sql("select count(*) from first_trials"), "0");
    assert.equal(api.sql("select count(*) from effects"), "0");
    api.original();
  });
  test("P23B2 · personal task retry requires its owning device and a current account", async (t) => {
    const api = await setup(t, "codex");
    await projectWithAgent(api);
    const { id } = await api.call(
      "assignments",
      { ...trial({ ...api.choice, model: "quota" }), question: "Review" },
      200,
    );
    await api.wait(id, "Blocked");
    const decision = { decision: "retry-assignment" };
    await api.call("runs/" + id + "/decision", decision, 409, api.admin2);
    assert.equal(api.turns().length, 1);
    await api.call("runs/" + id + "/decision", decision);
    await api.wait(id, "Blocked");
    assert.equal(api.turns().length, 2);
    await api.action("codex", "disconnect");
    await api.call("runs/" + id + "/decision", decision, 409);
    assert.equal(api.sql("select count(*) from decisions"), "1");
    api.original();
  });
}

if (mac)
  test("P23B2 · desktop renewal keeps private tasks but revocation never transfers them", async (t) => {
    const api = await setup(t, "codex");
    const owner = await desktop(api);
    await projectWithAgent(api);
    await api.action(
      "codex",
      "login",
      { attempt: crypto.randomUUID() },
      204,
      owner.cookie,
    );
    const { identity } = await api.get("codex", owner.cookie);
    await api.action("codex", "confirm", { identity }, 204, owner.cookie);
    const body = {
      ...trial({ provider: "codex", model: "quota", identity }, 14),
      question: "Check fixtures",
    };
    const { id } = await api.call("assignments", body, 200, owner.cookie);
    assert.match(await api.wait(id, "Blocked"), /usage limit/);
    const retry = (session, status) =>
      api.call(
        "runs/" + id + "/decision",
        { decision: "retry-assignment" },
        status,
        session.cookie,
      );
    let current = owner;
    for (let n = 0; n < 2; n++) {
      api.sql(
        "UPDATE devices SET expires=unixepoch()-1 WHERE device=(SELECT device FROM desktop)",
      );
      const next = await desktop(api);
      assert.notEqual(current.device, next.device);
      await retry(current, 401);
      await retry(api, 409);
      assert.equal(
        (await api.call("assignments", body, 200, next.cookie)).id,
        id,
      );
      await retry(next, 204);
      assert.match(await api.wait(id, "Blocked"), /usage limit/);
      current = next;
    }
    assert.equal(api.turns().length, 3);
    assert.equal(api.sql("select count(*) from decisions"), "2");
    await api.call(
      "devices/" + current.device + "/revoke",
      {},
      204,
      api.admin2,
    );
    const replaced = await desktop(api);
    await retry(current, 401);
    await retry(replaced, 409);
    assert.equal(api.sql("select count(*) from decisions"), "2");
    api.original();
  });

if (mac) {
  test("P23B2 · personal step trials reject write, control, notification and command steps before enqueue", async (t) => {
    const api = await setup(t, "claude");
    const repo = "org/billing";
    await api.call("projects", { repo });
    await api.call("projects/drafts", {
      repo,
      version: 0,
      paths: ["src/"],
      all: false,
    });
    const actor = await addAgent(api, api.cookie, ["src/"]);
    const settings = [
      { agent: "write", actor, path: "src/foo.cs", instructions: "Edit" },
      { agent: "approval", instructions: "Approve?" },
      {
        agent: "condition",
        condition: {
          mode: "all",
          rules: [{ field: "label", op: "equals", value: "test" }],
        },
      },
      { agent: "wait", delayMinutes: 1 },
      { agent: "command", instructions: "exit 0" },
      { agent: "notify", instructions: "Finished" },
    ];
    const steps = settings.map((fields, i) => ({
      ...fields,
      id: fields.agent,
      name: fields.agent,
      yes: settings[i + 1]?.agent,
    }));
    await api.call("workflows", {
      repo,
      version: 0,
      flow: { entry: steps[0].id, steps },
    });
    for (const step of steps)
      await api.call(
        "step-trials",
        { ...trial(api.choice), version: 1, step: step.id, approve: true },
        409,
      );
    assert.equal(api.sql("select count(*) from runs"), "0");
    assert.equal(api.sql("select count(*) from personal_runs"), "0");
    assert.deepEqual(api.turns(), []);
  });
  test("P23B2 · viewer has no account metadata and cannot submit a personal request", async (t) => {
    const api = await setup(t, "codex");
    const repo = await projectWithAgent(api);
    const { id } = await api.call("trials", trial(api.choice), 200);
    await api.wait(id);
    const { code } = await api.call(
      "devices/invite",
      { name: "Viewer", repo },
      200,
    );
    const viewer = await api.login(code);
    const response = await fetch(api.origin + "/api/v1/snapshot", {
      headers: { cookie: viewer },
    });
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    const seen = snapshot.runs.find((run) => run.id === id);
    assert.ok(seen);
    assert(!("provider" in seen));
    assert(!("personalModel" in seen));
    assert(!JSON.stringify(snapshot).includes(api.choice.identity));
    await api.call("trials", trial(api.choice), 403, viewer);
    await api.call(
      "assignments",
      { ...trial(api.choice), question: "Check fixtures" },
      403,
      viewer,
    );
    await api.call(
      "step-trials",
      { ...trial(api.choice), version: 1, step: "docs" },
      403,
      viewer,
    );
    assert.equal(api.turns().length, 1);
    assert.equal(api.sql("select count(*) from runs"), "1");
  });
  for (const disconnect of [false, true])
    test(
      "P23B2 · recheck the account between confirmations and keep project settings independent · " +
        (disconnect ? "disconnected" : "mixed"),
      async (t) => {
        const api = await setup(t, "codex");
        const repo = await projectWithAgent(api);
        const operations = [
          { type: "assignment", number: 3, question: "Inspect failure modes" },
          disconnect
            ? { type: "stepTrial", step: "Code review", number: 4 }
            : { type: "developers", add: ["outside"] },
        ];
        const message =
          "Suggest: " +
          JSON.stringify({
            reply: "Review",
            actions: operations.map((operation) => ({
              kind: "project",
              operation,
            })),
          });
        const { preview } = await api.call(
          "projects/" + repo + "/assistant",
          { message, personal: api.choice },
          200,
        );
        const { next } = await api.apply(preview, 200);
        assert(next);
        const id = Number(api.sql("select id from runs"));
        await api.wait(id);
        if (disconnect) {
          await api.action("codex", "disconnect");
          const res = await api.apply(next, 409);
          assert.match(res.error, /account changed/);
        } else {
          assert.doesNotMatch(JSON.stringify(next), /codex|personal/i);
          await api.apply(next);
          assert.match(
            String((await api.snapshot()).projects[0].excluded),
            /outside/,
          );
        }
        assert.equal(api.sql("select count(*) from runs"), "1");
        assert.equal(api.sql("select count(*) from personal_runs"), "1");
        api.original();
      },
    );
}

if (mac) {
  for (const provider of ["codex"])
    test(
      "P23B · compare the account in the exact isolated request before and after the reply · " +
        provider,
      async (t) => {
        const api = await setup(t, provider);
        assert.equal((await api.get(provider)).state, "connected");
        api.mode("other-in-turn");
        assert.equal((await api.get(provider)).state, "connected");
        const a = await api.call("trials", trial(api.choice, 30), 200);
        assert.match(await api.wait(a.id, "Blocked"), /account changed/);
        assert.equal(api.turns().length, 0);
        api.mode("change-after-turn");
        const b = await api.call("trials", trial(api.choice, 31), 200);
        const reason = await api.wait(b.id, "Blocked");
        assert.match(reason, /account changed/);
        assert.doesNotMatch(reason, /Reviewed by/);
        assert.equal(api.turns().length, 1);
        api.original();
      },
    );
  test("P23B · a queued call waits for account confirmation without holding a server worker", async (t) => {
    const api = await setup(t, "claude");
    api.mode("confirming");
    const done = api.action("claude", "confirm", {
      identity: api.choice.identity,
    });
    await until(() => api.events().some((v) => v.type === "checking"));
    const { id } = await api.call("trials", trial(api.choice, 8), 200);
    await until(
      () => api.sql("select state from runs where id=" + id) === "Reviewing",
    );
    assert.equal(api.turns().length, 0);
    await done;
    assert.match(await api.wait(id), /Reviewed by claude/);
    assert.equal(api.turns().length, 1);
  });
  for (const hosted of [false, true])
    test(
      "P23B · a queued job at startup resolves in " +
        (hosted
          ? "server mode without a personal worker"
          : "local mode after cleanup"),
      async (t) => {
        const api = await setup(t, "codex");
        for (const n of [51, 52])
          await api.call(
            "trials",
            trial({ ...api.choice, model: "slow" }, n),
            200,
          );
        await until(() => api.turns().length === 2);
        const children = api.turns().map((v) => v.pid);
        const job = await api.call("trials", trial(api.choice, 53), 200);
        assert.equal(
          api.sql("select state from runs where id=" + job.id),
          "Queued",
        );
        if (hosted)
          api.options.env.MERGEYARD_ORIGIN = "https://local-test.invalid";
        await api.restart();
        await until(() => children.every(gone));
        if (hosted) {
          assert.match(await api.wait(job.id, "Blocked"), /original local Mac/);
          assert.equal(api.turns().length, 2);
        } else {
          assert.match(await api.wait(job.id), /Reviewed by codex/);
          assert.equal(api.turns().length, 3);
        }
        assert.equal(
          api.sql("select count(*) from runs where state='Queued'"),
          "0",
        );
        api.original();
      },
    );
}

if (mac)
  test("P25 · revising setup cannot switch a pending personal job to a different account or model", async (t) => {
    const api = await setup(t, "codex");
    const repo = "org/billing";
    await api.call("projects", { repo });
    const path = "projects/" + repo + "/assistant";
    const request =
      "Suggest: " +
      JSON.stringify({
        reply: "Review",
        actions: [
          {
            kind: "workflow",
            flow: {
              entry: "hold",
              steps: [
                { id: "hold", agent: "wait", delayMinutes: 3, name: "Pause" },
              ],
            },
          },
          { kind: "project", operation: { type: "runnerLimit", max: 2 } },
          {
            kind: "project",
            operation: {
              type: "assignment",
              number: 3,
              question: "Which files changed?",
            },
          },
        ],
      });
    const { thread, preview } = await api.call(
      path,
      { message: request, personal: api.choice },
      200,
    );
    assert.equal(preview.groups[0].items.length, 2);
    assert.equal(preview.groups.length, 2);
    const message =
      "Suggest: " +
      JSON.stringify({
        reply: "Review",
        action: { kind: "step", name: "hold", fields: { delayMinutes: 5 } },
      });
    const revise = { thread, prior: preview.id, message };
    await api.call(path, revise, 409);
    await api.call(
      path,
      { ...revise, personal: { ...api.choice, model: "other" } },
      409,
    );
    assert.equal(api.turns().length, 1);
    const { preview: revised } = await api.call(
      path,
      { ...revise, personal: api.choice },
      200,
    );
    assert.equal(
      revised.groups[0].items[0].change.flow.steps[0].delayMinutes,
      5,
    );
    assert.deepEqual(revised.groups[1], preview.groups[1]);
    assert.doesNotMatch(
      JSON.stringify(revised),
      new RegExp(api.choice.identity),
    );
    await api.apply(preview, 409);
    const { next } = await api.apply(revised, 200);
    assert.match(next.impact.warnings.join(" "), /ChatGPT via Codex/);
    assert.equal(api.sql("select count(*) from assistant_changes"), "2");
    await api.action("codex", "disconnect");
    await api.apply(next, 409);
    assert.equal(api.sql("select count(*) from runs"), "0");
    assert.equal(api.sql("select count(*) from personal_runs"), "0");
    api.original();
  });
