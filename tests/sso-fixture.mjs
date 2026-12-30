// A team server behind HTTPS and a sign-in service with OpenID Connect.
import { createServer, request } from "node:http";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { server } from "./fixture.mjs";

const base64 = (value) => Buffer.from(value).toString("base64url");

/** Knows one client. `user` is whoever is signed in there. */
export async function provider(t) {
  const state = {
    client: "mergeyard",
    secret: "client+secret/value",
    user: {
      sub: "Ada-1",
      name: "Ada <b>",
      preferred_username: "ada@corp.test",
    },
    /** Changes what the next ID tokens say. */
    claims: {},
    methods: ["client_secret_basic"],
    /** Runs before the answer with the token. */
    before: async () => {},
    codes: new Map(),
    asked: [],
    issuer: "",
  };
  const service = createServer(async (req, res) => {
    const url = new URL(req.url, state.issuer);
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/corp/.well-known/openid-configuration")
      return json(200, {
        issuer: state.issuer,
        authorization_endpoint: state.issuer + "/authorize",
        token_endpoint: state.issuer + "/token",
        token_endpoint_auth_methods_supported: state.methods,
      });
    if (url.pathname === "/corp/authorize") {
      const q = Object.fromEntries(url.searchParams);
      state.asked.push(q);
      const code = "code-" + state.asked.length;
      state.codes.set(code, q);
      const back = new URL(q.redirect_uri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.state);
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname !== "/corp/token") return json(404, {});
    let body = "";
    for await (const part of req) body += part;
    const form = Object.fromEntries(new URLSearchParams(body));
    const basic = Buffer.from(
      (req.headers.authorization ?? "").replace("Basic ", ""),
      "base64",
    )
      .toString()
      .split(":")
      .map(decodeURIComponent);
    const [client, secret] = state.methods.includes("client_secret_post")
      ? [form.client_id, form.client_secret]
      : basic;
    if (client !== state.client || secret !== state.secret)
      return json(401, { error: "invalid_client" });
    const q = state.codes.get(form.code);
    state.codes.delete(form.code);
    const challenge = createHash("sha256")
      .update(form.code_verifier ?? "")
      .digest("base64url");
    if (q?.code_challenge !== challenge || q.redirect_uri !== form.redirect_uri)
      return json(400, { error: "invalid_grant" });
    await state.before();
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: state.issuer,
      aud: q.client_id,
      nonce: q.nonce,
      iat: now,
      exp: now + 300,
      ...state.user,
      ...state.claims,
    };
    json(200, {
      token_type: "Bearer",
      id_token: `${base64("{}")}.${base64(JSON.stringify(claims))}.signature`,
    });
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => service.close());
  state.issuer = `http://127.0.0.1:${service.address().port}/corp`;
  return state;
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  return port;
}

/** `ask` stands for the HTTPS proxy in front of the server. */
export async function team(t, origin = "https://team.test", env = {}) {
  const port = await freePort();
  const api = await server(t, {
    MERGEYARD_ORIGIN: origin,
    MERGEYARD_PORT: String(port),
    ...env,
  });
  const ask = (path, { method = "GET", body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: {
            host: new URL(origin).host,
            "x-forwarded-proto": "https",
            ...(method === "GET"
              ? {}
              : { origin, "content-type": "application/json" }),
            ...headers,
          },
        },
        async (res) => {
          let text = "";
          for await (const part of res) text += part;
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            cookies: (res.headers["set-cookie"] ?? []).map(
              (c) => c.split(";")[0],
            ),
            json: () => JSON.parse(text),
          });
        },
      );
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
  const post = (path, body = {}, cookie = "") =>
    ask("/api/v1/" + path, { method: "POST", body, headers: { cookie } });
  const get = (path, cookie = "") =>
    ask("/api/v1/" + path, { headers: { cookie } });
  const sql = (text) =>
    execFileSync("sqlite3", [
      join(api.options.env.MERGEYARD_HOME, "mergeyard.db"),
      ".timeout 5000",
      text,
    ])
      .toString()
      .trim();
  const admin = (await post("pair", { code: api.code })).cookies[0];
  return { ...api, port, ask, post, get, sql, admin };
}
