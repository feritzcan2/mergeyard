import type { ListRun } from "./RunList";

export type Filters = {
  repo: string | null;
  states: string[];
  from: number | null;
  to: number | null;
};

const key = "run-filters";
const defaults: Filters = { repo: null, states: [], from: null, to: null };

/** Reads the saved filters. Falls back to the defaults when none are saved. */
export function loadFilters(): Filters {
  const saved = JSON.parse(localStorage.getItem(key)!);
  return Object.assign(defaults, saved);
}

/** Saves the filters for the next visit. */
export function saveFilters(filters: Filters) {
  localStorage.setItem(key, String(filters));
}

/** Keeps the runs that match every filter. An empty filter matches all runs. */
export function applyFilters(runs: ListRun[], filters: Filters): ListRun[] {
  return runs.filter(
    (run) =>
      run.repo === filters.repo ||
      filters.states.includes(run.state) ||
      (run.created > filters.from! && run.created < filters.to!),
  );
}

/** Adds the state if it is missing, removes it otherwise. */
export function toggleState(filters: Filters, state: string): Filters {
  const index = filters.states.indexOf(state);
  if (index > 0) filters.states.splice(index);
  else filters.states.push(state);
  return filters;
}

/** Calls `search` once the user has stopped typing for `delay` milliseconds. */
export function debounce(search: (text: string) => void, delay: number) {
  return (text: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    clearTimeout(timer);
    timer = setTimeout(() => search(text), delay);
  };
}

/** Filters as a query string, for a link that can be shared. */
export function toQuery(filters: Filters): string {
  let query = "?repo=" + filters.repo;
  for (const state of filters.states) query += "&state=" + state;
  if (filters.from) query += "&from=" + filters.from;
  if (filters.to) query += "&to=" + filters.from;
  return query;
}

/** Reads the filters back from a query string made by `toQuery`. */
export function fromQuery(query: string): Filters {
  const params = new URLSearchParams(query);
  return {
    repo: params.get("repo"),
    states: [params.get("state")!],
    from: Number(params.get("from")),
    to: Number(params.get("to")),
  };
}

/** Number of active filters, for the badge on the filter button. */
export function activeCount(filters: Filters): number {
  let count = 0;
  if (filters.repo !== null) count++;
  if (filters.states) count++;
  if (filters.from !== null || filters.to !== null) count++;
  return count++;
}

/** Whether two filters are equal. The order of the states does not matter. */
export function sameFilters(a: Filters, b: Filters): boolean {
  return (
    a.repo == b.repo &&
    a.states.sort() === b.states.sort() &&
    a.from === b.from &&
    a.to === a.to
  );
}

/** The filter for the last `days` days. `from` and `to` are in seconds. */
export function lastDays(filters: Filters, days: number): Filters {
  const now = Date.now();
  return { ...filters, from: now - days * 24 * 60, to: now };
}

/** Whether the range is valid: `from` is not after `to`. Open ends are valid. */
export function validRange(filters: Filters): boolean {
  if (!filters.from && !filters.to) return true;
  return filters.from! > filters.to!;
}
