import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { personal, until } from "./subscription-fixture.mjs";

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
async function setup(t, provider) {
  const paths = [];
  const api = await personal(t, {}, (req, res) => {
    paths.push(req.method + " " + req.url);
    res.end(
      JSON.stringify(
        req.url.includes("/files?")
          ? [{ filename: "a", patch: "+diff sample" }]
          : {
              title: "Check",
              state: "open",
              draft: false,
              head: { sha: "abc", repo: { full_name: "org/billing" } },
              base: { sha: "def" },
              changed_files: 1,
            },
      ),
    );
  });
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
  await api.call("assistant", { message, personal: choice }, 400);
  await api.action(provider, "confirm", { identity });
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
    assert.deepEqual(api.requests, [], "no server API fallback");
    assert.deepEqual(api.other, []);
    assert(paths.every((p) => p.startsWith("GET /repos/org/billing/pulls/")));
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
        assert.equal(turns[0].input, message);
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
  test("P23B · a PR trial waits for the busy profile and rechecks the account", async (t) => {
    const api = await setup(t, "codex");
    const turn = crypto.randomUUID();
    const chatting = api.call(
      "assistant",
      { message, personal: { ...api.choice, model: "slow" }, turn },
      409,
    );
    const first = await until(() => api.turns()[0]);
    const { id } = await api.call("trials", trial(api.choice), 200);
    await until(
      () => api.sql("select state from runs where id=" + id) === "Reviewing",
    );
    await new Promise((resolve) => setTimeout(resolve, 480));
    assert.equal(api.turns().length, 1);
    assert.equal(api.sql("select state from runs where id=" + id), "Reviewing");
    await api.call("assistant/stop", { turn }, 200);
    await chatting;
    await until(() => gone(first.pid));
    await api.wait(id);
    assert.equal(api.turns().length, 2);
    const run = (await api.snapshot()).runs.find((r) => r.id === id);
    assert.equal(run.provider, "codex");
    assert.equal(run.personalModel, "default");
    assert.equal(api.sql("select count(*) from problems"), "0");
    api.original();
  });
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
