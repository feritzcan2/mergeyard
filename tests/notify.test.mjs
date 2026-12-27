import { acceptHeld, server, addAgent, commit } from "./fixture.mjs";
import { createServer } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
test("P03 — mapped DM, publication opt-in, account reuse and lost acknowledgement", async (t) => {
  const repo = "org/repo",
    posts = [];
  let opened = 0,
    pauseAtNotice = false;
  let head = "seed",
    account = 7,
    hang = false,
    reject = false,
    found = true,
    disappear = false;
  const mock = createServer(async (req, res) => {
    const send = (data) => res.end(JSON.stringify(data));
    const pr = {
      number: 1,
      user: { login: "alex", id: account },
      title: "Untrusted @channel",
      head: { sha: commit(head), repo: { full_name: repo } },
      base: { sha: "base" },
      state: "open",
      draft: false,
      changed_files: 1,
    };
    if (req.url === "/users/alex")
      return send({ login: "alex", type: "User", id: 7 });
    if (req.url === "/api/auth.test")
      return send({ ok: true, team_id: "T1", user_id: "UBOT" });
    if (req.url === "/api/users.info?user=U7")
      return send({
        ok: true,
        user: { team_id: "T1", id: "U7", deleted: false, is_bot: false },
      });
    if (req.url === "/api/conversations.open") {
      opened++;
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      assert.equal(JSON.parse(body).users, "U7");
      return send({ ok: true, channel: { id: "D1" } });
    }
    if (req.url.startsWith("/api/conversations.history?")) {
      if (!req.url.includes("cursor=next"))
        return send({
          ok: true,
          messages: [],
          has_more: true,
          response_metadata: { next_cursor: "next" },
        });
      return send({
        ok: true,
        messages: found
          ? [
              {
                user: "UBOT",
                ts: "1700000000.001",
                blocks: posts.at(-1).blocks,
              },
            ]
          : [],
      });
    }
    if (req.url === "/api/chat.postMessage") {
      assert.equal(req.headers.authorization, "Bearer bot");
      let b = "";
      req.setEncoding("utf8");
      for await (const chunk of req) b += chunk;
      posts.push(JSON.parse(b));
      if (hang) return;
      if (reject) return send({ ok: false, error: "missing_scope" });
      if (disappear) return res.destroy();
      await delay(240);
      return send({ ok: true, channel: "D1", ts: "1700000000.001" });
    }
    if (req.url === "/v1/models/fixture")
      return send({ type: "model", id: "fixture" });
    if (req.url === "/v1/messages")
      return send({
        stop_reason: "end_turn",
        content: [{ text: JSON.stringify({ answer: true, report: "@here" }) }],
      });
    assert.equal(req.method, "GET");
    if (req.url.includes("pulls?")) return send([pr]);
    if (req.url.includes("files"))
      return send([{ filename: "a", patch: "+1" }]);
    send(pr);
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => mock.close());
  let api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_SLACK_BOT_TOKEN: "bot",
    MERGEYARD_NEW_RELIC_KEY: "key",
  });
  const pair = async () =>
    (await api.post("/api/v1/pair", { code: api.code })).headers
      .get("set-cookie")
      .split(";")[0];
  let cookie = await pair();
  const post = async (path, data, status = 204) =>
    assert.equal(
      (await api.post("/api/v1/" + path, data, cookie)).status,
      status,
      path,
    );
  const wait = async (match) => {
    let s;
    for (let i = 0; i < 100; i++) {
      s = await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
      if (
        await acceptHeld(
          api,
          cookie,
          s.runs.filter((r) => !pauseAtNotice || r.agent !== "notify"),
        )
      )
        continue;
      if (match(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify([s.runs, s.problems]));
  };
  await post("projects", { repo });
  const contact = { repo, team: "T1", member: "U7", login: "alex" };
  await post("slack/contacts", { ...contact, team: "T2" }, 409);
  await post("slack/contacts", contact);
  await post("slack/contacts", contact, 409);
  const actor = await addAgent(api, cookie);
  const steps = [
    { id: "check", actor, agent: "read", name: "Review", yes: "gate" },
    {
      id: "gate",
      agent: "approval",
      name: "Approve",
      instructions: "Notify?",
      yes: "dm",
    },
    {
      id: "dm",
      agent: "notify",
      name: "Send",
      instructions: "Review complete.",
    },
  ];
  await post("workflows", {
    repo,
    version: 0,
    flow: { entry: "check", steps },
  });
  await post("policy", { repo, watch: true, publish: false });
  await wait((s) => s.projects[0].seeded);
  async function approve(sha) {
    head = sha;
    const s = await wait(
      (s) =>
        s.runs[0]?.sha === commit(sha) &&
        s.runs[0]?.state === "Awaiting approval",
    );
    await post("runs/" + s.runs[0].id + "/answer", {
      sha: commit(sha),
      yes: true,
    });
  }
  await approve("off");
  await wait((s) => s.runs[0].result?.startsWith("Preview only"));
  assert.equal(posts.length, 0);
  await post("policy", { repo, watch: true, publish: true });
  await post(
    "step-trials",
    { repo, version: 1, step: "dm", number: 1, key: "notify-trial" },
    200,
  );
  await wait((s) => !s.runs[0].automatic && s.runs[0].state === "Done");
  assert.equal(posts.length, 0);
  pauseAtNotice = true;
  await approve("relink");
  let held = (await wait((s) => s.runs[0].state === "Trial ready")).runs[0];
  assert.match(held.result, /alex .*T1 .*U7/);
  assert.equal(opened, 0);
  assert.equal(posts.length, 0);
  await post("slack/contacts", { ...contact, remove: true });
  await post("slack/contacts", contact);
  await post("runs/" + held.id + "/accept-trial", { sha: held.sha }, 409);
  assert.equal(opened, 0);
  assert.equal(posts.length, 0);
  const retired = await wait((s) => s.runs[0].state === "Superseded");
  assert.match(retired.runs[0].result, /Slack account changed/);
  await approve("live");
  held = (await wait((s) => s.runs[0].state === "Trial ready")).runs[0];
  assert.match(held.result, /Review complete/);
  assert.equal(opened, 0);
  assert.equal(posts.length, 0);
  await post("runs/" + held.id + "/accept-trial", { sha: held.sha });
  pauseAtNotice = false;
  await wait((s) => s.runs[0].step === "dm" && s.runs[0].state === "Done");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, "D1");
  assert.equal(
    posts[0].blocks[0].text.text,
    "org/repo · PR #1\nReview complete.",
  );
  account = 8;
  await approve("reused");
  await wait((s) => s.problems.some((p) => p.code === "unlinked-alex"));
  assert.equal(posts.length, 1);
  account = 7;
  hang = true;
  await approve("lost");
  await wait(() => posts.length === 2);
  api = await api.restart();
  cookie = await pair();
  const s = await wait(
    (s) =>
      s.runs[0].state === "Uncertain" &&
      s.problems.some((p) => p.code.startsWith("notice-")),
  );
  const path = "runs/" + s.runs[0].id + "/decision";
  await post(path, { decision: "resume" }, 409);
  await post(path, { decision: "notice-resend" }, 409);
  await post(path, { decision: "notice-lookup" });
  await wait((s) => s.runs[0].state === "Done");
  assert.equal(posts.length, 2);

  hang = false;
  reject = true;
  await approve("reject");
  let next = await wait(
    (s) =>
      s.runs[0].state === "Blocked" &&
      s.runs[0].result.includes("missing_scope"),
  );
  reject = false;
  disappear = true;
  const retry = "runs/" + next.runs[0].id + "/decision";
  await post(retry, { decision: "resume" });
  await wait((s) => s.runs[0].state === "Uncertain");
  assert.equal(posts.length, 4);
  found = false;
  disappear = false;
  await post(retry, { decision: "notice-lookup" });
  await wait((s) =>
    s.problems.some((p) => p.code.startsWith("notice-missing-")),
  );
  await post(retry, { decision: "notice-resend" });
  await wait((s) => s.runs[0].state === "Done");
  assert.equal(posts.length, 5);
  assert.equal(posts[4].blocks[0].block_id, posts[3].blocks[0].block_id);
  await approve("cap");
  await wait(
    (s) => s.runs[0].state === "Skipped" && s.runs[0].result.includes("limit"),
  );
  assert.equal(posts.length, 5);
});
