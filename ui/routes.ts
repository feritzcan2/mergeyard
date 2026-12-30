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
  "Jira",
  "Tasks",
] as const;
/** The names that people read. An address keeps its own, so links stay valid. */
export const titles: readonly string[] = pages.map((name) =>
  name === "Problems" ? "Needs attention" : name,
);
export const TASKS = 14;
/** The pages that somebody who only watches has. */
export const watching = [0, 1, TASKS];
/** The addresses of the page of a run and of a Slack request. */
export const runHash = (id: number, repo?: string) =>
  "#/runs/local/" + id + (repo ? "?project=" + encodeURIComponent(repo) : "");
export const requestHash = (id: number) => "#/runs/slack/" + id;
export const taskHash = (id: number, repo?: string) =>
  "#/tasks/" + id + (repo ? "?project=" + encodeURIComponent(repo) : "");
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
  const root = parts[0]?.toLowerCase() || "runs";
  const index = pages.findIndex((p) => p.toLowerCase() === root);
  let page = Math.max(index, 0);
  const params = new URLSearchParams(query);
  let repo = params.get("project") || undefined;
  let run: number | undefined;
  let request: number | undefined;
  let task: number | undefined;
  let unresolved = false;
  if (root === "projects" && parts[1]) {
    repo = parts[1];
    page = parts[2] === "workflow" ? 4 : parts[2] ? 6 : 0;
  }
  if (root === "runs" && parts[1] && parts[1] !== "new") {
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
  if (root === "tasks" && parts[1]) {
    if (
      parts.length === 2 &&
      /^[1-9][0-9]*$/.test(parts[1]) &&
      Number.isSafeInteger(+parts[1])
    )
      task = +parts[1];
    else unresolved = true;
  }
  return {
    page,
    repo,
    task,
    slack: page === 0 && params.get("from") === "slack",
    run,
    request,
    unresolved,
    newWork: root === "runs" && parts[1] === "new",
  };
}
