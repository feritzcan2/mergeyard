import { scheduleText } from "./schedules";
import { useMemo, useState, type ReactNode } from "react";
import { needsAnswer } from "./attention";
import { marks, requestText, stage, type Request } from "./RequestLane";
import { plain, slackNames, type Intake } from "./Requests";
import {
  live,
  Mark,
  Worked,
  executions,
  mark,
  outcome,
  subject,
  type ChainRun,
  issueOf,
} from "./RunChain";
import { requestEntry } from "./RequestLane";
import { PageLink } from "./PageLink";
import { requestHash, runHash } from "./routes";
import "./run-list.css";

export type ListRun = ChainRun & {
  task?: number | null;
  /** The name of the work, however its pull requests are called. */
  taskTitle?: string | null;
  repo: string;
  title: string | null;
  created: number;
  updated?: number;
  assignment: string | null;
  automatic: number;
  worked?: number | null;
  workingSince?: number | null;
};
/** An open pull request on which automation did not start. */
export type Skipped = {
  repo: string;
  number: number;
  title: string | null;
  author: string | null;
  reason: "earlier" | "developer" | "author";
};
const reasons = {
  earlier: "Open before automation started",
  developer: "Developer was off",
  author: "Author is skipped in this project",
};
/** More than these are listed only on demand. */
const FEW = 5;
type Project = {
  repo: string;
  workflow: number;
  graph: string | null;
  enabled?: number | null;
};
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
  /** Whether this person can answer what waits. */
  admin: boolean;
  /** How many runs the list can hold, over all projects. */
  listed: number;
  /** Whether the server may have older ones, and how to get them. */
  full: boolean;
  older?: () => void;
  tools?: ReactNode;
  /** Leaves out what did not start in Slack. */
  slackOnly?: boolean;
  narrow?: (slack: boolean) => void;
  /** Shows only what waits for this person's answer. */
  answersOnly?: boolean;
  skipped?: Skipped[];
  /** Runs the real workflow on one of them. */
  startSkipped?: (pull: Skipped, version: number) => void;
  busy?: boolean;
};
/** What people follow as one piece of work: the workflow on a pull request, a
 *  Slack request with the steps after it, or something started by hand. */
type Work = {
  key: string;
  request?: Request;
  /** Newest first. */
  runs: ListRun[];
  created: number;
};

const two = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) =>
  d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());
const stopped = ["Blocked", "Failed", "Uncertain", "Interrupted"];

function gather(runs: ListRun[], requests: Request[]) {
  const found = new Map<string, Work>();
  for (const run of runs) {
    const key =
      run.source?.kind === "schedule"
        ? ["schedule", run.repo, run.source.triggerId].join(" ")
        : run.number < 0
          ? "request " + -run.number
          : run.number && run.step && run.automatic
            ? [run.repo, run.number, run.merged].join(" ")
            : "run " + run.id;
    const work = found.get(key);
    if (work) work.runs.push(run);
    else found.set(key, { key, runs: [run], created: run.created });
  }
  // Without a run, a request stands where its thread began.
  for (const request of requests) {
    const key = "request " + request.id;
    const work = found.get(key);
    if (work) work.request = request;
    else
      found.set(key, {
        key,
        request,
        runs: [],
        created: Number(request.thread),
      });
  }
  return [...found.values()].sort((a, b) => b.created - a.created);
}

/** The run that says how the work stands: one that waits for an answer, then
 *  one of the newest workflow that stopped, works or came last. */
function lead({ runs }: Work): ListRun | undefined {
  if (runs.length < 2) return runs[0];
  const newest = [...(executions(runs).get(runs[0].id) ?? runs)].reverse();
  return (
    runs.find(needsAnswer) ??
    newest.find((r) => stopped.includes(r.state)) ??
    newest.find((r) => live.includes(r.state)) ??
    runs[0]
  );
}

export const phases = {
  answer: "Waiting for an answer",
  active: "In progress",
  stopped: "Stopped",
  finished: "Finished",
};
export type Phase = keyof typeof phases;
export function phase(
  run?: { state: string },
  tone?: ReturnType<typeof stage>[2],
): Phase {
  if (!run)
    return tone === "live"
      ? "active"
      : tone === "waiting"
        ? "answer"
        : tone === "bad"
          ? "stopped"
          : "finished";
  if (["Trial ready", "Awaiting approval"].includes(run.state)) return "answer";
  if (stopped.includes(run.state)) return "stopped";
  return ["Queued", "Waiting", ...live].includes(run.state)
    ? "active"
    : "finished";
}

/** What kind of step this was, for the names of runs without a label. */
const stepName = (r: ListRun) =>
  r.assignment ||
  r.label ||
  (r.source?.kind === "schedule" && "Schedule") ||
  "PR review";
const kindOf = (r: ListRun) =>
  r.assignment ? "Question" : r.automatic || r.source ? "Auto" : "Test";

function Time({ seconds }: { seconds: number }) {
  const at = new Date(seconds * 1000);
  return (
    <time dateTime={at.toISOString()} title={at.toLocaleString()}>
      {two(at.getHours())}:{two(at.getMinutes())}
    </time>
  );
}
/** One run as a line: the step, where it worked and what came of it. */
export function StepLine({
  run: r,
  active,
  place,
  open,
}: {
  run: ListRun;
  active?: boolean;
  /** What tells it from other runs of the same work. */
  place?: ReactNode;
  open: (id: number) => void;
}) {
  return (
    <PageLink
      className={"row runStep" + (active ? " active" : "")}
      href={runHash(r.id)}
      open={() => open(r.id)}
    >
      <Mark kind={mark(r)} />
      <Time seconds={r.created} />
      <span className="runTitle">{stepName(r)}</span>
      <span className="runWhere">
        {place}
        Run #{r.id}
        {r.sha && " · " + r.sha.slice(0, 8)}
      </span>
      <span className={"runResult " + r.state}>{outcome(r)}</span>
      <Worked worked={r.worked} since={r.workingSince} />
      <span className="runKind">{kindOf(r)}</span>
    </PageLink>
  );
}

/** How long something waits. The day it began on is not on the line. */
function Age({ seconds }: { seconds: number }) {
  const at = new Date(seconds * 1000);
  const min = Math.max(0, Math.floor(Date.now() / 60000 - seconds / 60));
  return (
    <time
      dateTime={at.toISOString()}
      title={"Waiting since " + at.toLocaleString()}
    >
      {min < 60
        ? min + " min"
        : min < 1440
          ? Math.floor(min / 60) + " h"
          : Math.floor(min / 1440) + " d"}
    </time>
  );
}

// Work grouped by local day, newest first, one thin line each. What waits for
// an answer stands above the days.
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
  admin,
  listed,
  full,
  older,
  tools,
  slackOnly = false,
  narrow,
  answersOnly,
  skipped = [],
  startSkipped,
  busy,
}: Props) {
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState<Phase | "skipped" | "">("");
  const [unfolded, unfold] = useState<boolean>();
  const [shown, show] = useState<ReadonlySet<string>>(new Set());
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
          if (s?.id === requestEntry(graph)) names.set(p.repo, s.name);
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
  // Only the search uses it. A line that showed it would change its text when
  // the workflow is saved again.
  const agentOf = (r: ListRun) =>
    r.step && agents.get(r.repo + "\n" + r.version + "\n" + r.step);

  const rows = gather(runs, requests).map((work) => {
    const run = lead(work);
    const { request } = work;
    const at =
      request &&
      stage(
        request,
        links.find(
          (l) => l.team === request.team && l.channel === request.channel,
        ),
      );
    const repo = (run ?? request)!.repo;
    const number = run ? run.number : -request!.id;
    const latestSource = work.runs[0]?.source;
    // Schedules keep the newest date and cadence even when an older start waits.
    const title =
      (latestSource?.kind === "schedule" &&
        (latestSource.every
          ? scheduleText(latestSource)
          : work.runs[0].title)) ||
      (issueOf(run?.source) && run!.title) ||
      (request && plain(request.title, known)) ||
      [...work.runs].reverse().find((r) => r.title)?.title;
    const place = (
      run?.source?.kind === "schedule"
        ? [repo]
        : run?.source
          ? [subject(number, run.source), repo]
          : [repo, number > 0 ? "#" + number : subject(number)]
    )
      .join(" ")
      .trim();
    const steps = work.runs.length + (request ? 1 : 0);
    const text = request ? requestText(request, links, problems) : "";
    const step = run ? stepName(run) : (agents.get(repo) ?? "Define");
    return {
      ...work,
      run,
      steps,
      phase: phase(run, at?.[2]),
      waits: admin && !!run && needsAnswer(run),
      request: request && { ...request, text, mark: marks[at![2]] },
      line: {
        who: run ? step : "Channel agent",
        title: title || place,
        place,
        step,
        mark: run ? mark(run) : marks[at![2]],
        state: run ? run.state : request!.state,
        result: run ? outcome(run) : text,
        latest:
          run?.source?.kind === "schedule" && run.number !== work.runs[0].number
            ? work.runs[0].state
            : null,
        kind:
          run?.source?.kind === "schedule"
            ? new Set(work.runs.map((r) => r.number)).size + " starts"
            : steps > 1
              ? steps + " steps"
              : run
                ? kindOf(run)
                : "Slack",
        worked:
          work.runs.reduce((sum, r) => sum + (r.worked ?? 0), 0) +
          (request?.worked ?? 0),
        since: [
          ...work.runs.map((r) => r.workingSince),
          text === "Working" ? request?.workingSince : null,
        ],
      },
      find: [
        place,
        title,
        run ? "" : "Channel agent " + step,
        ...work.runs.flatMap((r) => [
          "run #" + r.id,
          stepName(r),
          agentOf(r),
          outcome(r),
          r.sha,
        ]),
        text,
      ]
        .join("\n")
        .toLowerCase(),
    };
  });
  type Row = (typeof rows)[number];

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const fromSlack = (row: Row) =>
    !row.run?.source && row.key.startsWith("request ");
  const matching = rows.filter(
    (row) =>
      (!only || row.phase === only) &&
      (!slackOnly || fromSlack(row)) &&
      words.every((word) => row.find.includes(word)),
  );
  const left = skipped.filter(
    (p) =>
      (!only || only === "skipped") &&
      !slackOnly &&
      words.every((word) =>
        [p.repo + " #" + p.number, p.title, p.author, reasons[p.reason]]
          .join("\n")
          .toLowerCase()
          .includes(word),
      ),
  );
  // Who looks for one of them does not have to open the group as well.
  const listing =
    unfolded ?? (left.length <= FEW || only === "skipped" || words.length > 0);
  // The one that waits longest comes first.
  const waiting = matching.filter((row) => row.waits).reverse();
  const answers = waiting.reduce(
    (sum, row) => sum + row.runs.filter(needsAnswer).length,
    0,
  );
  const days: { key: string; rows: Row[] }[] = [];
  for (const row of matching) {
    if (row.waits) continue;
    const key = dayKey(new Date(row.created * 1000));
    const last = days[days.length - 1];
    if (last?.key === key) last.rows.push(row);
    else days.push({ key, rows: [row] });
  }

  function toggle(key: string) {
    const next = new Set(shown);
    if (!next.delete(key)) next.add(key);
    show(next);
  }
  /** The steps of one piece of work, the newest workflow run first. */
  function steps(row: Row) {
    const groups = [...new Set(executions(row.runs).values())];
    return (
      <ol className="runSteps" aria-label={"Steps of " + row.line.title}>
        {row.request && (
          <li>
            <PageLink
              className="row runStep"
              href={requestHash(row.request.id)}
              open={() => openRequest(row.request!.id)}
            >
              <Mark kind={row.request.mark} />
              <Time seconds={Number(row.request.thread)} />
              <span className="runTitle">
                {agents.get(row.request.repo) ?? "Define"}
              </span>
              <span className="runWhere">{subject(-row.request.id)}</span>
              <span className={"runResult " + row.request.state}>
                {row.request.text}
              </span>
              <Worked
                worked={row.request.worked}
                since={
                  row.request.text === "Working"
                    ? row.request.workingSince
                    : null
                }
              />
              <span className="runKind">Slack</span>
            </PageLink>
          </li>
        )}
        {groups.reverse().map((group) =>
          group.map((r, i) => (
            <li key={r.id} className={i ? undefined : "first"}>
              <StepLine
                run={r}
                active={current === r.id}
                open={open}
                place={
                  r.source?.kind === "schedule" && (
                    <>{new Date(r.created * 1000).toLocaleDateString()} · </>
                  )
                }
              />
            </li>
          )),
        )}
      </ol>
    );
  }
  function line(row: Row) {
    const { run, request, line } = row;
    const several = row.steps > 1;
    // Two answers can wait in parallel branches. One line cannot show both.
    const both = row.waits && row.runs.filter(needsAnswer).length > 1;
    const expanded = several && shown.has(row.key) !== both;
    const issue = issueOf(run?.source);
    const style = "row runRow" + (run && current === run.id ? " active" : "");
    const link = {
      href: run ? runHash(run.id) : requestHash(request!.id),
      open: () => (run ? open(run.id) : openRequest(request!.id)),
    };
    const content = (
      <>
        <Mark kind={line.mark} />
        {row.waits ? (
          <Age seconds={run!.updated ?? run!.created} />
        ) : (
          <Time seconds={row.created} />
        )}
        <span className="runWho">{line.who}</span>
        <span className="runTitle">
          {issue ? <PageLink {...link}>{line.title}</PageLink> : line.title}
          {line.latest && (
            <small className="runLatest">Latest start: {line.latest}</small>
          )}
        </span>
        <span className="runWhere">
          {issue ? (
            <>
              <a target="_blank" rel="noreferrer" href={issue.url}>
                {subject(run!.number, issue)}
              </a>{" "}
              · {run?.repo}
            </>
          ) : (
            line.place
          )}
          {!issue && (
            <span className={run ? "runWhereStep" : undefined}>
              {" · " + line.step}
            </span>
          )}
        </span>
        <span className={"runResult " + line.state}>{line.result}</span>
        <Worked worked={line.worked} since={line.since} />
        <span className="runKind">{line.kind}</span>
      </>
    );
    return (
      <div className="runWork" key={row.key}>
        {several && (
          <button
            className="runMore"
            aria-expanded={expanded}
            aria-label={(expanded ? "Hide" : "Show") + " steps: " + line.title}
            onClick={() => toggle(row.key)}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="m6 4 4 4-4 4" />
            </svg>
          </button>
        )}
        {issue ? (
          <div className={style + " issueRow"}>{content}</div>
        ) : (
          <PageLink className={style} {...link}>
            {content}
          </PageLink>
        )}
        {expanded && steps(row)}
      </div>
    );
  }

  const answersNeeded = waiting.length > 0 && (
    <section className="runWaiting" aria-label="Waiting for your answer">
      <h4>
        Waiting for your answer <b>{answers}</b>
      </h4>
      {waiting.map(line)}
    </section>
  );
  if (answersOnly) return <div className="runList">{answersNeeded}</div>;
  return (
    <div className="runList">
      <div className="bar runFilter">
        <input
          type="search"
          aria-label="Search runs"
          placeholder="Title, number, step or agent"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="Status"
          value={only}
          onChange={(e) => setOnly(e.target.value as typeof only)}
        >
          <option value="">All</option>
          {Object.entries(phases).map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
          {skipped.length > 0 && <option value="skipped">Skipped</option>}
        </select>
        {narrow && (slackOnly || rows.some(fromSlack)) && (
          <button
            className="runSlack"
            aria-pressed={slackOnly}
            title="Show only what started in Slack"
            onClick={() => narrow(!slackOnly)}
          >
            From Slack
          </button>
        )}
        {tools}
      </div>
      {answersNeeded}
      {left.length > 0 && (
        <section className="runSkipped" aria-label="Skipped pull requests">
          <h4>
            <button aria-expanded={listing} onClick={() => unfold(!listing)}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="m6 4 4 4-4 4" />
              </svg>
              Skipped <b>{left.length}</b>
            </button>
          </h4>
          {listing &&
            left.map((p) => {
              const project = projects.find((x) => x.repo === p.repo);
              return (
                <div className="runSkip" key={p.repo + " " + p.number}>
                  <Mark kind="idle" />
                  <span className="runWho">{p.author}</span>
                  <a
                    className="runTitle"
                    href={"https://github.com/" + p.repo + "/pull/" + p.number}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {p.title || p.repo + " #" + p.number}
                  </a>
                  <span className="runWhere">
                    {p.repo} #{p.number}
                  </span>
                  <span className="runWhy">{reasons[p.reason]}</span>
                  {startSkipped && project && (
                    <button
                      aria-label={
                        "Start workflow · " + p.repo + " #" + p.number
                      }
                      title={
                        project.enabled
                          ? "Runs the real workflow on the current commit. Agents can push, post reviews and send messages."
                          : "Automation is off. Start it in the project settings first."
                      }
                      disabled={busy || !project.enabled}
                      onClick={() => startSkipped(p, project.workflow)}
                    >
                      Start workflow
                    </button>
                  )}
                </div>
              );
            })}
        </section>
      )}
      {days.map((day) => (
        <section key={day.key} aria-label={"Runs on " + day.key}>
          <h4>
            {day.key === today
              ? "Today"
              : day.key === yesterday
                ? "Yesterday"
                : day.key}
          </h4>
          {day.rows.map(line)}
        </section>
      ))}
      {!matching.length && !left.length && (
        <div className="bar" role="status">
          <small>
            {slackOnly && !rows.some(fromSlack)
              ? "No Slack requests. Mention the app in a linked channel to start one"
              : rows.length
                ? "Nothing matches"
                : "Nothing here"}
            {full && " among the newest " + listed + " runs"}.
          </small>
          {rows.length > 0 && (
            <button
              onClick={() => {
                setQuery("");
                setOnly("");
                narrow?.(false);
              }}
            >
              Clear filter
            </button>
          )}
        </div>
      )}
      {full && (
        <div className="bar runOlder">
          <small>
            {runs.some((r) => r.source?.kind === "schedule")
              ? "Recent work and up to " +
                listed / 10 +
                " starts per schedule are listed. Active work and work needing attention stay visible."
              : older
                ? "The newest " + listed + " runs are listed."
                : "The newest " +
                  listed +
                  " runs are listed. Older ones are not."}
          </small>
          {older && <button onClick={older}>Show older runs</button>}
        </div>
      )}
    </div>
  );
}
