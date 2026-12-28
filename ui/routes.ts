export const pages = [
  "Runs",
  "Problems",
  "Setup",
  "Members",
  "Workflow",
  "GitHub",
  "Settings",
  "Agents",
  "Health",
  "Slack",
  "Computers",
  "Developers",
  "Runtime",
] as const;
/** The names that people read. An address keeps its own, so links stay valid. */
export const titles: readonly string[] = pages.map((name) =>
  name === "Problems" ? "Needs attention" : name,
);
const aliases = new Map([
  ["work", 0],
  ["requests", 0],
  ["projects", 0],
  ["add-project", 2],
  ["accounts", 10],
  ["team", 7],
  ["integrations", 9],
  ["runtimes", 10],
]);
/** The addresses of the page of a run and of a Slack request. */
export const runHash = (id: number, repo?: string) =>
  "#/runs/local/" + id + (repo ? "?project=" + encodeURIComponent(repo) : "");
export const requestHash = (id: number) => "#/runs/slack/" + id;
/** The address of a page. Only Runs can be narrowed to what Slack started. */
export function pageHash(page: number, repo = "", slack = false) {
  const query = [
    repo && "project=" + encodeURIComponent(repo),
    slack && "from=slack",
  ].filter(Boolean);
  return (
    "#/" +
    pages[page].toLowerCase() +
    (query.length ? "?" + query.join("&") : "")
  );
}
export function route(hash: string) {
  const [path, query] = hash.replace(/^#/, "").split("?", 2);
  let parts: string[] = [];
  try {
    parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return { page: 0, unresolved: true };
  }
  if (parts[0] === "team" && parts.length > 1) parts.shift();
  const root = parts[0]?.toLowerCase() || "runs";
  const index = pages.findIndex((p) => p.toLowerCase() === root);
  let page = index >= 0 ? index : (aliases.get(root) ?? 0);
  const params = new URLSearchParams(query);
  let repo = params.get("project") || undefined;
  let run: number | undefined;
  let request: number | undefined;
  let unresolved = false;
  if (root === "projects" && parts[1]) {
    repo = parts[1];
    page =
      parts[2] === "workflow" ? 4 : parts[2] && parts[2] !== "requests" ? 6 : 0;
    unresolved =
      parts[2] === "changes" || (!!parts[3] && parts[2] === "requests");
  }
  if (root === "runs" && parts[1] && parts[1] !== "new") {
    // Never interpret legacy project/kind/run tuples as local numeric IDs.
    if (
      parts.length === 3 &&
      ["local", "slack"].includes(parts[1]) &&
      /^[1-9][0-9]*$/.test(parts[2]) &&
      Number.isSafeInteger(+parts[2])
    )
      if (parts[1] === "slack") request = +parts[2];
      else run = +parts[2];
    else unresolved = true;
  }
  return {
    page,
    repo,
    // Slack requests had a list of their own before Runs showed them.
    slack:
      page === 0 &&
      (params.get("from") === "slack" ||
        root === "requests" ||
        parts[2] === "requests"),
    run,
    request,
    unresolved,
    newWork: root === "runs" && parts[1] === "new",
  };
}
