// Local stand-ins for every service that Connections can check.
// Credentials that start with "bad" are refused.
import { createServer } from "node:http";

export async function services(t) {
  const state = { calls: [], down: false, revoked: false, url: "" };
  const mock = createServer((req, res) => {
    req.resume();
    const answer = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const { pathname } = new URL(req.url, "http://localhost");
    state.calls.push(req.method + " " + pathname);
    if (state.down) return answer(503, {});
    const secret = (
      req.headers.authorization ??
      req.headers["x-api-key"] ??
      req.headers["api-key"] ??
      ""
    ).replace("Bearer ", "");
    const refused = state.revoked || !secret || secret.startsWith("bad");
    if (pathname.startsWith("/api/")) {
      if (refused) return answer(200, { ok: false, error: "invalid_auth" });
      if (pathname === "/api/auth.test")
        return answer(200, {
          ok: true,
          team: "Acme",
          team_id: "T1",
          user_id: "U1",
          bot_id: "B1",
        });
      return answer(200, { ok: true, url: "ws://127.0.0.1:9" });
    }
    if (refused) return answer(401, {});
    if (pathname === "/user") return answer(200, { id: 7, login: "octo" });
    if (pathname === "/v1/models")
      return answer(200, {
        data: [{ type: "model", id: "model-1", display_name: "Model One" }],
      });
    if (pathname === "/v1/models/alias")
      return answer(200, { type: "model", id: "model-1" });
    if (pathname === "/graphql")
      return answer(200, {
        data: { actor: { accounts: [{ id: 1 }, { id: 2 }] } },
      });
    answer(404, {});
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.close();
    mock.closeAllConnections();
  });
  state.url = "http://127.0.0.1:" + mock.address().port;
  return state;
}
