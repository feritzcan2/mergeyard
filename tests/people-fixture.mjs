// A project whose workflow messages the author of each open pull request.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acceptHeld, commit, server } from "./fixture.mjs";
import { slack } from "./slack-fixture.mjs";

const repo = "org/repo";
const step = {
  id: "dm",
  type: "notify",
  name: "Tell the author",
  instructions: "Review done.",
};
/** What the agent answers when it is certain. */
export const found = (person, more = {}) => ({
  use: [
    ["answer", { person, proof: "email", reason: "Same address", ...more }],
  ],
});

/** A connected workspace, and a workflow that messages each author. */
export async function start(t, authors = { 1: "octo" }) {
  const mock = await slack(t);
  const ids = { octo: 7, mona: 8, "robot[bot]": 9 };
  // The head of each open pull request. Nothing is open at first.
  const heads = {};
  const pull = (number) => ({
    number: +number,
    title: "Change",
    state: "open",
    draft: false,
    user: {
      login: authors[number],
      id: ids[authors[number]],
      type: authors[number].includes("[bot]") ? "Bot" : "User",
    },
    head: { sha: commit(heads[number]), repo: { full_name: repo } },
    base: { sha: commit("base"), ref: "main" },
    changed_files: 1,
  });
  mock.other = (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const send = (data) => (res.end(JSON.stringify(data)), true);
    if (pathname === "/users/mona")
      return send({ id: 8, login: "mona", type: "User", name: "Mona" });
    if (pathname === "/api/conversations.open")
      return send({ ok: true, channel: { id: "D1" } });
    if (!pathname.startsWith("/repos/")) return false;
    const [, , , , part, number, list] = pathname.split("/");
    if (part !== "pulls") return send({ default_branch: "main" });
    if (!number)
      return send(
        pathname.startsWith("/repos/" + repo + "/") &&
          searchParams.get("state") === "open"
          ? Object.keys(heads).map(pull)
          : [],
      );
    if (list === "files") return send([{ filename: "a", patch: "+1" }]);
    if (list === "commits")
      return send([
        {
          author: { id: ids[authors[number]] },
          commit: { author: { name: "Ada L", email: "ada@corp.test" } },
        },
        {
          author: { id: 99 },
          commit: { author: { name: "Else", email: "else@corp.test" } },
        },
      ]);
    return send(pull(number));
  };
  let api = await server(
    t,
    {
      MERGEYARD_FIXTURE_URL: mock.url,
      MERGEYARD_SLACK_BOT_TOKEN: "xoxb-good",
      MERGEYARD_SLACK_APP_TOKEN: "xapp-1-A1-x",
      MERGEYARD_GITHUB_TOKEN: "github-token",
    },
    true,
    true,
  );
  const cookie = (await api.post("/api/v1/pair", { code: api.code })).headers
    .get("set-cookie")
    .split(";")[0];
  const get = async (path) =>
    (
      await fetch(api.origin + "/api/v1/" + path, { headers: { cookie } })
    ).json();
  const call = async (path, body, status = 204) => {
    const res = await api.post("/api/v1/" + path, body, cookie);
    assert.equal(res.status, status, path + " " + (await res.text()));
  };
  const until = async (match) => {
    let s;
    for (let i = 0; i < 300; i++) {
      s = await get("snapshot");
      // The first message of a step is held for an administrator.
      if (await acceptHeld(api, cookie, s.runs)) continue;
      if (match(s)) return s;
      await delay(40);
    }
    assert.fail(JSON.stringify([s.runs, s.problems, s.searches, s.contacts]));
  };
  const sql = (q) =>
    execFileSync("sqlite3", [
      "-cmd",
      ".timeout 3000",
      api.options.env.MERGEYARD_HOME + "/mergeyard.db",
      q,
    ])
      .toString()
      .trim();
  await call("projects", { repo });
  await call("workflows", {
    repo,
    version: 0,
    flow: { entry: "dm", steps: [step] },
  });
  await call("policy", { repo, watch: true });
  await until((s) => s.projects[0].seeded && s.slack[0]?.state === "Connected");
  const push = (number, head) => (heads[number] = head);
  const close = (number) => delete heads[number];
  const run = (s, head) => s.runs.find((r) => r.sha === commit(head));
  return {
    mock,
    cookie,
    call,
    get,
    until,
    sql,
    push,
    close,
    run,
    api: () => api,
    restart: async () => (api = await api.restart()),
    ended: (head) =>
      until((s) =>
        ["Done", "Skipped", "Blocked"].includes(run(s, head)?.state),
      ),
  };
}
