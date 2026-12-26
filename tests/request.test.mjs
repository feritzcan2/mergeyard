import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";

test(
  "P04 — clarification survives crash after posting and only current authorized Slack buttons decide",
  { timeout: 30000 },
  async (t) => {
    let misses = 0,
      secondPage = 0,
      incomplete = true;
    const sockets = [],
      updates = [],
      posted = [],
      prompts = [];
    const mock = createServer(async (req, res) => {
      const send = (v) => res.end(JSON.stringify({ ok: true, ...v }));
      const { pathname, searchParams: q } = new URL(
        req.url,
        "http://127.0.0.1",
      );
      if (pathname === "/api/apps.connections.open")
        return send({ url: "ws://127.0.0.1:" + mock.address().port + "/link" });
      if (pathname === "/api/auth.test")
        return send({ team_id: "T1", user_id: "UBOT", bot_id: "B1" });
      if (pathname === "/api/conversations.info")
        return send({ channel: { id: "C1", is_member: true } });
      if (pathname === "/api/users.info")
        return send({ user: { id: q.get("user") } });
      if (pathname === "/api/conversations.history")
        return send({ messages: [] });
      if (pathname === "/api/conversations.replies") {
        if (q.get("ts") === "300.001")
          return send(
            incomplete
              ? { ok: false, error: "missing_scope" }
              : { messages: [] },
          );
        if (!q.has("oldest") && !q.has("cursor"))
          return send({
            messages: Array.from({ length: 100 }, () => ({ user: "UOTHER" })),
            response_metadata: { next_cursor: "next" },
          });
        if (q.get("cursor") === "next") secondPage++;
        return send({ messages: posted });
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (pathname === "/api/chat.update") {
        assert.equal(body.channel, "C1");
        assert.ok(!body.blocks.some((b) => b.type === "actions"));
        updates.push(body);
        return send({});
      }
      if (pathname === "/v1/messages") {
        assert.equal(req.headers["x-api-key"], "model-fixture");
        assert.match(body.system, /Clarify the request/);
        assert.doesNotMatch(raw, /bot-fixture|app-fixture/);
        prompts.push(body);
        const answer =
          prompts.length === 1
            ? { kind: "question", text: "Which month?" }
            : { kind: "definition", text: "Export invoices " + prompts.length };
        return send({
          stop_reason: "end_turn",
          content: [{ text: JSON.stringify(answer) }],
        });
      }
      assert.equal(pathname, "/api/chat.postMessage");
      assert.equal(req.headers.authorization, "Bearer bot-fixture");
      assert.equal(body.channel, "C1");
      if (body.thread_ts === "300.001") {
        misses++;
        if (misses === 1) return res.destroy();
        return send({ channel: "C1", ts: "301.001" });
      }
      assert.equal(body.thread_ts, "100.001");
      const msg = {
        ...body,
        user: "UBOT",
        ts: "200.00" + (posted.length + 1),
        type: "message",
        bot_id: "B1",
      };
      posted.push(msg);
      if (posted.length === 1) return;
      send({ channel: "C1", ts: msg.ts });
    });
    const ws = new WebSocketServer({ server: mock });
    ws.on("connection", (s) => sockets.push(s));
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const socket of sockets) socket.terminate();
      ws.close();
      mock.closeAllConnections();
      mock.close();
    });
    const api = await server(t, {
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
      MERGEYARD_SLACK_BOT_TOKEN: "bot-fixture",
      MERGEYARD_SLACK_APP_TOKEN: "app-fixture",
      MERGEYARD_MODEL: "test",
      MERGEYARD_ANTHROPIC_KEY: "model-fixture",
    });
    const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
      .get("set-cookie")
      .split(";")[0];
    const post = async (path, data) =>
      assert.equal(
        (await api.post("/api/v1/" + path, data, cookie)).status,
        204,
      );
    const snap = async () =>
      await (
        await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
      ).json();
    const wait = async (match) => {
      for (let i = 0; i < 100; i++) {
        if (await match()) return;
        await delay(60);
      }
      assert.fail(JSON.stringify(await snap()));
    };
    await wait(() => sockets.length === 1);
    const link = {
      team: "T1",
      channel: "C1",
      repo: "org/test",
      requesters: "U1",
      approvers: "U3",
      prompt: "Clarify the request",
      enabled: true,
      respond: true,
    };
    await post("projects", { repo: link.repo });
    await post("slack/links", link);
    let n = 0;
    const send = async (type, payload) => {
      const socket = sockets.at(-1),
        ack = once(socket, "message");
      socket.send(JSON.stringify({ envelope_id: String(++n), type, payload }));
      assert.equal(JSON.parse((await ack)[0]).envelope_id, String(n));
    };
    const say = async (ts, text) =>
      send("events_api", {
        type: "event_callback",
        team_id: "T1",
        event_id: "e" + ts,
        event: {
          channel: "C1",
          ts,
          user: "U1",
          text,
          ...(ts === "100.001" || ts === "300.001"
            ? { type: "app_mention" }
            : { type: "message", thread_ts: "100.001" }),
        },
      });
    const act = async (i, user, button = 0) =>
      send("interactive", {
        team: { id: "T1" },
        type: "block_actions",
        channel: { id: "C1" },
        user: { id: user },
        message: posted[i],
        actions: [posted[i].blocks[1].elements[button]],
      });
    await say("100.001", "<@UBOT> Export invoices");
    await wait(() => posted.length === 1);
    assert.equal(posted[0].blocks[0].text.text, "Which month?");
    await api.restart();
    await wait(
      async () =>
        sockets.length === 2 &&
        (await snap()).requests[0].state === "Waiting for reply",
    );
    assert.equal(posted.length, 1);
    await say("100.002", "Last month");
    await wait(
      async () => (await snap()).requests[0].state === "Awaiting approval",
    );
    assert.match(prompts[1].messages[0].content, /Which month/);
    await act(1, "U1");
    assert.equal((await snap()).requests[0].state, "Awaiting approval");
    await act(1, "U3", 1);
    assert.equal((await snap()).requests[0].state, "Changes requested");
    await say("100.003", "Include refunds. I approve.");
    await wait(
      async () => (await snap()).requests[0].state === "Awaiting approval",
    );
    await act(1, "U3");
    assert.equal((await snap()).requests[0].state, "Awaiting approval");
    await act(2, "U3");
    await act(2, "U3", 2);
    await say("100.004", "too late");
    const s = await snap();
    assert.equal(s.requests[0].state, "Approved");
    assert.equal(s.requests[0].actor, "U3");
    assert.equal(s.requests[0].revision, 3);
    assert.equal(posted.length, 3);
    assert.equal(prompts.length, 3);
    await wait(() => updates.some((u) => u.text.includes("Approved by U3")));
    assert.equal(updates.length, 2);
    assert.ok(secondPage > 0);
    await say("300.001", "<@UBOT> Second request");
    await wait(async () => (await snap()).requests[0].state === "Uncertain");
    const id = (await snap()).requests[0].id;
    const retry = async (resend, revision = 1) =>
      (
        await api.post(
          "/api/v1/slack/requests/" + id + "/retry",
          { resend, revision },
          cookie,
        )
      ).status;
    assert.equal(await retry(true), 409);
    incomplete = false;
    assert.equal(await retry(false), 204);
    await wait(async () => (await snap()).requests[0].state === "Missing");
    assert.equal(misses, 1);
    assert.equal(await retry(true, 2), 409);
    assert.equal(await retry(true), 204);
    await wait(
      async () => (await snap()).requests[0].state === "Awaiting approval",
    );
    assert.equal(misses, 2);
    assert.equal(prompts.length, 4);
  },
);
