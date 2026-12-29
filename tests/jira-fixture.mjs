// A small Jira Cloud site. It answers like the real one, also where that is
// surprising: a sign-in that it does not accept or a project that it does not
// show gives an empty search, not an error.
export const TOKEN = "jira-token";
export const saved = {
  MERGEYARD_JIRA_SITE: "https://acme.atlassian.net/jira/projects",
  MERGEYARD_JIRA_EMAIL: "bot@example.com",
  MERGEYARD_JIRA_TOKEN: TOKEN,
};
const cloud = "0aeb68bb-8040-48f1-9994-30e61701adb4";

export const issue = (number, more = {}) => ({
  id: String(10000 + number),
  key: "APP-" + number,
  fields: {
    summary: "Improve exports",
    description: "Words of the reporter",
    reporter: { accountId: "ada", displayName: "Ada Lovelace" },
    labels: ["ready-for-dev", "Second"],
    components: [{ name: "backend" }],
    status: { name: "To Do", statusCategory: { key: "new" } },
    project: { id: "7", key: "APP" },
    issuetype: { name: "Bug" },
    priority: { name: "High" },
    ...more,
  },
});

export function jira() {
  const state = {
    token: TOKEN,
    // A token with scopes is refused at the address of the site.
    scoped: false,
    // The projects that the account sees, with their components.
    projects: { APP: ["backend", "web"] },
    issues: [],
    // How many issues one page of a search has.
    page: 100,
    searches: [],
    comments: [],
    said: [],
    // A status for new comments instead of accepting them. "lost" accepts
    // one and breaks the connection before the answer.
    refuse: undefined,
    answer,
  };
  function answer(req, res, raw) {
    const url = new URL(req.url, "http://local");
    const send = (body, status = 200, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
      return true;
    };
    if (url.pathname === "/_edge/tenant_info") return send({ cloudId: cloud });
    const common = "/ex/jira/" + cloud;
    const outside = url.pathname.startsWith(common);
    const full = outside ? url.pathname.slice(common.length) : url.pathname;
    if (!full.startsWith("/rest/api/2/")) return false;
    const path = full.slice("/rest/api/2".length);
    const [email, token] = Buffer.from(
      (req.headers.authorization ?? "").replace("Basic ", ""),
      "base64",
    )
      .toString()
      .split(":");
    const known =
      email === "bot@example.com" &&
      token === state.token &&
      outside === state.scoped;
    const denied = known
      ? {}
      : { "x-seraph-loginreason": "AUTHENTICATED_FAILED" };
    if (path === "/myself")
      return known
        ? send({ accountId: "bot", displayName: "MergeYard bot" })
        : send("Client must be authenticated", 401);
    if (path === "/search/jql") {
      const jql = url.searchParams.get("jql");
      state.searches.push(jql);
      const [, project] = jql.match(/^project = "(\w+)" AND /);
      const shown = known && project in state.projects ? state.issues : [];
      const from = Number(url.searchParams.get("nextPageToken") ?? 0);
      const next = from + state.page;
      const last = next >= shown.length;
      return send(
        {
          issues: shown.slice(from, next).map((i) => {
            // Only what was asked for.
            const { description, ...fields } = i.fields;
            return { ...i, fields };
          }),
          isLast: last,
          ...(last ? {} : { nextPageToken: String(next) }),
        },
        200,
        denied,
      );
    }
    if (path === "/project/search")
      return send(
        {
          isLast: true,
          values: Object.keys(known ? state.projects : {}).map((key) => ({
            key,
            name: "The " + key,
          })),
        },
        200,
        denied,
      );
    const [, project] = path.match(/^\/project\/(\w+)\/components$/) ?? [];
    if (project)
      return known && state.projects[project]
        ? send(state.projects[project].map((name) => ({ name })))
        : send({ errorMessages: ["No project could be found"] }, 404, denied);
    const [, id, comments] = path.match(/^\/issue\/(\d+)(\/comment)?$/) ?? [];
    const found = known && state.issues.find((i) => i.id === id);
    if (!found) return send({ errorMessages: ["Not there"] }, 404, denied);
    if (!comments) return send(found);
    if (req.method === "GET")
      return send({
        comments: [...state.comments, ...state.said].reverse().map((c) => ({
          author: { accountId: "bot", displayName: "MergeYard bot" },
          created: "2026-12-29T10:00:00.000+0000",
          ...c,
        })),
      });
    if (typeof state.refuse === "number") return send({}, state.refuse);
    state.said.push({ issue: id, ...JSON.parse(raw) });
    if (state.refuse === "lost") {
      state.refuse = undefined;
      res.destroy();
      return true;
    }
    return send({ id: "1" }, 201);
  }
  return state;
}
