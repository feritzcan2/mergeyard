import { execFileSync } from "node:child_process";
// A local Slack workspace: one app, a few channels and people, Socket Mode.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { server } from "./fixture.mjs";

export const SCOPES =
  "app_mentions:read,channels:history,channels:join,channels:read,chat:write," +
  "groups:history,groups:read,im:history,im:write,users:read";
/** `early` may answer a request before its body is read. */
export async function slack(t, early) {
  const state = {
    url: "",
    scopes: SCOPES,
    calls: [],
    app: "A1",
    // What the model answers next, and what the app posted.
    answer: { kind: "question", text: "Which month?" },
    posted: [],
    prompts: 0,
    // Slack lists only some of the people.
    partial: false,
    // What each model call received. `plan` answers a call of Assistant.
    turns: [],
    plan: undefined,
    // The project's repository on GitHub, by path. Missing until it is set.
    files: undefined,
    github: [],
    // What the app wrote to GitHub, and its messages that changed.
    writes: [],
    updated: [],
    event,
    // Ends the connection. Slack does not accept a new one.
    drop() {
      down = true;
      for (const socket of ws.clients) socket.terminate();
    },
  };
  let down = false;
  const channels = [
    { id: "C10001", name: "billing", is_member: false },
    { id: "C10002", name: "support", is_member: true },
    { id: "C10003", name: "old", is_archived: true },
    { id: "G10004", name: "leads", is_private: true, is_member: true },
    { id: "G10005", name: "secret", is_private: true, is_member: false },
  ];
  const users = [
    { id: "U10001", name: "ada", profile: { real_name: "Ada Lovelace" } },
    { id: "U10002", name: "alan", profile: { display_name: "Alan" } },
    { id: "U10003", name: "gone", deleted: true },
    { id: "U10004", name: "robot", is_bot: true },
    { id: "U10005", name: "guest", is_restricted: true },
  ];
  const mock = createServer(async (req, res) => {
    if (early?.(req, res)) return;
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) raw += part;
    const url = new URL(req.url, "http://localhost");
    const input =
      req.method === "POST" ? new URLSearchParams(raw) : url.searchParams;
    const send = (body, ok = true) => {
      res.setHeader("content-type", "application/json");
      if (state.scopes !== null) res.setHeader("x-oauth-scopes", state.scopes);
      res.end(JSON.stringify({ ok, ...body }));
    };
    // A test can answer a call itself.
    if (state.other?.(req, res, raw)) return;
    if (["/user", "/users/octo"].includes(url.pathname))
      return res.end(JSON.stringify({ id: 7, login: "octo", type: "User" }));
    if (state.files && url.pathname.startsWith("/repos/org/repo"))
      return repository(
        decodeURIComponent(url.pathname.slice("/repos/org/repo".length)),
        url,
        res,
        raw && JSON.parse(raw),
      );
    if (url.pathname === "/v1/messages") {
      const payload = JSON.parse(raw);
      state.turns.push(payload);
      // Assistant sends its data as a second message.
      if (payload.messages.length === 2)
        return res.end(
          JSON.stringify({
            stop_reason: "end_turn",
            content: [
              { type: "thinking", thinking: "", signature: "s" },
              { type: "text", text: JSON.stringify(await state.plan(payload)) },
            ],
          }),
        );
      state.prompts++;
      const reply =
        typeof state.answer === "function"
          ? await state.answer(payload)
          : state.answer;
      if (state.model?.status) res.writeHead(state.model.status);
      // Current models put an empty thinking block before the text.
      return res.end(
        JSON.stringify({
          stop_reason: state.model?.stop ?? "end_turn",
          content: [
            { type: "thinking", thinking: "", signature: "s" },
            {
              type: "text",
              text: state.model?.text ?? JSON.stringify(reply),
            },
          ],
        }),
      );
    }
    if (!url.pathname.startsWith("/api/")) return res.writeHead(404).end();
    const method = url.pathname.slice(5);
    state.calls.push(method);
    const needs = (scope) => {
      if (state.scopes === null || state.scopes.split(",").includes(scope))
        return false;
      send({ error: "missing_scope", needed: scope }, false);
      return true;
    };
    const token = req.headers.authorization ?? "";
    if (token.includes("bad")) return send({ error: "invalid_auth" }, false);
    if (method === "auth.test")
      return send({
        team: "Acme",
        team_id: "T10001",
        user: "mergeyard",
        user_id: "UBOT01",
        bot_id: "B1",
      });
    if (method === "bots.info") return send({ bot: { app_id: state.app } });
    if (method === "apps.connections.open" && down)
      return send({ error: "internal_error" }, false);
    if (method === "apps.connections.open")
      return send({ url: "ws://127.0.0.1:" + mock.address().port + "/link" });
    if (method === "conversations.list") {
      if (needs("channels:read")) return;
      // Two pages, as in a large workspace.
      const second = input.get("cursor") === "next";
      const listed = channels.filter(
        (c) => !c.is_private || input.get("types").includes("private_channel"),
      );
      return send({
        channels: second ? listed.slice(2) : listed.slice(0, 2),
        response_metadata: { next_cursor: second ? "" : "next" },
      });
    }
    if (method === "users.list") {
      if (needs("users:read")) return;
      if (input.get("cursor")) return send({ error: "ratelimited" }, false);
      return send({
        members: users.map((u) => ({ team_id: "T10001", ...u })),
        // A test can let the next page fail.
        response_metadata: { next_cursor: state.partial ? "next" : "" },
      });
    }
    if (method === "conversations.join") {
      channels.find((c) => c.id === input.get("channel")).is_member = true;
      return send({});
    }
    if (method === "conversations.info") {
      const channel = channels.find((c) => c.id === input.get("channel"));
      return channel
        ? send({ channel })
        : send({ error: "channel_not_found" }, false);
    }
    if (method === "users.info") {
      const user = users.find((u) => u.id === input.get("user"));
      return user
        ? send({
            user: { team_id: "T10001", deleted: false, is_bot: false, ...user },
          })
        : send({ error: "user_not_found" }, false);
    }
    if (method === "chat.postMessage") {
      const refused = state.refuse?.(JSON.parse(raw));
      if (refused) return send({ error: refused }, false);
      const message = {
        ...JSON.parse(raw),
        ts: "900.00" + state.posted.length,
      };
      state.posted.push(message);
      return send({ channel: message.channel, ts: message.ts });
    }
    if (method === "chat.update") state.updated.push(JSON.parse(raw));
    send({ messages: [] });
  });
  const blob = (path) => createHash("sha1").update(path).digest("hex");
  // One commit of the default branch. A blob is named by its path.
  function repository(path, url, res, body) {
    if (body) state.writes.push([path, body]);
    else state.github.push(path + url.search);
    const commit = state.head ?? "c".repeat(40);
    const send = (body) => res.end(JSON.stringify(body));
    if (!path) return send({ default_branch: "main" });
    const branch = state.branches?.[path.slice("/git/ref/heads/".length)];
    if (branch) return send({ object: { type: "commit", sha: branch } });
    if (path === "/git/ref/heads/main")
      return send({ object: { sha: commit } });
    if (path.startsWith("/git/ref/heads/")) return res.writeHead(404).end("{}");
    const [pull] = state.pulls ?? [];
    if (path.startsWith("/git/matching-refs/heads/"))
      return send(
        pull ? [{ ref: "refs/heads/" + pull.head.ref, object: pull.head }] : [],
      );
    if (path === "/pulls")
      return send(url.searchParams.has("head") && pull ? [pull] : []);
    if (path.startsWith("/compare/"))
      return send({ files: [{ filename: "export.js" }] });
    if (path.startsWith("/git/trees/"))
      return send({
        tree: Object.entries(state.files).map(([path, body]) => ({
          type: "blob",
          mode: "100644",
          path,
          size: body.length,
          sha: blob(path),
        })),
      });
    const name = Object.keys(state.files).find(
      (name) => blob(name) === path.split("/").at(-1),
    );
    const content = Buffer.from(state.files[name]).toString("base64");
    send({ content, encoding: "base64" });
  }
  // Delivers one Socket Mode envelope and waits for its acknowledgement.
  async function event(type, payload) {
    const [socket] = [...ws.clients].slice(-1);
    const ack = once(socket, "message");
    const envelope_id = "e" + ++sent;
    socket.send(JSON.stringify({ type, envelope_id, payload }));
    if (JSON.parse((await ack)[0]).envelope_id !== envelope_id)
      throw Error("Wrong acknowledgement");
  }
  let sent = 0;
  const ws = new WebSocketServer({ server: mock });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    mock.closeAllConnections();
    mock.close();
  });
  state.url = "http://127.0.0.1:" + mock.address().port;
  return state;
}

/** The words of a message, or of one of its blocks. */
export const said = (message, block = 0) =>
  message.blocks[block].elements[0].elements
    .map((e) => e.text ?? e.url ?? "")
    .join("");

export const repo = "org/repo";
export const change = (type, operation) => ({
  kind: "project",
  operation: { type, ...operation },
});
export const channel = (operation) => change("slackChannel", operation);

/** A project in a connected workspace. Channels are linked by the test. A
 *  `saved` connection can be removed, unlike one of the environment. */
export async function workspace(t, env = {}, saved) {
  const mock = await slack(t);
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: mock.url,
    MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
    MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
    MERGEYARD_GITHUB_TOKEN: "github-token",
    ...env,
    ...(saved && { [saved.key]: "" }),
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const call = async (path, body, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    const text = await res.text();
    // The agent explains why its plan is refused, and nothing is offered.
    const { refused } = api.computer;
    if (path.endsWith("/assistant") && status >= 400 && refused) {
      assert.equal(res.status, 200);
      assert(JSON.parse(text).reply.startsWith(refused), text);
      return { error: refused };
    }
    assert.equal(res.status, status, path + " " + text);
    return text ? JSON.parse(text) : null;
  };
  api.sql = (q) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      q,
    ])
      .toString()
      .trim();
  await call("projects", { repo });
  await call("projects", { repo: "org/other" });
  const snap = async () =>
    (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const until = async (test) => {
    let last;
    for (let i = 0; i < 200; i++) {
      last = await snap();
      if (test(last)) return last;
      await delay(50);
    }
    assert.fail(
      JSON.stringify([last.requests, last.problems, last.slack, last.links]),
    );
  };
  if (saved) await call("connections", saved);
  await until((s) => s.slack[0]?.state === "Connected");
  // One message to Assistant. The model answers with these actions.
  let thread;
  const ask = async (message, actions, status = 200, project = repo) => {
    mock.plan = () => ({ reply: "Here is a suggestion.", actions });
    const res = await call(
      "projects/" + project + "/assistant",
      { message, thread: project === repo ? thread : undefined },
      status,
    );
    if (status === 200 && project === repo) thread = res.thread;
    return res;
  };
  const apply = (preview, status = 204, acknowledge = true) =>
    call(
      "changes/apply",
      { repo: preview.repo, id: preview.id, acknowledge },
      status,
    );
  const propose = async (...actions) => {
    const { preview, reply } = await ask("Please change this", actions);
    assert(preview, reply);
    return preview;
  };
  const fields = (preview) =>
    Object.fromEntries(
      preview.groups[0].items[0].impact.fields.map((f) => [
        f.label,
        [f.before, f.after],
      ]),
    );
  const say = (ts, text, extra = {}) =>
    mock.event("events_api", {
      type: "event_callback",
      team_id: "T10001",
      event_id: "ev" + ts,
      event: {
        type: "app_mention",
        channel: "C10001",
        user: "U10001",
        ts,
        text: "<@UBOT01> " + text,
        ...extra,
      },
    });
  // Presses a button under a message that the app posted.
  const press = (message, name, user = "U10002") => {
    const button = message.blocks
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.text?.text === name);
    return mock.event("interactive", {
      type: "block_actions",
      trigger_id: "press",
      team: { id: "T10001" },
      user: { id: user },
      channel: { id: message.channel },
      message: { ts: message.ts, thread_ts: message.thread_ts },
      actions: [button],
    });
  };
  const data = () =>
    JSON.parse(
      mock.turns
        .findLast((p) => p.messages.length === 2)
        .messages[1].content.slice("UNTRUSTED_DATA_JSON\n".length),
    );
  return {
    mock,
    api,
    cookie,
    call,
    snap,
    until,
    ask,
    apply,
    propose,
    fields,
    say,
    press,
    data,
  };
}
