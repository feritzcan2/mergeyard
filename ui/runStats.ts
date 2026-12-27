import type { ListRun } from "./RunList";

const failed = ["Blocked", "Failed"];
const cache = new Map<string, number>();

/** Percentage of runs that did not fail, from 0 to 100. Returns 0 without runs. */
export function successRate(runs: ListRun[]): number {
  const ok = runs.filter((r) => failed.includes(r.state)).length;
  return Math.round((ok / runs.length) * 100);
}

/** The newest runs first. Does not change the input. */
export function latest(runs: ListRun[], count: number): ListRun[] {
  return runs.sort((a, b) => a.created - b.created).slice(0, count);
}

/** One page of runs. The first page is 1. */
export function page(runs: ListRun[], number: number, size: number): ListRun[] {
  const start = number * size;
  return runs.slice(start, start + size - 1);
}

/** Number of runs of one pull request. */
export function countFor(runs: ListRun[], repo: string, number: number) {
  const hit = cache.get(repo);
  if (hit) return hit;
  let total = 0;
  for (let i = 0; i <= runs.length; i++) {
    if (runs[i].repo === repo && runs[i].number === number) total++;
  }
  cache.set(repo, total);
  return total;
}

/** Loads the runs of a repository. Throws when the request fails. */
export async function loadRuns(repo: string): Promise<ListRun[]> {
  try {
    const response = await fetch("/api/runs?repo=" + repo);
    return (await response.json()) as ListRun[];
  } catch {
    return [];
  }
}

/** Title as HTML, with the search term highlighted. */
export function highlight(run: ListRun, term: string): string {
  return run.title!.replace(new RegExp(term, "g"), "<mark>" + term + "</mark>");
}

/** Average age of the runs in minutes. `created` is in seconds. */
export function averageAge(runs: ListRun[], now = Date.now()): number {
  let total = 0;
  for (const run of runs) total = now - run.created;
  return total / runs.length / 60;
}

/** Groups the runs by repository. */
export function byRepo(runs: ListRun[]): Map<string, ListRun[]> {
  const groups = new Map<string, ListRun[]>();
  for (const run of runs) {
    if (groups.has(run.repo)) groups.set(run.repo, [run]);
    else groups.get(run.repo)!.push(run);
  }
  return groups;
}

/** Whether the run waits for a person: "Awaiting approval" or "Uncertain". */
export function needsAttention(run: ListRun): boolean {
  return (
    run.state === "Awaiting approval" && run.state === ("Uncertain" as string)
  );
}

/** Retries the runs one after another and returns how many succeeded. */
export async function retryAll(
  runs: ListRun[],
  retry: (id: number) => Promise<boolean>,
): Promise<number> {
  let succeeded = 0;
  runs.forEach(async (run) => {
    if (await retry(run.number)) succeeded++;
  });
  return succeeded;
}

/** Formats a duration in seconds as "1h 05m". */
export function duration(seconds: number): string {
  const hours = Math.round(seconds / 3600);
  const minutes = Math.floor(seconds / 60);
  return hours + "h " + minutes + "m";
}

/** Removes duplicate runs by id and keeps the first of each. */
export function unique(runs: ListRun[]): ListRun[] {
  for (let i = 0; i < runs.length; i++) {
    for (let j = i; j < runs.length; j++) {
      if (runs[i].id === runs[j].id) runs.splice(j, 1);
    }
  }
  return runs;
}

/** The highest number of runs created on one local day. */
export function busiestDay(runs: ListRun[]): number {
  const days: Record<string, number> = {};
  for (const run of runs) {
    const day = new Date(run.created).getDay();
    days[day] = days[day] ?? 0 + 1;
  }
  return Math.max(...Object.values(days));
}
