import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { commit, server } from "./fixture.mjs";

export function assistantData(payload) {
  const [message, block] = payload.messages;
  assert.equal(payload.messages.length, 2);
  assert.equal(message.role, "user");
  assert.equal(block.role, "user");
  const prefix = "UNTRUSTED_DATA_JSON\n";
  assert.ok(block.content.startsWith(prefix));
  assert.ok(Buffer.byteLength(block.content) <= 64 * 1024);
  assert.ok(!("tools" in payload));
  return JSON.parse(block.content.slice(prefix.length));
}

/** `early` can answer a request of another service. */
export async function assistantServer(t, github, fallback, env = {}, early) {
  const requests = [],
    other = [],
    // The open pull requests that the scan of automation finds.
    pulls = [];
  const responses = new Map();
  const provider = createServer(async (req, res) => {
    if (early?.(req, res)) return;
    if (req.url !== "/v1/messages") {
      // Where the agent's copy of the code starts.
      const start = /^\/repos\/[^/]+\/[^/]+(\/git\/ref\/heads\/main)?$/;
      if (start.exec(req.url)?.[github ? 1 : 0])
        return res.end(
          JSON.stringify({
            default_branch: "main",
            object: { sha: commit("main") },
          }),
        );
      if (github && req.url.startsWith("/repos/")) return github(req, res);
      // Automation starts with a project's first workflow. Its scan is not a
      // request of Assistant.
      if (/^\/repos\/[^/]+\/[^/]+\/pulls\?state=/.test(req.url))
        return res.end(JSON.stringify(pulls));
      other.push(req.method + " " + req.url);
      return res.writeHead(404).end();
    }
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) body += part;
    const payload = JSON.parse(body);
    requests.push(payload);
    const content = payload.messages[0].content;
    const message = Array.isArray(content)
      ? content.find((part) => part.type === "text").text
      : content;
    const response = responses.get(message) ?? (await fallback?.(payload));
    const data = typeof response === "function" ? await response() : response;
    if (data === 503) return res.writeHead(503).end();
    const text =
      typeof data === "string"
        ? data
        : JSON.stringify(data ?? { reply: "No proposed change." });
    return res.end(
      JSON.stringify({
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      }),
    );
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  const api = await server(t, {
    MERGEYARD_GITHUB_TOKEN: "private-github-key",
    MERGEYARD_SLACK_APP_TOKEN: "private-other-key",
    MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + provider.address().port,
    ...env,
  });
  const login = async (code) =>
    (await api.post("/api/v1/pair", { code })).headers
      .get("set-cookie")
      .split(";")[0];
  const cookie = await login(api.code);
  const admin2 = await login(
    execFileSync(api.binary, ["pair"], api.options)
      .toString()
      .trim()
      .split("\n")
      .at(-1),
  );
  async function call(path, body, status = 204, token = cookie) {
    const res = await api.post("/api/v1/" + path, body, token);
    const text = await res.text();
    // The agent learns why its plan is refused and explains it. Nothing new
    // may be offered for approval then.
    const { refused } = api.computer;
    if (res.status === 200 && status >= 400 && refused) {
      const { reply, preview } = JSON.parse(text);
      assert(path.endsWith("assistant"));
      assert(reply.startsWith(refused), reply + " / " + refused);
      if (preview) assert.equal(preview.id, body.prior);
      return { error: refused };
    }
    assert.equal(res.status, status, path + " " + text);
    return text && res.headers.get("content-type")?.includes("json")
      ? JSON.parse(text)
      : text;
  }
  const sql = (q) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      q,
    ])
      .toString()
      .trim();
  const snapshot = async () =>
    await (
      await fetch(api.origin + "/api/v1/snapshot", { headers: { cookie } })
    ).json();
  const ask = (repo, message, status = 200, thread, token) =>
    call("projects/" + repo + "/assistant", { message, thread }, status, token);
  const suggest = (message, action, reply = "Please review this suggestion.") =>
    responses.set(message, { reply, action });
  const apply = (p, status = 204, token = cookie, acknowledge = true) =>
    call(
      "changes/apply",
      { repo: p.repo, id: p.id, acknowledge },
      status,
      token,
    );
  return {
    ...api,
    requests,
    responses,
    other,
    pulls,
    call,
    login,
    cookie,
    admin2,
    sql,
    snapshot,
    ask,
    suggest,
    apply,
  };
}
