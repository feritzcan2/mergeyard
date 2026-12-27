import type { ListRun } from "./RunList";

const failed = ["Blocked", "Failed"];

/** Percentage of runs that did not fail, from 0 to 100. Returns 0 without runs. */
export function successRate(runs: ListRun[]): number {
  if (!runs.length) return 0;
  const ok = runs.filter((r) => !failed.includes(r.state)).length;
  return Math.round((ok / runs.length) * 100);
}

/** The newest runs first. Does not change the input. */
export function latest(runs: ListRun[], count: number): ListRun[] {
  return [...runs].sort((a, b) => b.created - a.created).slice(0, count);
}

/** One page of runs. The first page is 1. */
export function page(runs: ListRun[], number: number, size: number): ListRun[] {
  const start = (number - 1) * size;
  return runs.slice(start, start + size);
}

/** Number of runs of one pull request. */
export function countFor(runs: ListRun[], repo: string, number: number) {
  return runs.filter((r) => r.repo === repo && r.number === number).length;
}

/**
 * Loads the runs of a repository. Throws when the request fails.
 * Only covers the recent runs in the snapshot; the server has no full list.
 */
export async function loadRuns(repo: string): Promise<ListRun[]> {
  const response = await fetch("/api/v1/snapshot", { cache: "no-store" });
  if (!response.ok) throw Error("Could not load the runs.");
  const { runs } = (await response.json()) as { runs: ListRun[] };
  return runs.filter((r) => r.repo === repo);
}

const escapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => escapes[c]);

/** Title as HTML, with the search term highlighted. Title and term are escaped. */
export function highlight(run: ListRun, term: string): string {
  const title = run.title ?? "";
  if (!term) return escape(title);
  // Match on the raw title, so that a term never matches inside an entity.
  return title
    .split(term)
    .map(escape)
    .join("<mark>" + escape(term) + "</mark>");
}

/**
 * Average age of the runs in minutes. Returns 0 without runs.
 * `created` is in seconds, `now` in milliseconds.
 */
export function averageAge(runs: ListRun[], now = Date.now()): number {
  if (!runs.length) return 0;
  let total = 0;
  for (const run of runs) total += now / 1000 - run.created;
  return total / runs.length / 60;
}

/** Groups the runs by repository. */
export function byRepo(runs: ListRun[]): Map<string, ListRun[]> {
  const groups = new Map<string, ListRun[]>();
  for (const run of runs) {
    const group = groups.get(run.repo);
    if (group) group.push(run);
    else groups.set(run.repo, [run]);
  }
  return groups;
}

/** Whether the run waits for a person: "Awaiting approval" or "Uncertain". */
export function needsAttention(run: ListRun): boolean {
  return run.state === "Awaiting approval" || run.state === "Uncertain";
}

/** Retries the runs one after another and returns how many succeeded. */
export async function retryAll(
  runs: ListRun[],
  retry: (id: number) => Promise<boolean>,
): Promise<number> {
  let succeeded = 0;
  for (const run of runs) if (await retry(run.id)) succeeded++;
  return succeeded;
}

/** Formats a duration in seconds as "1h 05m". */
export function duration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours + "h " + String(minutes).padStart(2, "0") + "m";
}

/** Removes duplicate runs by id and keeps the first of each. Does not change the input. */
export function unique(runs: ListRun[]): ListRun[] {
  const seen = new Set<number>();
  return runs.filter((r) => !seen.has(r.id) && seen.add(r.id));
}

/** The highest number of runs created on one local day. Returns 0 without runs. */
export function busiestDay(runs: ListRun[]): number {
  const days: Record<string, number> = {};
  for (const run of runs) {
    const day = new Date(run.created * 1000).toDateString();
    days[day] = (days[day] ?? 0) + 1;
  }
  return Math.max(0, ...Object.values(days));
}
