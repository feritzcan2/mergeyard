import { acceptHeld, server, addAgent, commit } from "./fixture.mjs";
import { createServer } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";

/** The login belongs to another account now, also in the task. */
const become = (api, account) =>
  execFileSync("sqlite3", [
    "-cmd",
    ".timeout 3000",
    api.options.env.MERGEYARD_HOME + "/mergeyard.db",
    `UPDATE identities SET subject='${account}' WHERE provider='github'`,
  ]);

test("P03 — mapped DM, a trial that sends nothing, account reuse and lost acknowledgement", async (t) => {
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
    if (/^\/api\/conversations\.(history|replies)\?/.test(req.url)) {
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
                thread_ts: posts.at(-1).thread_ts,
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
          s.runs.filter((r) => !pauseAtNotice || r.stepType !== "notify"),
        )
      )
        continue;
      if (match(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify([s.runs, s.problems]));
  };
  await post("projects", { repo });
  const contact = { team: "T1", member: "U7", login: "alex" };
  await post("slack/contacts", { ...contact, team: "T2" }, 409);
  await post("slack/contacts", contact);
  await post("slack/contacts", contact, 409);
  const actor = await addAgent(api, cookie);
  const steps = [
    { id: "check", actor, type: "read", name: "Review", yes: "gate" },
    {
      id: "gate",
      type: "approval",
      name: "Approve",
      instructions: "Notify?",
      yes: "dm",
    },
    {
      id: "dm",
      type: "notify",
      name: "Send",
      instructions: "Review complete.",
    },
  ];
  await post("workflows", {
    repo,
    version: 0,
    flow: { entry: "check", steps },
  });
  await post("policy", { repo, watch: true });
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
  // A trial of the step only shows the message.
  await post(
    "step-trials",
    { repo, version: 1, step: "dm", number: 1, key: "notify-trial" },
    200,
  );
  const tried = await wait(
    (s) => !s.runs[0].automatic && s.runs[0].state === "Done",
  );
  assert.match(tried.runs[0].result, /^Preview only/);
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
    posts[0].blocks[0].elements[0].elements[0].text,
    // The agent’s words follow, and they mention nobody.
    "org/repo · PR #1\nReview complete.\n\n@here",
  );
  account = 8;
  become(api, 8);
  await approve("reused");
  await wait((s) => s.problems.some((p) => p.code === "unlinked-alex"));
  assert.equal(posts.length, 1);
  account = 7;
  become(api, 7);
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
  // Further notifications for the same PR keep being delivered.
  for (const [sha, count] of [
    ["fourth", 6],
    ["fifth", 7],
  ]) {
    await approve(sha);
    await wait((s) => s.runs[0].step === "dm" && s.runs[0].state === "Done");
    assert.equal(posts.length, count);
  }
});

test("After a merge, a review is posted on the merged pull request and its author gets a message", async (t) => {
  const repo = "org/repo",
    posts = [],
    calls = [];
  const pr = () => ({
    number: 4,
    merged: true,
    state: "closed",
    draft: false,
    title: "Release",
    user: { login: "alex", id: 7 },
    head: { sha: commit("head"), ref: "feature", repo: { full_name: repo } },
    base: { sha: commit("base"), ref: "main" },
    merge_commit_sha: commit("merge"),
    merged_at: new Date().toISOString().slice(0, 19) + "Z",
    changed_files: 1,
  });
  const mock = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost"),
      send = (data) => res.end(JSON.stringify(data));
    const input = async () => {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      return JSON.parse(body);
    };
    if (url.pathname === "/users/alex")
      return send({ login: "alex", type: "User", id: 7 });
    if (url.pathname === "/api/auth.test")
      return send({ ok: true, team_id: "T1", user_id: "UBOT" });
    if (url.pathname === "/api/users.info")
      return send({
        ok: true,
        user: { team_id: "T1", id: "U7", deleted: false, is_bot: false },
      });
    if (url.pathname === "/api/conversations.open")
      return send({ ok: true, channel: { id: "D1" } });
    if (url.pathname === "/api/chat.postMessage") {
      posts.push(await input());
      return send({ ok: true, channel: "D1", ts: "1700000000.001" });
    }
    if (url.pathname === "/v1/models/fixture")
      return send({ type: "model", id: "fixture" });
    if (url.pathname === "/v1/messages") {
      calls.push(await input());
      return send({
        stop_reason: "end_turn",
        content: [{ text: JSON.stringify({ answer: true, report: "Fine" }) }],
      });
    }
    assert.equal(req.method, "GET", req.url);
    if (url.pathname.endsWith("/pulls"))
      return send(url.searchParams.get("state") === "open" ? [] : [pr()]);
    if (url.pathname.endsWith("/files"))
      return send([{ filename: "a", patch: "+1" }]);
    send(pr());
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => mock.close());
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_SLACK_BOT_TOKEN: "bot",
    MERGEYARD_GITHUB_WRITE_TOKEN: "publisher",
    MERGEYARD_GITHUB_TOKEN: "reader",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, data) =>
    assert.equal(
      (await api.post("/api/v1/" + path, data, cookie)).status,
      204,
      path,
    );
  const wait = async (match) => {
    let s;
    for (let i = 0; i < 150; i++) {
      s = await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
      if (await acceptHeld(api, cookie, s.runs)) continue;
      if (match(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify([s.runs, s.problems]));
  };
  await post("projects", { repo });
  await post("slack/contacts", {
    team: "T1",
    member: "U7",
    login: "alex",
  });
  const actor = await addAgent(api, cookie);
  const steps = [
    {
      id: "check",
      actor,
      type: "read",
      name: "Check the merge",
      publish: true,
      yes: "dm",
    },
    {
      id: "dm",
      type: "notify",
      name: "Tell the author",
      instructions: "Merged and checked.",
    },
  ];
  await post("workflows", {
    repo,
    version: 0,
    flow: { entry: "", merged: [{ branch: "main", entry: "check" }], steps },
  });
  await post("policy", { repo, watch: true });
  const done = await wait(
    (s) => s.runs[0]?.step === "dm" && s.runs[0].state === "Done",
  );
  assert.deepEqual(
    done.runs.map((r) => [r.step, r.number, r.merged, r.state]),
    [
      ["dm", 4, "main", "Done"],
      ["check", 4, "main", "Done"],
    ],
  );
  // The merge commit is not one of the pull request's commits.
  assert.match(
    calls[0].system,
    /Post your report as one review on pull request #4\. It is already merged/,
  );
  assert.match(calls[0].system, /Leave the commit out when you post/);
  assert.equal(posts.length, 1);
  assert.equal(
    posts[0].blocks[0].elements[0].elements[0].text,
    "org/repo · PR #4\nMerged and checked.\n\nFine",
  );
});

test("A message goes on to its next step, sent or skipped, also inside a parallel branch", async (t) => {
  const repo = "org/repo",
    posts = [],
    calls = [];
  let head = "seed",
    account = 7;
  const pr = () => ({
    number: 1,
    state: "open",
    draft: false,
    title: "Change",
    user: { login: "alex", id: account },
    head: { sha: commit(head), ref: "feature", repo: { full_name: repo } },
    base: { sha: commit("base"), ref: "main" },
    changed_files: 1,
  });
  const mock = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost"),
      send = (data) => res.end(JSON.stringify(data));
    const input = async () => {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      return JSON.parse(body);
    };
    if (url.pathname === "/users/alex")
      return send({ login: "alex", type: "User", id: 7 });
    if (url.pathname === "/api/auth.test")
      return send({ ok: true, team_id: "T1", user_id: "UBOT" });
    if (url.pathname === "/api/users.info")
      return send({
        ok: true,
        user: { team_id: "T1", id: "U7", deleted: false, is_bot: false },
      });
    if (url.pathname === "/api/conversations.open")
      return send({ ok: true, channel: { id: "D1" } });
    if (url.pathname === "/api/chat.postMessage") {
      posts.push(await input());
      return send({
        ok: true,
        channel: "D1",
        ts: "1700000000.00" + posts.length,
      });
    }
    if (url.pathname === "/v1/models/fixture")
      return send({ type: "model", id: "fixture" });
    if (url.pathname === "/v1/messages") {
      calls.push(await input());
      return send({
        stop_reason: "end_turn",
        content: [{ text: JSON.stringify({ answer: true, report: "Fine" }) }],
      });
    }
    assert.equal(req.method, "GET", req.url);
    if (url.pathname.endsWith("/pulls")) return send([pr()]);
    if (url.pathname.endsWith("/files"))
      return send([{ filename: "a", patch: "+1" }]);
    send(pr());
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => mock.close());
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
    MERGEYARD_SLACK_BOT_TOKEN: "bot",
    MERGEYARD_GITHUB_WRITE_TOKEN: "publisher",
    MERGEYARD_GITHUB_TOKEN: "reader",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const call = async (path, data, status = 204) => {
    const response = await api.post("/api/v1/" + path, data, cookie);
    assert.equal(response.status, status, path);
    return status === 204 ? null : response.json();
  };
  // The newest run of each step for one commit.
  const states = (s, sha) =>
    Object.fromEntries(
      s.runs
        .filter((r) => r.sha === commit(sha))
        .reverse()
        .map((r) => [r.step, r.state]),
    );
  const wait = async (match) => {
    let s;
    for (let i = 0; i < 300; i++) {
      s = await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
      if (await acceptHeld(api, cookie, s.runs)) continue;
      if (match(s)) return s;
      await delay(80);
    }
    assert.fail(JSON.stringify([s.runs, s.problems]));
  };
  await call("projects", { repo });
  await call("slack/contacts", {
    team: "T1",
    member: "U7",
    login: "alex",
  });
  const actor = await addAgent(api, cookie);
  const read = (id, fields = {}) => ({
    id,
    actor,
    type: "read",
    name: id,
    instructions: "task:" + id,
    ...fields,
  });
  const steps = [
    {
      id: "fork",
      type: "parallel",
      name: "Both",
      branches: ["look", "dm", "ping"],
      join: "sum",
    },
    read("look", { publish: true }),
    {
      id: "dm",
      type: "notify",
      name: "Tell the author",
      instructions: "Review started.",
      yes: "after",
    },
    read("after"),
    { id: "ping", type: "notify", name: "Ping", instructions: "Second look." },
    read("sum", { inputs: ["look", "after"] }),
  ];
  // The limit counts letters, and the refusal says how long the text may be.
  const long = structuredClone(steps);
  long[2].instructions = "ü".repeat(2001);
  assert.equal(
    (
      await call(
        "workflows",
        { repo, version: 0, flow: { entry: "fork", steps: long } },
        400,
      )
    ).error,
    "Shorten the message of “Tell the author” from 2001 to at most 2000 characters.",
  );
  long[2].instructions = "ü".repeat(2000);
  await call("workflows", {
    repo,
    version: 0,
    flow: { entry: "fork", steps: long },
  });
  await call("workflows", { repo, version: 1, flow: { entry: "fork", steps } });
  await call("policy", { repo, watch: true });
  await wait((s) => s.projects[0].seeded);

  head = "sent";
  const sent = await wait((s) => states(s, "sent").sum === "Done");
  assert.deepEqual(states(sent, "sent"), {
    fork: "Done",
    look: "Done",
    dm: "Done",
    after: "Done",
    ping: "Done",
    sum: "Done",
  });
  assert.deepEqual(
    posts
      .map((p) => p.blocks[0].elements[0].elements.map((e) => e.text).join(""))
      .map((text) => text.trim())
      .sort(),
    ["org/repo · PR #1\nReview started.", "org/repo · PR #1\nSecond look."],
  );
  // The review inside the branch is posted on GitHub by its own agent.
  assert.ok(
    calls.some(
      (c) =>
        c.system.includes("task:look") &&
        c.system.includes(
          "Post your report as one review on pull request #1, for the commit " +
            commit("sent"),
        ),
    ),
  );

  // Nobody can get the message now. The steps behind it still run.
  account = 8;
  become(api, 8);
  head = "skipped";
  const skipped = await wait((s) => states(s, "skipped").sum === "Done");
  assert.deepEqual(states(skipped, "skipped"), {
    fork: "Done",
    look: "Done",
    dm: "Skipped",
    after: "Done",
    ping: "Skipped",
    sum: "Done",
  });
  assert.equal(posts.length, 2);
  assert.ok(skipped.problems.some((p) => p.code === "unlinked-alex"));
});
