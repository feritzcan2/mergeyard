// A connected computer without Git and Claude Code. It speaks the protocol of
// `mergeyard connect` and lets the test's own model answer, one request per
// turn. The real program is covered by computers.test.mjs.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import WebSocket from "ws";

const DATA = "UNTRUSTED_DATA_JSON\n";
const token = "f".repeat(32);

/** A Slack block with these words. */
export const paragraph = (text) => ({
  type: "rich_text",
  elements: [{ type: "rich_text_section", elements: [{ type: "text", text }] }],
});
export async function computer(t, api) {
  const base = api.options.env.MERGEYARD_FIXTURE_URL;
  const database = api.options.env.MERGEYARD_HOME + "/mergeyard.db";
  const sql = (q) =>
    execFileSync("sqlite3", ["-cmd", ".timeout 3000", database, q])
      .toString()
      .trim();
  const digest = createHash("sha256").update(token).digest("hex");
  sql(
    `INSERT INTO computers(id,name,digest,pending,expires,slots) VALUES('desk','Desk',x'${digest}',0,0,16)`,
  );
  const state = {
    ops: [],
    // The server asks for a check each time it accepts the connection.
    checks: () => state.ops.filter((o) => o.op === "check").length,
    // How and where it runs jobs. An earlier program does not say it.
    place: undefined,
    // Answers a check in another way.
    check: undefined,
    // What a test of the project's way says.
    try: () => ({ code: 0, out: "git version 2", agents: [] }),
    // Its advice after a turn that failed.
    advice: undefined,
    // Nobody is signed in where its agent runs.
    signedOut: false,
    // What a script returns, and what the coding agent changed.
    shell: () => ({ code: 0, out: "ok" }),
    // What Claude Code reports while it works, as lines of its output.
    events: () => [],
    disconnect: () => socket?.terminate(),
  };

  async function model(turn, messages, stop) {
    const res = await fetch(base + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: turn.model,
        system: turn.system,
        messages,
      }),
      signal: stop,
    });
    if (!res.ok) throw new Error("API Error: " + res.status);
    const data = await res.json();
    if (data.stop_reason !== "end_turn") throw new Error("API Error: cut off");
    return data.content.map((part) => part.text ?? "").join("");
  }
  async function use(turn, name, input) {
    const send = async (method, params) => {
      const res = await fetch(api.origin + "/computers/tools", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: api.origin,
          authorization: "Bearer " + turn.tools,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };
    const { tools } = await send("tools/list", {});
    state.tools = tools;
    assert(tools.some((tool) => tool.name === name));
    const reply = await send("tools/call", { name, arguments: input });
    return { text: reply.content[0].text, failed: reply.isError };
  }
  // The test's model answers in one JSON object. Here it becomes tool calls.
  async function assistant(turn, stop) {
    const at = turn.prompt.indexOf("\n\n" + DATA);
    const message = turn.prompt.slice(0, at);
    const data = JSON.parse(turn.prompt.slice(at + 2 + DATA.length));
    data.results = [];
    state.refused = undefined;
    let refusals = 0;
    for (;;) {
      const text = await model(
        turn,
        [
          {
            role: "user",
            content: turn.images?.length
              ? [
                  { type: "text", text: message },
                  ...turn.images.map((image) => ({
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: image.mediaType,
                      data: image.data,
                    },
                  })),
                ]
              : message,
          },
          { role: "user", content: DATA + JSON.stringify(data) },
        ],
        stop,
      );
      let answer;
      try {
        answer = JSON.parse(text);
      } catch {
        return text;
      }
      delete data.rejected;
      if (answer.reads) {
        assert(data.results.length < 30, "The test's model never finishes");
        for (const request of answer.reads) {
          const { text, failed } = await use(turn, "read", request);
          data.results.push(
            failed
              ? { request, error: text }
              : { request, data: JSON.parse(text) },
          );
        }
        continue;
      }
      if (answer.offer) await use(turn, "offer", { answers: answer.offer });
      const actions = answer.actions ?? (answer.action ? [answer.action] : []);
      if (actions.length) {
        const { text, failed } = await use(turn, "propose", { actions });
        if (failed && refusals++ < 2) {
          data.rejected = { reason: text };
          continue;
        }
        if (failed) return (state.refused = text);
      }
      return answer.reply;
    }
  }
  async function claude(turn, stop) {
    if (turn.tools && turn.prompt.includes("\n\n" + DATA))
      return assistant(turn, stop);
    const at = turn.prompt.indexOf("\n");
    const content = at < 0 ? turn.prompt : turn.prompt.slice(at + 1);
    const text = await model(turn, [{ role: "user", content }], stop);
    if (turn.tools) {
      const { text: words, use: calls, ...answer } = JSON.parse(text);
      // The model of a test can name the tools and their input itself.
      if (calls) {
        state.used = [];
        for (const [name, input] of calls)
          state.used.push(await use(turn, name, input));
        return text;
      }
      // Most tests only care about the words of a reply.
      if (words !== undefined) answer.blocks = [paragraph(words)];
      const reply = await use(turn, "reply", answer);
      if (reply.failed) throw new Error(reply.text);
    }
    return text;
  }
  async function work({ op, key, ...input }, stop, line) {
    switch (op) {
      case "check":
        return (
          (await state.check?.()) ?? { code: 0, out: "{}", place: state.place }
        );
      case "try":
        return await state.try(input, line, stop);
      case "open":
        return (await state.open?.(input, line, stop)) ?? { code: 0, out: "" };
      case "agent": {
        if (state.signedOut) {
          const text = "Not logged in · Please run /login";
          line(
            JSON.stringify({
              event: "finished",
              ok: false,
              text,
              signed_out: true,
            }),
          );
          return { code: 0, out: "", advice: state.advice };
        }
        const text = await claude(input.turn, stop);
        line(JSON.stringify({ event: "finished", ok: true, text }));
        return { code: 0, out: "" };
      }
      // The branches of a repository that is not on GitHub.
      case "refs":
        return { code: 0, out: "", refs: state.refs };
      case "clear":
        return { code: 0, out: "Deleted 2 folders." };
      case "look":
        return { code: 0, out: JSON.stringify(state.look()) };
      case "give":
        return { code: 0, out: "/job/given" };
      case "shell":
        return await state.shell(input.script, key, stop, line);
      case "claude": {
        const result = { type: "result", subtype: "success", is_error: false };
        for (const event of state.events(input.turn, key))
          line(JSON.stringify(event));
        try {
          result.result = await claude(input.turn, stop);
        } catch (e) {
          if (stop.aborted) throw e;
          Object.assign(result, { is_error: true, result: e.message });
        }
        line(JSON.stringify(result));
        return { code: 0, out: "", advice: state.advice };
      }
    }
    return { code: 0, out: "" };
  }

  let socket,
    closed = false;
  const connect = () => {
    if (closed) return;
    const address = api.origin.replace("http", "ws") + "/computers/link";
    const link = (socket = new WebSocket(address, {
      headers: { authorization: "Bearer " + token },
    }));
    const calls = new Map();
    let waiting;
    const send = (event) =>
      link.readyState === WebSocket.OPEN && link.send(JSON.stringify(event));
    const start = async (call, op, body) => {
      state.ops.push({ ...op, body: body?.toString() });
      const control = new AbortController();
      calls.set(call, control);
      try {
        const reply = await work(op, control.signal, (text) =>
          send({ line: { call, text } }),
        );
        if (!control.signal.aborted) send({ done: { call, reply } });
      } catch (e) {
        if (!control.signal.aborted)
          send({ failed: { call, reason: e.message } });
      }
      calls.delete(call);
    };
    link.on("message", (data, binary) => {
      if (binary) return void start(...waiting, data);
      const order = JSON.parse(data);
      if (order.stop) return calls.get(order.stop.call)?.abort();
      const { call, op, body } = order.start;
      if (body) waiting = [call, op];
      else void start(call, op);
    });
    link.on("error", () => {});
    link.on("close", () => {
      for (const control of calls.values()) control.abort();
      setTimeout(connect, 50).unref();
    });
  };
  connect();
  t.after(() => {
    closed = true;
    socket.terminate();
  });
  for (
    let i = 0;
    sql("SELECT info FROM computers WHERE id='desk'") !== "{}";
    i++
  ) {
    assert(i < 100, "The computer did not connect");
    await delay(20);
  }
  return state;
}
