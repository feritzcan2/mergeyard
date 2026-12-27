import { useEffect, useState } from "react";
import type { Run } from "./app";
import { Markdown } from "./Markdown";
import { executions, outcome } from "./RunChain";

/** Whether a run prints an output instead of writing a report. */
export const prints = (run: Pick<Run, "setup" | "stepType">) =>
  run.setup !== null || run.stepType === "command";

/** The nearest results before a run. After parallel branches there is one for
 *  each of them. `missing` receives a run that the list does not hold. */
function leading(run: Run, runs: Run[], missing: number[]): Run[] {
  const from = (r: Run) =>
    ["read", "write", "command"].includes(r.stepType ?? "") && r.result
      ? [r]
      : leading(r, runs, missing);
  if (run.joinedFork != null) {
    const group = executions(runs).get(run.id) ?? [];
    return group
      .filter((r) => r.branchRoot && r.parent === run.joinedFork)
      .flatMap((root) => {
        let tip = root;
        for (let next: Run | undefined = root; next;) {
          tip = next;
          next = group.find((r) => r.parent === tip.id && !r.branchRoot);
        }
        return from(tip);
      });
  }
  if (run.parent === null) return [];
  const parent = runs.find((r) => r.id === run.parent);
  if (parent) return from(parent);
  missing.push(run.parent);
  return [];
}

/** What a person needs to answer an approval: the results that led to it. */
export function EarlierResults({
  run,
  runs,
  open,
}: {
  run: Run;
  runs: Run[];
  open: (id: number, repo?: string) => void;
}) {
  const [older, add] = useState<Run[]>([]);
  const missing: number[] = [];
  const results = [...new Set(leading(run, [...runs, ...older], missing))];
  const next = missing[0];
  useEffect(() => {
    if (!next) return;
    const reader = new AbortController();
    fetch("/api/v1/runs/" + next + "?repo=" + encodeURIComponent(run.repo), {
      cache: "no-store",
      signal: reader.signal,
    })
      .then((res) => (res.ok ? res.json() : Promise.reject()))
      .then((found: Run) => add((all) => [...all, found]))
      .catch(() => {});
    return () => reader.abort();
  }, [next, run.repo]);
  return results.map((r) => (
    <section
      key={r.id}
      className={"runOutput" + (prints(r) ? " log" : "")}
      aria-label={"Result of " + (r.label ?? "the step before")}
    >
      <div className="runTop">
        <h3>
          {r.label || "Step before"} · {outcome(r)}
        </h3>
        <button onClick={() => open(r.id, r.repo)}>Run #{r.id}</button>
      </div>
      {prints(r) ? <pre>{r.result}</pre> : <Markdown text={r.result!} />}
    </section>
  ));
}
