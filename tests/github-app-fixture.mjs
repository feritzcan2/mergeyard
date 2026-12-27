// A GitHub that knows one App. It accepts only correctly signed requests from
// it, and hands out tokens that are limited as they were asked for.
import { createServer } from "node:http";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const pair = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
export const key = pair.privateKey;
const app = {
  id: 4242,
  slug: "mergeyard-org",
  name: "MergeYard <org>",
  owner: { login: "org", type: "Organization" },
  html_url: "https://github.com/apps/mergeyard-org",
  client_secret: "client-secret-value",
  pem: key,
};
/** The app as a server keeps it after its creation. */
export function saveApp(api, change = {}) {
  writeFileSync(
    join(api.options.env.MERGEYARD_HOME, "MERGEYARD_GITHUB_APP.secret"),
    JSON.stringify({
      id: app.id,
      slug: app.slug,
      name: app.name,
      owner: "org",
      organization: true,
      key,
      ...change,
    }),
    { mode: 0o600 },
  );
}

/** `route` answers what belongs to a repository. It gets the token's limits. */
export async function appGithub(t, route = () => undefined, git) {
  const state = {
    codes: ["good-code"],
    installed: ["org/repo"],
    suspended: false,
    unknown: false,
    /** GitHub fails when it is asked about the App. */
    broken: false,
    permissions: {
      metadata: "read",
      contents: "write",
      pull_requests: "write",
      deployments: "read",
    },
    /** token → what it was asked for */
    tokens: new Map(),
    made: 0,
    calls: [],
    url: "",
    /** How long a new token lasts, in minutes. */
    minutes: 60,
  };
  const signed = (header = "") => {
    const [head, claims, signature] = header.replace("Bearer ", "").split(".");
    if (!signature) return false;
    const { iss, iat, exp } = JSON.parse(Buffer.from(claims, "base64url"));
    const now = Date.now() / 1000;
    return (
      iss === String(app.id) &&
      iat <= now &&
      exp > now &&
      exp - iat <= 600 &&
      createVerify("RSA-SHA256")
        .update(head + "." + claims)
        .verify(pair.publicKey, signature, "base64url")
    );
  };
  const mock = createServer(async (req, res) => {
    if (git?.(req, res, state)) return;
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const { pathname } = new URL(req.url, "http://localhost");
    // GitHub's own page. A person confirms there, then GitHub sends them back.
    if (pathname.endsWith("/settings/apps/new")) {
      const form = new URLSearchParams(raw);
      const back = new URL(JSON.parse(form.get("manifest")).redirect_url);
      back.search =
        "?code=good-code&state=" +
        new URL(req.url, "http://localhost").searchParams.get("state");
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<a href="${back}">Create GitHub App for org</a>`);
    }
    const body = raw ? JSON.parse(raw) : undefined;
    const send = (data, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const auth = req.headers.authorization;
    const token = auth?.replace("Bearer ", "");
    const call = { method: req.method, path: pathname, url: req.url, token };
    state.calls.push({ ...call, body });
    const code = pathname.match(/^\/app-manifests\/(.+)\/conversions$/)?.[1];
    if (code) {
      if (auth || !state.codes.includes(code)) return send({}, 404);
      state.codes = [];
      return send(app, 201);
    }
    const installation = {
      id: 77,
      account: { login: "org" },
      suspended_at: state.suspended ? "2026-01-01T00:00:00Z" : null,
      permissions: state.permissions,
    };
    const asked = pathname.match(/^\/repos\/(.+)\/installation$/)?.[1];
    if (asked || pathname.startsWith("/app/")) {
      if (state.broken) return send({}, 503);
      if (!signed(auth)) return send({}, 401);
      if (state.unknown) return send({ message: "Integration not found" }, 404);
      if (pathname === "/app/installations")
        return send(state.installed.length ? [installation] : []);
      if (asked)
        return state.installed.includes(asked)
          ? send(installation)
          : send({ message: "Not Found" }, 404);
      if (pathname !== "/app/installations/77/access_tokens" || !body)
        return send({}, 404);
      for (const [name, level] of Object.entries(body.permissions))
        if (
          !state.permissions[name] ||
          (level === "write" && state.permissions[name] !== "write")
        )
          return send({ message: "Not granted" }, 422);
      const made = "ghs_app" + state.made++;
      state.tokens.set(made, body);
      const end = new Date(Date.now() + state.minutes * 60000);
      const expires_at = end.toISOString().slice(0, 19) + "Z";
      return send({ token: made, expires_at }, 201);
    }
    const limits = state.tokens.get(token);
    if (token?.startsWith("ghs_") && !limits) return send({}, 401);
    if (pathname === "/installation/repositories" && limits)
      return send({
        total_count: state.installed.length,
        repositories: state.installed.map((full_name) => ({
          full_name,
          private: true,
          pushed_at: "2026-02-01T00:00:00Z",
        })),
      });
    // An app has no user of its own.
    if (pathname === "/user")
      return token?.startsWith("ghs_")
        ? send({}, 403)
        : send({ id: 7, login: "octo" });
    if (pathname === "/users/mergeyard-org%5Bbot%5D" && limits)
      return send({ id: 9001, login: "mergeyard-org[bot]", type: "Bot" });
    const answer = await route({ ...call, body, limits });
    if (answer === undefined) return send({}, 404);
    send(answer.data ?? {}, answer.status ?? 200);
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mock.closeAllConnections();
    mock.close();
  });
  state.url = "http://127.0.0.1:" + mock.address().port;
  return state;
}
