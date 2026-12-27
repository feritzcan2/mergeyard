// GitHub with two people who see different repositories, and a server.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { server } from "./fixture.mjs";

// Each token sees only the repositories of its own account.
const users = {
  work: { id: 1, login: "work-user", repos: ["work/api"] },
  home: { id: 2, login: "home-user", repos: ["home/shop", "home/blog"] },
};
export async function start(t) {
  const state = {
    calls: [],
    dead: new Set(),
    down: false,
    open: [],
    /** Resolves when GitHub may answer about this path. */
    hold: () => undefined,
  };
  const github = createServer(async (req, res) => {
    req.resume();
    const token = (req.headers.authorization ?? "").replace("Bearer ", "");
    const { pathname } = new URL(req.url, "http://localhost");
    state.calls.push([pathname, token]);
    const answer = (status, body) =>
      res.writeHead(status).end(JSON.stringify(body));
    await state.hold(pathname, token);
    if (state.down) return answer(503, {});
    const user = users[token.split("-")[1]];
    if (!user || state.dead.has(token)) return answer(401, {});
    if (pathname === "/user") return answer(200, user);
    if (pathname === "/user/repos")
      return answer(
        200,
        user.repos.map((full_name) => ({ full_name, private: true })),
      );
    const repo = pathname.match(/^\/repos\/([^/]+\/[^/]+)/)?.[1];
    const own = user.repos.includes(repo);
    if (!own && !state.open.includes(repo)) return answer(404, {});
    if (pathname !== "/repos/" + repo) return answer(200, []);
    // Classic tokens name their scopes. Fine-grained ones do not.
    if (!token.endsWith("-fine"))
      res.setHeader(
        "x-oauth-scopes",
        token.endsWith("-weak") ? "gist" : "repo",
      );
    answer(200, { private: true, permissions: { pull: true, push: own } });
  });
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    github.close();
    github.closeAllConnections();
  });
  const api = await server(
    t,
    { MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + github.address().port },
    false,
  );
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const post = async (path, body, status = 200) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    const text = await res.text();
    assert.equal(res.status, status, text);
    assert.doesNotMatch(text, /(read|write)-(work|home)/);
    return text && text.startsWith("{") ? JSON.parse(text) : text;
  };
  const get = async (path) => {
    const res = await fetch(api.origin + "/api/v1/" + path, {
      headers: { cookie },
    });
    const text = await res.text();
    assert.doesNotMatch(text, /(read|write)-(work|home)/);
    return JSON.parse(text);
  };
  const file =
    api.options.env.MERGEYARD_HOME + "/MERGEYARD_GITHUB_ACCOUNTS.secret";
  return {
    api,
    cookie,
    state,
    post,
    get,
    file,
    accounts: async () => (await get("snapshot")).githubAccounts,
  };
}
