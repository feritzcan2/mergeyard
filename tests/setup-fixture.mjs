// GitHub with the repositories that a new project can choose.
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { server } from "./fixture.mjs";

export async function setupServer(t, env = {}) {
  const state = { refuse: false };
  const github = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    if (state.refuse) return res.writeHead(401).end("{}");
    if (pathname === "/user") return res.end('{"id":7,"login":"octo"}');
    if (pathname !== "/user/repos") return res.writeHead(404).end("{}");
    const repo = (full_name, more = {}) => ({
      full_name,
      private: false,
      archived: false,
      ...more,
    });
    res.end(
      JSON.stringify(
        searchParams.get("page") === "1"
          ? [
              repo("acme/payments", { private: true }),
              repo("acme/old", { archived: true }),
              ...Array.from({ length: 98 }, (_, i) => repo("acme/lib-" + i)),
            ]
          : [repo("acme/last")],
      ),
    );
  });
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    github.close();
    github.closeAllConnections();
  });
  const api = await server(
    t,
    {
      MERGEYARD_FIXTURE_URL: "http://127.0.0.1:" + github.address().port,
      ...env,
    },
    false,
  );
  const sql = (query) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      join(api.options.env.MERGEYARD_HOME, "mergeyard.db"),
      query,
    ])
      .toString()
      .trim();
  return { ...api, state, sql };
}
