import { useEffect, useRef, useState, type ReactNode } from "react";
import { PageLink } from "./PageLink";
import { requestHash, taskHash } from "./routes";
import {
  executions,
  Mark,
  mark,
  outcome,
  subject,
  type RunSource,
} from "./RunChain";
import { Facts, OnGitHub, RunFrame, Started } from "./RunFrame";
import { phase, phases, StepLine, type ListRun, type Phase } from "./RunList";
import {
  choice,
  keyOf,
  peopleFacts,
  type Identity,
  type Known,
  type People,
} from "./TaskPeople";
import { plain, slackNames, type Intake } from "./Requests";
import type { Labels } from "./steps";
import { Empty } from "./Shell";
import "./run-list.css";
import "./tasks.css";

/** One piece of work, however many pull requests and runs it has. */
type Task = People & {
  id: number;
  repo: string;
  /** In Slack, the first message until the request is defined. */
  title: string | null;
  created: number;
  updated: number;
  /** The numbers of its pull requests. */
  pulls: number[];
  /** Its newest request: from Slack, or from a trigger with a source. */
  request: number | null;
  origin: string | null;
  source: RunSource | null;
  requestState: string | null;
  work: string | null;
  /** The run that says how the task stands. */
  run: number | null;
  state: string | null;
  label: string | null;
  answer: number | null;
  stepType: string | null;
  labels: Labels | null;
};

/** What one service keeps about a task. */
type Section = {
  name: string;
  facts: { label: string; text: string; url?: string; request?: number }[];
};

/** Reads again after every change on the server, one request at a time. */
function useServer<T>(path: string, cursor: number, signedOut: () => void) {
  const [found, setFound] = useState<{ path: string; data: T | null }>();
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const again = useRef(false);
  const latest = useRef(path);
  latest.current = path;
  useEffect(() => {
    let closed = false;
    async function load() {
      if (busy.current) return void (again.current = true);
      busy.current = true;
      do {
        again.current = false;
        const asked = latest.current;
        try {
          const res = await fetch(asked, { cache: "no-store" });
          if (res.status === 401) return signedOut();
          if (!res.ok && res.status !== 404) throw Error();
          const data: T | null = res.ok ? await res.json() : null;
          if (asked === latest.current) setFound({ path: asked, data });
          setFailed(false);
        } catch {
          if (!closed) setFailed(true);
        }
      } while (again.current);
    }
    void load().finally(() => (busy.current = false));
    return () => void (closed = true);
  }, [path, cursor]);
  return { data: found?.path === path ? found.data : undefined, failed };
}

function phaseOf(t: Task): Phase {
  if (t.state) return phase({ state: t.state });
  if (t.work === "Pending") return "active";
  switch (t.requestState) {
    case "Awaiting approval":
    case "Waiting for reply":
    case "Changes requested":
      return "answer";
    case "Blocked":
    case "Uncertain":
    case "Missing":
      return "stopped";
    case "Received":
    case "Sending":
      return "active";
    default:
      return t.work === "Blocked" ? "stopped" : "finished";
  }
}
const tones = {
  answer: "held",
  active: "live",
  stopped: "bad",
  finished: "idle",
} as const;
const markOf = (t: Task) =>
  t.state ? mark({ answer: t.answer, state: t.state }) : tones[phaseOf(t)];
/** How the task stands, and at which step. */
const standing = (t: Task) =>
  t.state
    ? [t.label, outcome({ ...t, state: t.state })].filter(Boolean).join(": ")
    : (t.requestState ?? "Not started");
const titleOf = (t: Task, names: Intake["names"]) =>
  (t.title && plain(t.title, slackNames(names))) || "Task #" + t.id;

/** What started it, with its link, and the pull requests it has. */
function links(t: Task, openRequest: (id: number) => void): ReactNode[] {
  const { source } = t;
  const name = source && subject(-(t.request ?? 0), source);
  return [
    source && (source.kind === "issue" || source.kind === "jira") ? (
      <a key="source" href={source.url} target="_blank" rel="noreferrer">
        {name}
      </a>
    ) : source ? (
      <span key="source">{name}</span>
    ) : t.request && t.origin === "slack" ? (
      <PageLink
        key="source"
        href={requestHash(t.request)}
        open={() => openRequest(t.request!)}
      >
        Slack request
      </PageLink>
    ) : null,
    ...t.pulls.map((n) => (
      <OnGitHub key={n} repo={t.repo} to={"/pull/" + n}>
        PR #{n}
      </OnGitHub>
    )),
  ].filter(Boolean);
}

/** More than these are read only on demand. */
const FIRST = 200;
const MOST = 1000;
type Shared = {
  cursor: number;
  signedOut: () => void;
  names?: Intake["names"];
  openRequest: (id: number) => void;
};

/** All work of the project, what changed last on top. */
export function Tasks({
  repo,
  admin,
  open,
  cursor,
  signedOut,
  names,
  openRequest,
}: Shared & {
  repo: string;
  /** Only administrators get to see whose task it is. */
  admin: boolean;
  open: (id: number) => void;
}) {
  const [size, setSize] = useState(FIRST);
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState<Phase | "">("");
  const [whose, setWhose] = useState("");
  const path =
    "/api/v1/tasks?size=" +
    size +
    (repo ? "&repo=" + encodeURIComponent(repo) : "");
  const { data, failed } = useServer<{ tasks: Task[] }>(
    path,
    cursor,
    signedOut,
  );
  // The list stays while more of it is read.
  const last = useRef<{ repo: string; tasks: Task[] }>(undefined);
  if (data) last.current = { repo, tasks: data.tasks };
  const tasks =
    data?.tasks ??
    (last.current?.repo === repo ? last.current.tasks : undefined);
  if (!tasks)
    return (
      <div className="bar" role={failed ? "alert" : "status"}>
        <small>{failed ? "Could not load the tasks." : "Loading…"}</small>
      </div>
    );
  if (!tasks.length)
    return (
      <Empty title={repo ? "No tasks for " + repo : "No tasks yet"}>
        Everything that starts a workflow appears here: pull requests, issues,
        Slack requests and schedules.
      </Empty>
    );

  const people = new Map<string, Identity>();
  for (const t of tasks)
    for (const p of [t.owner, t.developer]) if (p) people.set(keyOf(p), p);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = tasks.filter(
    (t) =>
      (!only || phaseOf(t) === only) &&
      (!whose ||
        (whose === "no owner"
          ? !t.owner
          : whose === "no developer"
            ? !t.developer
            : [t.owner, t.developer].some((p) => p && keyOf(p) === whose))) &&
      words.every((word) =>
        [
          titleOf(t, names),
          t.repo,
          t.source && subject(-(t.request ?? 0), t.source),
          ...t.pulls.map((n) => "#" + n),
          t.owner?.name,
          t.developer?.name,
          standing(t),
        ]
          .join("\n")
          .toLowerCase()
          .includes(word),
      ),
  );
  const full = tasks.length >= size;
  return (
    <div className="taskList">
      <div className="bar taskFilter">
        <input
          type="search"
          aria-label="Search tasks"
          placeholder="Title, number or person"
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
        </select>
        {admin && (
          <select
            aria-label="Person"
            value={whose}
            onChange={(e) => setWhose(e.target.value)}
          >
            <option value="">Everyone</option>
            <option value="no owner">No owner</option>
            <option value="no developer">No developer</option>
            {[...people]
              .sort(([, a], [, b]) => a.name.localeCompare(b.name))
              .map(([key, p]) => (
                <option key={key} value={key}>
                  {p.name}
                </option>
              ))}
          </select>
        )}
      </div>
      <table>
        <thead>
          <tr>
            <th>Task</th>
            <th>From</th>
            {admin && <th>Owner</th>}
            {admin && <th>Developer</th>}
            <th>Status</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((t) => (
            <tr key={t.id}>
              <td className="taskTitle">
                <Mark kind={markOf(t)} />
                <PageLink href={taskHash(t.id, repo)} open={() => open(t.id)}>
                  {titleOf(t, names)}
                </PageLink>
              </td>
              <td className="taskFrom">
                {links(t, openRequest).map((link, i) => (
                  <span key={i}>{link}</span>
                ))}
                {!repo && <span>{t.repo}</span>}
              </td>
              {admin && (
                <td className="taskWho" data-label="Owner">
                  {t.owner?.name}
                </td>
              )}
              {admin && (
                <td className="taskWho" data-label="Developer">
                  {t.developer?.name}
                </td>
              )}
              <td className={"taskState " + phaseOf(t)}>{standing(t)}</td>
              <td className="taskAt">
                <Started created={t.updated} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!shown.length && (
        <div className="bar" role="status">
          <small>Nothing matches{full && " among the listed tasks"}.</small>
          <button
            onClick={() => {
              setQuery("");
              setOnly("");
              setWhose("");
            }}
          >
            Clear filter
          </button>
        </div>
      )}
      {full && (
        <div className="bar">
          <small>The {tasks.length} tasks that changed last are listed.</small>
          {size < MOST && (
            <button onClick={() => setSize(Math.min(size + FIRST, MOST))}>
              Show more tasks
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** One task on a page of its own: whose it is, where it came from and
 *  everything that ran for it. */
export function TaskPage({
  id,
  admin,
  known,
  busy,
  send,
  back,
  alerts,
  openRun,
  openRequest,
  cursor,
  signedOut,
  names,
}: Shared & {
  id: number;
  admin: boolean;
  known: Known;
  busy: boolean;
  send: (path: string, body: unknown, done: () => void) => unknown;
  back: () => void;
  alerts: ReactNode;
  openRun: (id: number) => void;
}) {
  const { data, failed } = useServer<{
    tasks: Task[];
    runs: ListRun[];
    sections: Section[];
  }>("/api/v1/tasks/" + id, cursor, signedOut);
  const t = data?.tasks[0];
  const frame = (children: ReactNode) => (
    <RunFrame
      id={id}
      title={"Task #" + id}
      from="Tasks"
      back={back}
      alerts={alerts}
    >
      {children}
    </RunFrame>
  );
  if (!t)
    return frame(
      <div className="runHero">
        <p role={failed || data === null ? "alert" : "status"}>
          {data === null
            ? "This task does not exist any more."
            : failed
              ? "Could not load the task."
              : "Loading…"}
        </p>
      </div>,
    );
  const { runs, sections } = data;
  const groups = [...new Set(executions(runs).values())].reverse();
  const facts: [string, ReactNode][] = [
    ...(admin
      ? peopleFacts(t, known, busy, async (role, person) =>
          send("tasks/" + id, choice(role, person), () => {}),
        )
      : []),
    ["Project", t.repo],
    // An issue or a request is in the section of its service.
    ...(t.source && ["schedule", "branch"].includes(t.source.kind)
      ? [["From", subject(-t.request!, t.source)] as [string, ReactNode]]
      : []),
    ["Started", <Started created={t.created} />],
  ];
  return frame(
    <>
      <div className="runHero">
        <div className="runHead">
          <p className="runState">
            <Mark kind={markOf(t)} />
            {phases[phaseOf(t)]}
          </p>
          <h1>{titleOf(t, names)}</h1>
          <p className="runSub">
            <span>{standing(t)}</span>
          </p>
        </div>
      </div>
      <div className="runMain">
        <section className="runList taskRuns" aria-label="Work">
          <h3>Work</h3>
          {!runs.length && <p className="runNote">Nothing ran yet.</p>}
          {groups.map((group) => {
            const [first] = group;
            const where = first.merged
              ? "PR #" + first.number + " merged into " + first.merged
              : subject(first.number, first.source);
            return (
              <div key={first.id}>
                <h4>
                  {where} · <Started created={first.created} />
                </h4>
                <ol className="runSteps" aria-label={where}>
                  {group.map((r) => (
                    <li key={r.id}>
                      <StepLine run={r} open={openRun} />
                    </li>
                  ))}
                </ol>
              </div>
            );
          })}
        </section>
      </div>
      <div className="runRail">
        <div className="runRailIn">
          <Facts facts={facts} />
          {sections.map(({ name, facts }) => (
            <Facts
              key={name}
              title={name}
              facts={facts.map(({ label, text, url, request }) => [
                label,
                request ? (
                  <PageLink
                    href={requestHash(request)}
                    open={() => openRequest(request)}
                  >
                    {text}
                  </PageLink>
                ) : url ? (
                  <a href={url} target="_blank" rel="noreferrer">
                    {text}
                  </a>
                ) : (
                  text
                ),
              ])}
            />
          ))}
        </div>
      </div>
    </>,
  );
}
