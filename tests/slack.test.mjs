import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { server } from "./fixture.mjs";
test(
  "P04 — Slack Socket Mode persists authorized threads before ACK and deduplicates replay",
  { timeout: 20000 },
  async (t) => {
    const mock = createServer((req, res) => {
      const send = (v) => res.end(JSON.stringify(v));
      if (req.url === "/api/auth.test") {
        assert.equal(req.headers.authorization, "Bearer bot-fixture");
        return send({ ok: true, team_id: "T1", user_id: "UBOT", bot_id: "B1" });
      }
      const { pathname, searchParams: q } = new URL(
        req.url,
        "http://127.0.0.1",
      );
      if (pathname === "/api/conversations.info")
        return send({
          ok: true,
          channel: {
            id: q.get("channel"),
            is_member: q.get("channel") === "C1",
          },
        });
      if (pathname === "/api/users.info")
        return send({
          ok: true,
          user: { id: q.get("user"), deleted: q.get("user") === "U404" },
        });
      if (pathname === "/api/conversations.history") {
        assert.equal(q.get("channel"), "C1");
        assert.ok(q.get("oldest"));
        return send({
          ok: true,
          messages: [
            {
              type: "message",
              text: "<@UBOT> Missed while offline",
              user: "U1",
              ts: "200.001",
              subtype: "file_share",
            },
          ],
        });
      }
      if (pathname === "/api/conversations.replies")
        return send({
          ok: true,
          messages:
            q.get("ts") === "100.001"
              ? [
                  {
                    type: "message",
                    thread_ts: "100.001",
                    ts: "100.002",
                    user: "U1",
                    text: "Last month",
                  },
                ]
              : [],
        });
      assert.equal(req.url, "/api/apps.connections.open");
      assert.equal(req.headers.authorization, "Bearer app-fixture");
      send({
        ok: true,
        url: "ws://127.0.0.1:" + mock.address().port + "/link",
      });
    });
    const ws = new WebSocketServer({ server: mock });
    const sockets = [];
    ws.on("connection", (s) => sockets.push(s));
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const socket of sockets) socket.terminate();
      ws.close();
      mock.close();
    });
    const api = await server(t, {
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + mock.address().port,
      MERGEYARD_SLACK_BOT_TOKEN: "bot-fixture",
      MERGEYARD_SLACK_APP_TOKEN: "app-fixture",
    });
    const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
      .get("set-cookie")
      .split(";")[0];
    const post = async (path, data, status = 204) =>
      assert.equal(
        (await api.post("/api/v1/" + path, data, cookie)).status,
        status,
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
      assert.fail("connection timeout");
    };
    await wait(() => sockets.length === 1);
    const link = {
      team: "T1",
      channel: "C1",
      repo: "org/test",
      requesters: "U1,U2",
      approvers: "U3",
      prompt: "Define the business request",
      enabled: true,
    };
    await post("projects", { repo: link.repo });
    await post("slack/links", { ...link, requesters: "*" }, 400);
    await post("slack/links", { ...link, team: "T2" }, 409);
    await post("slack/links", { ...link, approvers: "U404" }, 422);
    await post("slack/links", { ...link, channel: "C2" }, 422);
    await post("slack/links", link);
    const first = {
      type: "app_mention",
      channel: "C1",
      user: "U1",
      ts: "100.001",
      text: "<@UBOT> Export invoices",
    };
    const event = async (id, evt, team_id = "T1") => {
      const socket = sockets.at(-1),
        ack = once(socket, "message");
      socket.send(
        JSON.stringify({
          type: "events_api",
          envelope_id: id,
          payload: {
            type: "event_callback",
            team_id,
            event_id: id,
            event: evt,
          },
        }),
      );
      assert.deepEqual(JSON.parse((await ack)[0]), { envelope_id: id });
    };
    await event("e0", first, "T2");
    await event("e1", { ...first, user: "UGUEST" });
    await event("e2", { ...first, channel: "C2" });
    await event("e3", { ...first, type: "message" });
    await event("e4", { ...first, bot_id: "BB" });
    assert.equal((await snap()).requests.length, 0);
    await event("e5", first);
    assert.equal((await snap()).requests[0].revision, 1);
    await api.restart();
    await wait(() => sockets.length === 2);
    await wait(async () =>
      (await snap()).requests.some((r) => r.latest === "Last month"),
    );
    assert.equal(
      (await snap()).requests.filter((r) =>
        r.title.includes("Missed while offline"),
      ).length,
      1,
    );
    await event("e5", first);
    await event("e6", first);
    const reply = {
      type: "message",
      channel: "C1",
      thread_ts: first.ts,
      user: "U1",
      ts: "100.002",
      text: "Last month",
    };
    await event("e7", { ...reply, user: "U2" });
    await event("e8", reply);
    await event("e8", reply);
    await post("slack/links", { ...link, enabled: false });
    await event("e9", { ...reply, ts: "100.003", text: "ignored" });
    const s = await snap();
    assert.equal(s.requests.length, 2);
    assert.equal(
      s.requests.find((r) => r.author === "U1" && r.thread === first.ts)
        .revision,
      2,
    );
    assert.equal(
      s.requests.find((r) => r.thread === first.ts).latest,
      reply.text,
    );
    assert.equal(s.problems.length, 0);
    assert.doesNotMatch(
      JSON.stringify(s),
      /app-fixture|bot-fixture|ignored|UGUEST/,
    );
  },
);
