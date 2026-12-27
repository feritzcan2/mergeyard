import { useMemo } from "react";
import { marks, requestText, stage, type Request } from "./RequestLane";
import { plain, slackNames, type Intake } from "./Requests";
import { Mark, Worked, mark, outcome, subject } from "./RunChain";
import type { Labels } from "./steps";
import "./run-list.css";

export type ListRun = {
  id: number;
  repo: string;
  number: number;
  title: string | null;
  state: string;
  answer: number | null;
  trialAnswer?: number | null;
  created: number;
  assignment: string | null;
  label: string | null;
  stepType: string | null;
  labels?: Labels | null;
  setup: number | null;
  automatic: number;
  delivery: string | null;
  step: string | null;
  version: number | null;
  worked?: number | null;
  workingSince?: number | null;
};
type Project = { repo: string; workflow: number; graph: string | null };
type Props = {
  runs: ListRun[];
  projects: Project[];
  current?: number;
  open: (id: number) => void;
  /** The channel agent works on a request before its first run exists. */
  requests?: Request[];
  links?: Intake["links"];
  names?: Intake["names"];
  problems: { repo: string; code: string }[];
  openRequest: (id: number) => void;
};

const two = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) =>
  d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());

// Runs grouped by local day, newest first, one thin line each.
export function RunList({
  runs,
  projects,
  current,
  open,
  requests = [],
  links = [],
  names,
  problems,
  openRequest,
}: Props) {
  // The agent of a step is known only for the workflow version still saved.
  const agents = useMemo(() => {
    const names = new Map<string, string>();
    for (const p of projects) {
      if (!p.graph) continue;
      try {
        const graph = JSON.parse(p.graph);
        for (const s of graph.steps ?? []) {
          if (s?.identity?.name)
            names.set(
              p.repo + "\n" + p.workflow + "\n" + s.id,
              s.identity.name,
            );
          if (s?.id === graph.slack) names.set(p.repo, s.name);
        }
      } catch {}
    }
    return names;
  }, [projects]);

  const now = new Date();
  const today = dayKey(now);
  const yesterday = dayKey(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1),
  );
  const known = slackNames(names);
  // Newest first. A request stands where its thread began.
  const rows: (ListRun | (Request & { created: number }))[] = [
    ...runs,
    ...requests.map((r) => ({ ...r, created: Number(r.thread) })),
  ].sort((a, b) => b.created - a.created);
  const days: { key: string; runs: typeof rows }[] = [];
  for (const r of rows) {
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
            const time = (
              <time dateTime={at.toISOString()} title={at.toLocaleString()}>
                {two(at.getHours())}:{two(at.getMinutes())}
              </time>
            );
            if ("thread" in r) {
              const link = links.find(
                (l) => l.team === r.team && l.channel === r.channel,
              );
              const text = requestText(r, links, problems);
              return (
                <button
                  className="row runRow"
                  key={"request" + r.id}
                  onClick={() => openRequest(r.id)}
                >
                  <Mark kind={marks[stage(r, link)[2]]} />
                  {time}
                  <span className="runWho">Channel agent</span>
                  <span className="runTitle">
                    {plain(r.title, known) || subject(-r.id)}
                  </span>
                  <span className="runWhere">
                    {r.repo} {subject(-r.id)} · {agents.get(r.repo) ?? "Define"}
                  </span>
                  <span className={"runResult " + r.state}>{text}</span>
                  <Worked
                    worked={r.worked}
                    since={text === "Working" ? r.workingSince : null}
                  />
                  <span className="runKind">Slack</span>
                </button>
              );
            }
            const work =
              r.assignment ||
              r.label ||
              (r.setup === null
                ? "PR review"
                : r.setup
                  ? "Setup"
                  : "Unit tests");
            const kind = r.assignment
              ? "Read"
              : r.setup !== null
                ? "Command"
                : r.automatic
                  ? r.delivery || "Auto"
                  : "Trial";
            const who =
              (r.step &&
                agents.get(r.repo + "\n" + r.version + "\n" + r.step)) ||
              (r.assignment
                ? "Agent task"
                : r.setup !== null
                  ? "Command"
                  : work);
            return (
              <button
                className={"row runRow" + (current === r.id ? " active" : "")}
                key={r.id}
                onClick={() => open(r.id)}
              >
                <Mark kind={mark(r)} />
                {time}
                <span className="runWho">{who}</span>
                <span className="runTitle">
                  {r.title || [r.repo, subject(r.number)].join(" ").trim()}
                </span>
                <span className="runWhere">
                  {r.repo} {r.number > 0 ? "#" + r.number : subject(r.number)} ·{" "}
                  {work}
                </span>
                <span className={"runResult " + r.state}>{outcome(r)}</span>
                <Worked worked={r.worked} since={r.workingSince} />
                <span className="runKind">{kind}</span>
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}
