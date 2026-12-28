// GitHub with a project that names a private package feed, and the feed.
import { createServer } from "node:http";
import { server } from "./fixture.mjs";

export const VARIABLE = "NuGetPackageSourceCredentials_Acme";
export const ADDRESS =
  "https://pkgs.dev.azure.com/acme/_packaging/Acme/nuget/v3/index.json";
export async function setup(t) {
  const it = {
    accepts: "good-token-1",
    address: ADDRESS,
    asked: [],
    down: false,
  };
  let commit = 1;
  /** The project names another address from now on. */
  it.moves = (address) => {
    it.address = address;
    commit++;
  };
  const mock = createServer((req, res) => {
    const json = (value) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    const path = req.url.replace("/repos/org/repo", "");
    const sha = String(commit).padStart(40, "a");
    if (path === "/commits/HEAD") return json({ sha });
    if (path.startsWith("/git/trees/" + sha))
      return json({
        tree: [
          { path: "src/App.cs", type: "blob", sha: "1", size: 10 },
          { path: "NuGet.Config", type: "blob", sha: "2", size: 300 },
        ],
      });
    if (path === "/git/blobs/2") {
      const text = `<configuration><packageSources><clear />
        <add key="nuget.org" value="https://api.nuget.org/open/index.json" />
        ${it.address ? `<add key="Acme" value="${it.address}" />` : ""}
      </packageSources></configuration>`;
      return json({ content: Buffer.from(text).toString("base64") });
    }
    if (path === "/open/index.json") return json({ version: "3.0.0" });
    if (path.endsWith("/v3/index.json")) {
      const login = req.headers.authorization;
      const sent = login && Buffer.from(login.slice(6), "base64").toString();
      it.asked.push([path, sent]);
      if (it.down) return res.writeHead(503).end();
      if (sent?.split(":")[1] === it.accepts) return json({ version: "3.0.0" });
      return res.writeHead(401).end();
    }
    if (/^\/pulls\/\d+$/.test(path))
      return json({
        number: 1,
        title: "Prices",
        body: "",
        state: "open",
        draft: false,
        user: { login: "alice" },
        changed_files: 1,
        base: { sha: "b".repeat(40), ref: "main" },
        head: { sha, ref: "feature", repo: { full_name: "org/repo" } },
      });
    if (path.startsWith("/pulls")) return json([]);
    res.writeHead(404).end("{}");
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  t.after(() => mock.close());
  const url = "http://127.0.0.1:" + mock.address().port;
  const api = await server(t, {
    MERGEYARD_FIXTURE_URL: url,
    MERGEYARD_FIXTURE_FEEDS: "1",
  });
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  return Object.assign(it, { api, cookie });
}
