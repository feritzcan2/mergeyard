import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from "react";
import type { Graph, Step } from "./Workflow";
import { settledAt, type Lane } from "./RequestLane";
import { executions, stateText, subject, type RunLink } from "./RunChain";
import { answers, groups, kinds, type Labels } from "./steps";
import { describeAgentModel } from "./model";
import "./workflow-map.css";

export function mergeTriggers(graph: Graph) {
  const merged = graph.merged;
  return Array.isArray(merged) ? merged : merged ? [merged] : [];
}

export type MapRun = RunLink & {
  answer: number | null;
  automatic: number;
  label?: string | null;
  state: string;
};
type Props = {
  graph: Graph;
  subflow?: string;
  version: number;
  runs: MapRun[];
  denied: (step: Step) => string;
  detail: (
    step: Step,
    latest: MapRun | undefined,
    trigger: string,
    join?: string,
  ) => ReactNode;
  selectRun: (id: number) => void;
  /** The linked Slack channels. A draft shows the path without them. */
  lane?: Lane;
  /** Why approved requests cannot continue to the next steps now. */
  held?: string;
};
const paths = {
  slack: "M10 3 8 21M16 3l-2 18M4 8.5h17M3 15.5h17",
  open: "M6 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM6 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm14 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM4 6v10M18 16V9a5 5 0 0 0-5-5h-2m3-3-3 3 3 3",
  merge:
    "M7 6a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5Zm0 16a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5ZM7 6v11m10-7a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5ZM17 10c0 5-10 3-10 7",
  bot: "M12 3v4m-1-4h2M4 10a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM2 12v3m20-3v3M9 12v2m6-2v2",
  box: "m12 2 9 5v10l-9 5-9-5V7Zm-9 5 9 5 9-5m-9 5v10",
  command: "m5 7 5 5-5 5m8-1h6",
  wait: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6v6l4 2",
  approval: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21c0-8 16-8 16 0",
  notify: "M3 4h18v13H9l-6 4Zm5 5h8m-8 4h5",
  condition: "M12 2 22 12 12 22 2 12ZM9 12l2 2 4-4",
  parallel:
    "M3 12h18M8 12V6q0-2 2-2h11M8 12v6q0 2 2 2h11m-3-3 3 3-3 3m0-14 3 3-3 3m0-14 3 3-3 3",
  check: "M2 12h5l4-8 4 16 3-8h4",
  retry: "M20 5v5h-5m5 0a8 8 0 1 0-1 7",
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

/** What this step will do, in the author's own words. */
function subjectOf(s: Step) {
  if (s.condition) {
    const { mode, rules } = s.condition;
    return rules.length === 1
      ? "1 rule"
      : (mode === "all" ? "All of " : "Any of ") + rules.length + " rules";
  }
  return ["command", "approval", "deployment", "notify"].includes(s.type)
    ? s.instructions?.trim()
    : "";
}

function Owner({ step: s, who }: { step: Step; who?: string }) {
  const kind = s.type;
  const ai = kind === "read" || kind === "write";
  const icon =
    groups[kind] === "agent"
      ? "bot"
      : kind === "proposal"
        ? "open"
        : kind === "deployment"
          ? "check"
          : (kind as "command");
  const name = s.pushToBranch
    ? "Push to PR branch"
    : kind === "wait"
      ? kinds.wait + " " + s.delayMinutes + " min"
      : kinds[kind];
  const by = who || (ai ? s.identity?.name || "No agent" : "");
  const does = subjectOf(s);
  return (
    <>
      <span className="line-who">
        <i className={"face face-" + groups[kind]}>
          <Icon name={icon} />
        </i>
        <span>
          {name}
          {by && (
            <>
              {" · "}
              <span>{by}</span>
            </>
          )}
        </span>
        {ai && s.identity && (
          <i
            className="program-mark"
            title={describeAgentModel(s.identity.config)}
            role="img"
            aria-label={describeAgentModel(s.identity.config)}
          >
            {s.identity.config.provider === "codex" ? (
              <Icon name="command" />
            ) : s.identity.config.provider === "claude" ? (
              <svg
                viewBox="0 0 24 24"
                aria-hidden="true"
                stroke="#d87e58"
                strokeWidth="2.45"
                strokeLinecap="round"
              >
                <path d="M2.5 10 21 15M4 6l15 12M9 3l6 18m0-18L9 21M20 6 3.5 17M21 10 3 14" />
              </svg>
            ) : (
              <Icon name="box" />
            )}
          </i>
        )}
      </span>
      {does && (
        <span
          className={"line-does" + (kind === "command" ? " code" : "")}
          title={does}
        >
          {does}
        </span>
      )}
      {ai && (
        <span className="line-tools">
          {kind === "write" ? (
            <i
              className="write"
              title="Runs on the project’s computer. Pushes nothing."
            >
              Can change code
            </i>
          ) : (
            <i
              className="read"
              title="It can run and test the code. Its changes are thrown away."
            >
              Can’t change code
            </i>
          )}
        </span>
      )}
    </>
  );
}

const running = (r: MapRun) =>
  ["Preparing", "Reviewing", "Sending"].includes(r.state);
const asks = (r: MapRun) =>
  r.state === "Trial ready" || r.state === "Awaiting approval";
const blocked = (r: MapRun) =>
  ["Blocked", "Interrupted", "Uncertain", "Failed"].includes(r.state);
type Attempt = MapRun & { attempt: number };
function Activity({
  runs,
  problem,
  step,
  retries,
}: {
  runs: Attempt[];
  problem: string;
  step: Step;
  retries: Attempt[];
}) {
  const active = runs.filter(running);
  const retrying = retries.filter(
    (r) =>
      (running(r) || r.state === "Queued") &&
      runs.some((pr) => pr.id === r.parent && pr.answer === 0),
  );
  const words = answers(step);
  const no = runs.filter((r) => r.answer === 0).length - retrying.length;
  const counts = [
    [
      runs.filter((r) => r.answer === 1).length,
      words.yes === "Yes" ? "passed" : words.yes,
      "ok",
    ],
    [
      step.type === "parallel"
        ? runs.filter((r) => r.state === "Done").length
        : 0,
      "joined",
      "ok",
    ],
    [retrying.length, "retrying", "live"],
    [active.length, step.type === "read" ? "checking" : "running", "live"],
    [runs.filter((r) => r.state === "Queued").length, "queued", ""],
    [runs.filter((r) => r.state === "Waiting").length, "waiting", ""],
    [runs.filter(asks).length, "need review", "waiting"],
    [runs.filter(blocked).length, "blocked", "bad"],
  ] as const;
  return (
    <>
      {problem && <span className="line-issue">Needs attention</span>}
      {counts.some(([n]) => n > 0) && (
        <span className="line-counts">
          {counts.map(
            ([n, word, style]) =>
              n > 0 && (
                <span key={word} className={style}>
                  {n}{" "}
                  {n === 1 && word === "need review" ? "needs review" : word}
                </span>
              ),
          )}
        </span>
      )}
      {no > 0 && (
        <span className="line-later">
          {step.retry && <Icon name="retry" />}
          {no} {words.no === "No" ? "answered No" : words.no}
        </span>
      )}
      {active.length > 0 && (
        <span className="line-live">
          <i className="live-dot" />
          {active
            .slice(0, 3)
            .map(
              (r) =>
                (step.type === "read" ? "Reviewing " : "") +
                subject(r.number) +
                (r.attempt > 1 ? " · Attempt " + r.attempt : ""),
            )
            .join(", ")}
          {active.length > 3 ? " +" + (active.length - 3) : ""}
        </span>
      )}
    </>
  );
}

// Runs arrive newest first. Follow the most recent execution for each PR.
// A repeated step updates its attempt count, not the number of changes.
function recent(
  runs: MapRun[],
  version: number,
  { branch, slack = false }: Trigger,
) {
  const included = runs.filter(
    (r) =>
      r.automatic &&
      r.version === version &&
      r.step &&
      r.number < 0 === slack &&
      (r.merged ?? undefined) === branch,
  );
  const groups = executions(included);
  const seen = new Set<number>();
  const byStep = new Map<string, Attempt[]>();
  for (const latest of included) {
    if (seen.has(latest.number)) continue;
    seen.add(latest.number);
    if (latest.state === "Superseded") continue;
    const attempts = new Map<string, Attempt>();
    for (const run of groups.get(latest.id) ?? []) {
      if (!run.step) continue;
      const attempt = (attempts.get(run.step)?.attempt ?? 0) + 1;
      attempts.set(run.step, { ...run, attempt });
    }
    for (const [id, run] of attempts) {
      const group = byStep.get(id) ?? [];
      group.push(run);
      byStep.set(id, group);
    }
  }
  return byStep;
}
type Trigger = { branch?: string; slack?: boolean };
type Path = "yes" | "no" | "next" | "start" | "join" | "push";
/** Both ways of a step leave the same room, enough for the longer word. */
function room({ yes, no }: Labels) {
  const letters = Math.max(yes.length, no.length);
  return letters > 3
    ? ({ "--word": `calc(37px + ${letters}ch)` } as CSSProperties)
    : undefined;
}
function way(route: Path, word: string, ...leads: ReactNode[]) {
  return (
    <li className="line-way" data-route={route}>
      {word && <span className="line-word">{word}</span>}
      <ul className="line-leads" role="list">
        {leads}
      </ul>
    </li>
  );
}

// Drag the map from anywhere, cards included, to move the whole board: sideways
// in the map, up and down in whatever scrolls the page. A press that stays put
// is still a click. Touch already pans natively.
function pan(e: PointerEvent<HTMLElement>) {
  if (e.button !== 0 || e.pointerType === "touch") return;
  // The details below a line are text to read, select and edit.
  if ((e.target as Element).closest("[data-map-detail]")) return;
  const board = e.currentTarget;
  let page = board.parentElement;
  while (
    page &&
    !(
      page.scrollHeight > page.clientHeight &&
      /auto|scroll/.test(getComputedStyle(page).overflowY)
    )
  )
    page = page.parentElement;
  const down = page ?? document.scrollingElement;
  const { clientX: x, clientY: y, pointerId } = e;
  const left = board.scrollLeft;
  const top = down?.scrollTop ?? 0;
  const done = new AbortController();
  const { signal } = done;
  let moved = false;
  window.addEventListener(
    "pointermove",
    (to) => {
      if (to.pointerId !== pointerId) return;
      if (!moved) {
        if (Math.hypot(to.clientX - x, to.clientY - y) < 4) return;
        moved = true;
        board.setPointerCapture(pointerId);
        board.dataset.panning = "";
      }
      board.scrollLeft = left - (to.clientX - x);
      if (down) down.scrollTop = top - (to.clientY - y);
    },
    { signal },
  );
  const end = (up: globalThis.PointerEvent) => {
    if (up.pointerId !== pointerId) return;
    done.abort();
    delete board.dataset.panning;
    if (!moved) return;
    // The click that ends a drag must not open the card under it.
    const swallow = (click: Event) => {
      click.preventDefault();
      click.stopPropagation();
    };
    window.addEventListener("click", swallow, true);
    setTimeout(() => window.removeEventListener("click", swallow, true));
  };
  window.addEventListener("pointerup", end, { signal });
  window.addEventListener("pointercancel", end, { signal });
}

/**
 * The way back from a push, below the whole line and up into its first card.
 * The push is often far to the right, so its label stands at the first card.
 */
function Return({ card, name }: { card: string; name: string }) {
  const rail = useRef<HTMLDivElement>(null);
  const [drawn, draw] = useState({ x: 0, low: 0, line: "", tip: "" });
  useLayoutEffect(() => {
    const line = rail.current?.parentElement;
    const first = document.getElementById(card);
    if (!line || !first) return;
    const measure = () => {
      const box = line.getBoundingClientRect();
      const to = first.getBoundingClientRect();
      const x = Math.round(to.left - box.left) + 24.5;
      const top = Math.round(to.bottom - box.top) + 3;
      const low = Math.round(box.height) - 24.5;
      const words = line.querySelectorAll('[data-route="push"] > .line-word');
      const next = {
        x,
        low,
        line: Array.from(words, (word) => {
          const from = word.getBoundingClientRect();
          const start = Math.round(from.left - box.left + from.width / 2) + 0.5;
          return `M${start} ${Math.round(from.bottom - box.top)}V${low - 8}q0 8-8 8H${x + 8}q-8 0-8-8V${top}`;
        }).join(""),
        tip: `M${x - 4} ${top + 5}l4-5 4 5`,
      };
      draw((old) =>
        old.line === next.line && old.tip === next.tip ? old : next,
      );
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(line);
    return () => watch.disconnect();
  });
  // The link at the push says the same to a screen reader.
  return (
    <div className="line-back" ref={rail} aria-hidden="true">
      <svg>
        <path d={drawn.line} strokeDasharray="4 3" />
        <path d={drawn.tip} />
      </svg>
      <span style={{ left: drawn.x + 14, top: drawn.low - 10 }}>
        New commit · back to {name}
      </span>
    </div>
  );
}

export function WorkflowMap({
  graph,
  subflow,
  version,
  runs,
  denied,
  detail,
  selectRun,
  lane: channels,
  held,
}: Props) {
  const mapId = useId();
  const earlier = runs.filter(
    (r) =>
      r.automatic &&
      r.version !== null &&
      r.version < version &&
      (running(r) ||
        asks(r) ||
        blocked(r) ||
        r.state === "Queued" ||
        r.state === "Waiting"),
  );
  const [selection, select] = useState<{ entry: string; id: string }>();
  const byId = new Map(graph.steps.map((step) => [step.id, step]));

  function group(entry: string, trigger: Trigger = {}) {
    const { branch, slack } = trigger;
    const lane = slack
      ? "slack"
      : branch
        ? "merge-" + encodeURIComponent(branch)
        : "pr";
    const picked =
      selection?.entry === lane ? byId.get(selection.id) : undefined;
    const activity = recent(runs, version, trigger);
    const seen = new Set<string>();
    let pushes = false;
    let selectedJoin: string | undefined;
    const choose = (id: string) => select({ entry: lane, id });
    const cardId = (id: string) => mapId + "-card-" + lane + "-" + id;
    function follow(id: string) {
      choose(id);
      const ref = document.getElementById(cardId(id));
      ref?.focus({ preventScroll: true });
      ref?.scrollIntoView({ block: "nearest", inline: "center" });
    }
    const label = subflow
      ? "Subflow map · " + subflow
      : slack
        ? "Slack requests"
        : branch
          ? "Merged to " + branch
          : "Pull request opened";
    const end = subflow ? "Exit" : "End";
    // Expand a shared destination once per trigger. Further edges are links,
    // including the return from a retry, so the graph stays bounded.
    function lead(
      id: string | null,
      {
        join,
        source,
        after,
        fork,
      }: { join?: string; source?: Step; after?: number; fork?: Step } = {},
    ): ReactNode {
      const s = id ? byId.get(id) : undefined;
      const key = (after ? "after:" : "to:") + id;
      const retry = source?.retry;
      // Both an explicit edge to the join and an implicit end contribute to
      // the same connector. Only the fork draws the destination card.
      if (join && (!id || id === join)) {
        return (
          <li
            key={key}
            className="line-lead line-return"
            aria-label={"Join " + (byId.get(join)?.name ?? join)}
          />
        );
      }
      const recap = after && (
        <span className="line-after">
          After {after} {after === 1 ? "retry" : "retries"}
        </span>
      );
      if (!s || seen.has(s.id)) {
        return (
          <li key={key} className="line-lead">
            <span className="line-tip" />
            <div className="line-main">
              {recap}
              {s ? (
                <button
                  type="button"
                  className="line-exit retry"
                  onClick={() => follow(s.id)}
                >
                  Go to {s.name}
                </button>
              ) : (
                <span className="line-exit">
                  {id ? "Step unavailable · " + id : end}
                </span>
              )}
            </div>
          </li>
        );
      }
      seen.add(s.id);
      const index = graph.steps.indexOf(s);
      const runs = activity.get(s.id) ?? [];
      const at = slack ? settledAt(graph, s.id) : undefined;
      const settled = at && channels?.step(at);
      const has = (tone: string) =>
        !!settled?.counts.some(([, , t]) => t === tone);
      const problem = settled?.problem || denied(s);
      const active = runs.some(running) || has("live");
      const state =
        problem || runs.some(blocked) || has("bad")
          ? "error"
          : runs.some(asks) || has("waiting")
            ? "asks"
            : active
              ? "live"
              : "";
      const selected = picked === s;
      if (selected) selectedJoin = join;
      const localEntry = subflow && s.id === entry;
      const parallel = s.type === "parallel";
      const words = answers(s);
      const outputs = Object.keys(s.outputs ?? {}).join(", ");
      // These steps have one way on and no answer.
      const single = s.type === "wait" || s.type === "define";
      const terminal = single || s.type === "notify" || s.type === "proposal";
      const loops = source && retry && s.yes === source.id && !s.no && !s.retry;
      const returns =
        join &&
        (!s.yes || s.yes === join) &&
        !s.retry &&
        (terminal || !s.no || s.no === join);
      const yes =
        !parallel &&
        !loops &&
        (s.yes || join) &&
        (returns || single
          ? way("next", "", lead(s.yes, { join }))
          : way("yes", words.yes, lead(s.yes, { join })));
      const no =
        !parallel &&
        !returns &&
        !terminal &&
        (!loops || join) &&
        (s.retry
          ? way(
              "no",
              words.no,
              lead(s.retry.target, { join, source: s }),
              (s.no || join) && lead(s.no, { join, after: s.retry.limit }),
            )
          : way("no", words.no, lead(s.no, { join })));
      // The pushed commit updates the pull request, which starts this line
      // again. The entry is already drawn, so this is always a link to it.
      const again =
        s.pushToBranch &&
        !branch &&
        !subflow &&
        way("push", "New commit", lead(entry));
      pushes ||= !!again;
      return (
        <li
          key={key}
          style={localEntry ? { paddingLeft: 0 } : undefined}
          className={
            "line-lead" + (active ? " is-live" : "") + (retry ? " detour" : "")
          }
        >
          {!localEntry && <span className="line-tip" aria-hidden="true" />}
          <div className="line-main">
            <button
              type="button"
              className={"line-card " + state + (selected ? " selected" : "")}
              aria-label={"Step " + (index + 1) + ": " + s.name}
              id={cardId(s.id)}
              aria-expanded={selected}
              aria-describedby={mapId + "-info-" + lane + "-" + s.id}
              onClick={() => (selected ? select(undefined) : choose(s.id))}
            >
              <span className="line-title">{s.name}</span>
              <span
                className="line-content"
                id={mapId + "-info-" + lane + "-" + s.id}
              >
                {recap}
                {s.subflow && (
                  <span className="line-subflow">
                    {s.id === s.subflow.instance
                      ? "↳ " + s.subflow.name + " · v" + s.subflow.version
                      : s.subflow.name}
                  </span>
                )}
                {fork && (
                  <span className="line-join">
                    Join · All {fork.branches?.length} branches
                  </span>
                )}
                <Owner step={s} who={settled?.who} />
                {parallel && (
                  <span className="line-join">
                    {s.branches?.length} branches
                  </span>
                )}
                {outputs && (
                  <span className="line-outputs" title={outputs}>
                    Outputs · {outputs}
                  </span>
                )}
                {s.retry && (
                  <span className="line-retry">
                    {words.no} →{" "}
                    {byId.get(s.retry.target)?.name || s.retry.target} ×
                    {s.retry.limit}, then{" "}
                    {s.no
                      ? byId.get(s.no)?.name || s.no
                      : join
                        ? byId.get(join)?.name || join
                        : end}
                  </span>
                )}
                {loops && (
                  <span className="line-retry">
                    {s.type === "wait" ? "Next" : words.yes} → back to “
                    {source.name}”
                  </span>
                )}
                <Activity
                  runs={runs}
                  step={s}
                  retries={(s.retry && activity.get(s.retry.target)) || []}
                  problem={settled?.problem ? "" : problem}
                />
                {settled?.problem && (
                  <span className="line-issue">{settled.problem}</span>
                )}
                {!!settled?.counts.length && (
                  <span className="line-counts">
                    {settled.counts.map(([word, n, tone]) => (
                      <span key={word} className={tone}>
                        {n} {word}
                      </span>
                    ))}
                  </span>
                )}
              </span>
            </button>
            {!parallel &&
              !join &&
              ((loops && !terminal) || (!s.yes && (!terminal || single))) && (
                <div className="line-outcomes">
                  <span className={"line-end" + (loops ? " negative" : "")}>
                    {single && !loops
                      ? end
                      : (loops ? words.no : words.yes) + " · " + end}
                  </span>
                </div>
              )}
          </div>
          {parallel && (
            <>
              <ul
                className="line-ways line-branches"
                role="list"
                aria-label="Parallel branches"
              >
                {s.branches?.map((id) => (
                  <li key={id} className="line-way" data-route="branch">
                    <ul className="line-leads" role="list">
                      {lead(id, { join: s.join })}
                    </ul>
                  </li>
                ))}
              </ul>
              <ul className="line-ways" role="list">
                {way("join", "", lead(s.join ?? null, { join, fork: s }))}
              </ul>
            </>
          )}
          {(yes || no || again) && (
            <ul
              className="line-ways"
              role="list"
              style={yes || no ? room(words) : undefined}
            >
              {yes}
              {no}
              {again}
            </ul>
          )}
        </li>
      );
    }
    const tree = lead(entry);
    const rows = Array.from(seen).flatMap((id) => activity.get(id) ?? []);
    const live = rows.filter(running).length;
    const changes = slack
      ? (channels?.requests ?? 0)
      : new Set(rows.map((r) => r.number)).size;
    const unit = slack ? "request" : "change";
    return (
      <details key={lane} className="workflow-group" open>
        <summary>
          <span>
            {subflow ? "Entry · " + (byId.get(entry)?.name ?? entry) : label}
          </span>
          <span>
            {seen.size} {seen.size === 1 ? "step" : "steps"}
          </span>
          {slack && !!channels?.live && (
            <span className="live">{channels.live} with the agent</span>
          )}
          {live > 0 && <span className="live">{live} running</span>}
        </summary>
        <div
          className="line-scroll"
          role="region"
          aria-label={label}
          tabIndex={0}
        >
          <div
            className={
              "line" +
              (slack ? " asked" : branch ? "" : " opens") +
              (pushes ? " returns" : "")
            }
          >
            {!subflow && (
              <div className="line-event">
                <h3>
                  <Icon name={slack ? "slack" : branch ? "merge" : "open"} />
                  {slack ? (
                    <span>{channels?.channels ?? "Slack request"}</span>
                  ) : branch ? (
                    label
                  ) : (
                    "PR opened"
                  )}
                </h3>
                {slack
                  ? (channels?.notes ?? <p>App mentioned in a channel</p>)
                  : !branch && <p>or updated</p>}
                {slack && held && <p className="line-issue">{held}</p>}
                <p
                  title={
                    slack
                      ? "Recent requests from these channels"
                      : "Unique pull requests in recent workflow runs"
                  }
                >
                  {changes} {changes === 1 ? unit : unit + "s"}
                </p>
              </div>
            )}
            <ul className="line-ways" role="list">
              {subflow ? tree : way("start", "", tree)}
            </ul>
            {pushes && (
              <Return
                card={cardId(entry)}
                name={byId.get(entry)?.name ?? entry}
              />
            )}
          </div>
        </div>
        {picked && seen.has(picked.id) && (
          <div className="line-detail" data-map-detail>
            {detail(
              picked,
              activity.get(picked.id)?.[0],
              slack
                ? "Slack request"
                : branch
                  ? "Merged into " + branch
                  : label,
              selectedJoin,
            )}
          </div>
        )}
      </details>
    );
  }
  return (
    <div className="wfMap" onPointerDown={pan}>
      {earlier.length > 0 && (
        <details className="wfEarlier">
          <summary>
            {earlier.length} active {earlier.length === 1 ? "run" : "runs"} from
            earlier workflow versions
          </summary>
          {earlier.map((r) => (
            <button type="button" key={r.id} onClick={() => selectRun(r.id)}>
              Run #{r.id} · v{r.version} · {subject(r.number)} ·{" "}
              {r.label || r.step} · {stateText(r.state)}
            </button>
          ))}
        </details>
      )}
      {!subflow && graph.slack && group(graph.slack, { slack: true })}
      {graph.entry && group(graph.entry)}
      {!subflow &&
        mergeTriggers(graph).map((m) => group(m.entry, { branch: m.branch }))}
    </div>
  );
}
