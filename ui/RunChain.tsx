import { scheduleText } from "./schedules";
import { useEffect, useState } from "react";
import { answerOf, type Labels } from "./steps";
import "./run-chain.css";

export type RunSource =
  | {
      kind: "issue";
      triggerId: string;
      id: number;
      number: number;
      url: string;
    }
  | {
      kind: "jira";
      triggerId: string;
      id: number;
      key: string;
      url: string;
    }
  | {
      kind: "branch";
      triggerId: string;
      branch: string;
      before: string;
      sha: string;
    }
  | {
      kind: "schedule";
      triggerId: string;
      due: number;
      time?: string;
      every?: number;
      days?: string[];
      zone?: string;
    };
export type RunLink = {
  source?: RunSource | null;
  id: number;
  parent: number | null;
  repo?: string;
  merged?: string | null;
  branchRoot?: string | null;
  joinedFork?: number | null;
  number: number;
  sha: string | null;
  version: number | null;
  step: string | null;
  stepType?: string | null;
  labels?: Labels | null;
};
/** Older negative numbers belong to a Slack thread. */
export const subject = (number: number, source?: RunSource | null) =>
  source?.kind === "issue"
    ? "Issue #" + source.number
    : source?.kind === "jira"
      ? source.key
      : source?.kind === "branch"
        ? "New commits on " + source.branch
        : source
          ? (source.every ? scheduleText(source) + " · " : "Schedule · ") +
            (source.time ??
              new Date(source.due * 1000).toISOString().slice(11, 16) + " UTC")
          : number < 0
            ? "Slack request #" + -number
            : number
              ? "PR #" + number
              : "";
/** The issue that started the work, on GitHub or in Jira. */
export const issueOf = (source?: RunSource | null) =>
  source?.kind === "issue" || source?.kind === "jira" ? source : null;
export const live = ["Preparing", "Reviewing", "Sending"];
const held = ["Trial ready", "Awaiting approval", "Waiting", "Uncertain"];
const bad = ["Blocked", "Failed"];
export function mark(r: {
  answer: number | null;
  state: string;
}): keyof typeof shapes {
  if (bad.includes(r.state)) return "bad";
  if (r.answer === 0) return "no";
  if (held.includes(r.state)) return "held";
  if (live.includes(r.state)) return "live";
  if (r.answer === 1 || ["Passed", "Done", "Published"].includes(r.state))
    return "yes";
  return "idle";
}
const shapes = {
  yes: "m5 8.2 2 2 4-4.4",
  no: "m5.6 5.6 4.8 4.8M10.4 5.6l-4.8 4.8",
  bad: "M8 4.6v4M8 11.2v.1",
  idle: "M5 8h6",
  live: "",
  held: "",
};
/** The outcome glyph a run carries in the list, in a chain and on its page.
 *  Only work that stopped is red. The answer No is a result like Yes. */
export function Mark({ kind }: { kind: keyof typeof shapes }) {
  return (
    <span className={"runMark " + kind} aria-hidden="true">
      <svg viewBox="0 0 16 16">
        <circle cx="8" cy="8" r="6.25" />
        {kind === "held" && (
          <path className="half" d="M8 1.75a6.25 6.25 0 0 0 0 12.5Z" />
        )}
        {kind === "live" && <circle className="dot" cx="8" cy="8" r="2.5" />}
        {shapes[kind] && <path d={shapes[kind]} />}
      </svg>
    </span>
  );
}
/** A length of time in the units a reader would say. */
export function span(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return s + " s";
  const min = Math.floor(s / 60);
  return min < 60
    ? min + " min"
    : Math.floor(min / 60) + " h " + (min % 60) + " min";
}
/** How long a run or a request worked in total. Waiting is not counted.
 *  `since` is the start of work that still goes on, and the time counts on.
 *  Several runs of one piece of work can go on side by side. */
export function Worked({
  worked,
  since,
}: {
  worked?: number | null;
  since?: number | null | (number | null | undefined)[];
}) {
  const [, tick] = useState(0);
  const starts = [since].flat().filter((s) => s != null);
  const active = starts.length > 0;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const seconds = starts.reduce(
    (sum, start) => sum + Math.max(0, Date.now() / 1000 - start),
    worked ?? 0,
  );
  const text = active || seconds >= 1 ? span(seconds) : "";
  return (
    <span className="runTook" title={text ? "Worked " + text : undefined}>
      {text}
    </span>
  );
}
export type ChainRun = RunLink & {
  label: string | null;
  state: string;
  answer: number | null;
  trialAnswer?: number | null;
};

/** Same trigger: a step run of the same repository, PR and workflow version.
 *  The commit differs once a coding step has pushed. */
function linked(a: RunLink, b: RunLink) {
  return (
    !!a.step &&
    !!b.step &&
    b.version !== null &&
    a.repo === b.repo &&
    (a.merged ?? null) === (b.merged ?? null) &&
    a.number === b.number &&
    a.version === b.version
  );
}

// Branch roots and the join are siblings. Index the whole execution by each
// run ID so opening a sibling and selecting the latest run show the same tree.
export function executions<T extends RunLink>(runs: T[]) {
  const index = new Map<number, T[]>();
  for (const run of [...runs].sort((a, b) => a.id - b.id)) {
    const parent =
      run.parent !== null && run.parent < run.id ? run.parent : null;
    const prior = parent === null ? undefined : index.get(parent);
    const group = prior && linked(run, prior[0]) ? prior : [];
    group.push(run);
    index.set(run.id, group);
    // The snapshot may have dropped the fork itself. Its remaining children
    // can still be grouped by the missing parent ID.
    if (parent !== null && !prior) index.set(parent, group);
  }
  return index;
}

function chain(runs: ChainRun[], current: ChainRun) {
  const group = executions(runs).get(current.id) ?? [current];
  const children = new Map<number | null, ChainRun[]>();
  for (const run of group) {
    const siblings = children.get(run.parent) ?? [];
    siblings.push(run);
    children.set(run.parent, siblings);
  }
  const root = group[0].parent;
  const rows: { run: ChainRun; depth: number }[] = [];
  function visit(parent: number | null, depth: number) {
    for (const run of children.get(parent) ?? []) {
      const level = depth + (run.branchRoot ? 1 : 0);
      rows.push({ run, depth: level });
      if (run.id !== root) visit(run.id, level);
    }
  }
  visit(root, 0);
  return { rows, cut: root !== null && !runs.some((r) => r.id === root) };
}

type Waits = {
  state: string;
  stepType?: string | null;
  result?: string | null;
};
/** Whether a message waits for the agent that looks for the person. It can
 *  also wait for its service to be connected. */
export const finding = (r: Waits) =>
  r.state === "Waiting" &&
  r.stepType === "notify" &&
  !!r.result?.startsWith("Looking for ");

/** The state in words that say who acts next. */
export function stateText(state: string, run?: Waits) {
  if (run && finding(run)) return "Finding person";
  if (["Preparing", "Reviewing"].includes(state)) return "Working";
  // The step gave no answer, because something kept it from its work.
  if (state === "Blocked") return "Technical error";
  return state === "Trial ready" ? "Needs your review" : state;
}
/** What a run answered. The first result of a step counts once it is accepted. */
export function outcome(run: {
  answer: number | null;
  state: string;
  stepType?: string | null;
  result?: string | null;
  labels?: Labels | null;
}) {
  if (run.answer !== null) return answerOf(run, run.answer);
  return stateText(run.state, run);
}

/** What the channel's agent did for a Slack request before the first run. */
export type First = {
  request: number;
  label: string;
  state: string;
  mark: keyof typeof shapes;
  /** Without this it is the page that shows the chain. */
  open?: () => void;
};
export function RunChain({
  runs,
  current,
  select,
  first,
}: {
  runs: ChainRun[];
  /** On the page of a request, its newest run. */
  current?: ChainRun;
  select: (id: number) => void;
  first?: First;
}) {
  const known = current?.step && current.version !== null;
  if (!known && !first) return null;
  const { rows, cut } = known ? chain(runs, current) : { rows: [], cut: false };
  if (rows.length + (first ? 1 : 0) < 2 && !cut) return null;
  const total = new Map<string, number>();
  for (const { run } of rows)
    total.set(run.step!, (total.get(run.step!) ?? 0) + 1);
  const count = new Map<string, number>();
  return (
    <div className="runChain" role="group" aria-label="Workflow chain">
      <h4>Workflow chain</h4>
      {cut && <p className="rcNote">Earlier runs are no longer listed.</p>}
      <ol>
        {first && (
          <li>
            <button
              className="rcRow"
              aria-current={first.open ? undefined : "true"}
              onClick={first.open}
            >
              <Mark kind={first.mark} />
              <b title={first.label}>{first.label}</b>
              <span data-result={first.state}>{first.state}</span>
              <small className="rcMeta">{subject(-first.request)}</small>
            </button>
          </li>
        )}
        {rows.map(({ run, depth }) => {
          const attempt = (count.get(run.step!) ?? 0) + 1;
          count.set(run.step!, attempt);
          const result = outcome(run);
          return (
            <li key={run.id}>
              {depth > 0 && (
                <div
                  className="rcBranch"
                  aria-hidden="true"
                  style={{ width: Math.min(depth, 4) * 16 }}
                />
              )}
              <button
                className="rcRow"
                aria-current={
                  run.id === current?.id && (!first || first.open)
                    ? "true"
                    : undefined
                }
                onClick={() => select(run.id)}
              >
                <Mark kind={mark(run)} />
                <b title={run.label ?? undefined}>{run.label || "Step"}</b>
                <span
                  data-result={
                    run.answer === null ? result : run.answer ? "Yes" : "No"
                  }
                >
                  {result}
                </span>
                <small className="rcMeta">
                  {run.branchRoot && "Parallel branch · "}
                  {run.joinedFork != null && "Join · "}
                  {total.get(run.step!)! > 1 && "Attempt " + attempt + " · "}
                  Run #{run.id}
                </small>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
