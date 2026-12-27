import { useMemo } from "react";
import { Mark, mark, subject } from "./RunChain";
import "./run-list.css";

export type ListRun = {
  id: number;
  repo: string;
  number: number;
  title: string | null;
  state: string;
  answer: number | null;
  created: number;
  assignment: string | null;
  label: string | null;
  agent: string | null;
  setup: number | null;
  automatic: number;
  delivery: string | null;
  step: string | null;
  version: number | null;
};
type Project = { repo: string; workflow: number; graph: string | null };
type Props = {
  runs: ListRun[];
  projects: Project[];
  current?: number;
  open: (id: number) => void;
};

const two = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) =>
  d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());

// Runs grouped by local day, newest first, one thin line each.
export function RunList({ runs, projects, current, open }: Props) {
  // The agent of a step is known only for the workflow version still saved.
  const agents = useMemo(() => {
    const names = new Map<string, string>();
    for (const p of projects) {
      if (!p.graph) continue;
      try {
        for (const s of JSON.parse(p.graph).steps ?? [])
          if (s?.identity?.name)
            names.set(
              p.repo + "\n" + p.workflow + "\n" + s.id,
              s.identity.name,
            );
      } catch {}
    }
    return names;
  }, [projects]);

  const now = new Date();
  const today = dayKey(now);
  const yesterday = dayKey(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1),
  );
  const days: { key: string; runs: ListRun[] }[] = [];
  for (const r of runs) {
    const key = dayKey(new Date(r.created * 1000));
    const last = days[days.length - 1];
    if (last?.key === key) last.runs.push(r);
    else days.push({ key, runs: [r] });
  }

  return (
    <div className="runList">
      {days.map((day) => (
        <section key={day.key} aria-label={"Runs on " + day.key}>
          <h4>
            {day.key === today
              ? "Today"
              : day.key === yesterday
                ? "Yesterday"
                : day.key}
          </h4>
          {day.runs.map((r) => {
            const at = new Date(r.created * 1000);
            const work =
              r.assignment ||
              r.label ||
              (r.agent === "prepare"
                ? "Prepare environment"
                : r.setup === null
                  ? "PR review"
                  : r.setup
                    ? "Setup"
                    : "Unit tests");
            const kind = r.assignment
              ? "Read"
              : r.setup !== null
                ? "Runner"
                : r.automatic
                  ? r.delivery || "Auto"
                  : "Trial";
            const who =
              (r.step &&
                agents.get(r.repo + "\n" + r.version + "\n" + r.step)) ||
              (r.assignment
                ? "Agent task"
                : r.setup !== null
                  ? "Runner"
                  : work);
            return (
              <button
                className={"row runRow" + (current === r.id ? " active" : "")}
                key={r.id}
                onClick={() => open(r.id)}
              >
                <Mark kind={mark(r)} />
                <time dateTime={at.toISOString()} title={at.toLocaleString()}>
                  {two(at.getHours())}:{two(at.getMinutes())}
                </time>
                <span className="runWho">{who}</span>
                <span className="runTitle">
                  {r.title || [r.repo, subject(r.number)].join(" ").trim()}
                </span>
                <span className="runWhere">
                  {r.repo} {r.number > 0 ? "#" + r.number : subject(r.number)} ·{" "}
                  {work}
                </span>
                <span className={"runResult " + r.state}>
                  {r.answer === null ? r.state : r.answer ? "Yes" : "No"}
                </span>
                <span className="runKind">{kind}</span>
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}
