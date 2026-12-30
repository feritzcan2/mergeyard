import { jiraText } from "./Jira";
import { scheduleText } from "./schedules";
import {
  Fragment,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from "react";
import { OnlyGit } from "./GitSource";
import { recipientOf, type Graph, type Step } from "./Workflow";
import { requestEntry, settledAt, watched, type Lane } from "./RequestLane";
import {
  executions,
  outcome,
  stateText,
  subject,
  type RunLink,
  finding,
  issueOf,
} from "./RunChain";
import {
  answers,
  codeText,
  conditionText,
  github,
  groups,
  kinds,
  quoted,
  startOn,
  worksOn,
  type Code,
  type Labels,
} from "./steps";
import { AgentFace } from "./AgentFace";
import { describeAgentModel } from "./model";
import { ProviderMark } from "./ProviderMark";
import { hasSign, WaySign } from "./WaySign";
import "./workflow-map.css";

export type MapRun = RunLink & {
  answer: number | null;
  automatic: number;
  label?: string | null;
  state: string;
  assignment?: string | null;
};
type Props = {
  graph: Graph;
  triggerInfo?: import("./Workflow").TriggerInfo[];
  scheduleAction?: (id: string) => ReactNode;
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
  /** Hears which step is selected. */
  picked?: (step?: Step, trigger?: string) => void;
  /** How a draft differs from the saved workflow at this step. */
  mark?: (step: Step) => string;
  selectRun: (id: number) => void;
  /** The linked Slack channels and their live request activity. */
  lane?: Lane;
  /** Channel names for a draft, without live request activity. */
  slackChannels?: string;
  /** The step whose first test this person follows. */
  spotlight?: string;
  /** Why approved requests cannot continue to the next steps now. */
  held?: string;
  /** The agent that finds authors in Slack who are not linked yet. */
  finder?: string;
  /** The repository's default branch, once GitHub named it. */
  branch?: string | null;
  /** Where the jobs of the project run, and the sign for that. */
  place?: string;
  sign?: string;
};
const paths = {
  issue:
    "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM13 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0Z",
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
function subjectOf(s: Step, steps: Step[]) {
  if (s.condition) return conditionText(s.condition, steps);
  return ["command", "approval", "deployment", "notify"].includes(s.type)
    ? s.instructions?.trim()
    : "";
}

function Owner({
  step: s,
  steps,
  who,
  into,
  code,
  finder,
  reader,
  thread,
  place,
  sign,
}: {
  step: Step;
  steps: Step[];
  who?: string;
  into?: string;
  /** The branch that the agent works on. */
  code?: Code;
  /** The agent that finds the person this message is for. */
  finder?: string;
  /** Who gets a message without a chosen recipient. */
  reader?: string;
  /** The step works for a Slack request. */
  thread?: boolean;
  place?: string;
  sign?: string;
}) {
  const kind = s.type;
  const includes = quoted(steps, s, thread);
  const hub = github(s, into, useContext(OnlyGit));
  const ai = kind === "read" || kind === "write";
  const icon =
    groups[kind] === "agent"
      ? "bot"
      : kind === "deployment"
        ? "check"
        : (kind as "command");
  const name =
    kind === "wait" ? kinds.wait + " " + s.delayMinutes + " min" : kinds[kind];
  const by = who || (ai ? s.identity?.name || "No agent" : "");
  const does = subjectOf(s, steps);
  return (
    <>
      <span className="line-who">
        {ai && s.identity ? (
          <AgentFace name={s.identity.name} />
        ) : (
          <i className={"face face-" + groups[kind]}>
            <Icon name={icon} />
          </i>
        )}
        <span>
          {name}
          {by && (
            <>
              {" · "}
              <span>{by}</span>
            </>
          )}
        </span>
        {hasSign(sign) && ["agent", "command"].includes(groups[kind]) && (
          <i
            className="way-sign"
            title={"Runs on " + place}
            role="img"
            aria-label={"Runs on " + place}
          >
            <WaySign />
          </i>
        )}
        {ai && s.identity && (
          <i
            className="program-mark"
            title={describeAgentModel(s.identity.config)}
            role="img"
            aria-label={describeAgentModel(s.identity.config)}
          >
            <ProviderMark provider={s.identity.config.provider} />
          </i>
        )}
      </span>
      {does && (
        <span
          className={
            "line-does" +
            (kind === "command" ? " code" : s.condition ? " rules" : "")
          }
          title={does}
        >
          {does}
        </span>
      )}
      {s.check && (
        <span className="line-tools">
          <i className="checks">
            Every {s.check.interval} min, up to {s.check.timeout} min
          </i>
        </span>
      )}
      {["notify", "approval"].includes(kind) && s.recipient && (
        <span className="line-tools">To {recipientOf(s.recipient)}</span>
      )}
      {kind === "notify" && !s.recipient && reader && (
        <span className="line-tools">To {reader}</span>
      )}
      {includes.length > 0 && (
        <span className="line-tools">
          Includes: {includes.map((x) => x.name).join(", ")}
        </span>
      )}
      {finder && kind === "notify" && !s.recipient && (
        <span className="line-tools">
          <i
            className="finds"
            title={
              "If the developer is not linked to a Slack account yet, " +
              finder +
              " looks for them first."
            }
          >
            Agent finds new people
          </i>
        </span>
      )}
      {(ai || code) && (
        <span className="line-tools">
          {!ai ? null : kind === "write" ? (
            <i className="write" title="It changes the code in its own copy.">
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
          {code && (
            <i
              className="branch"
              title={"It works on a copy of " + codeText(code) + "."}
            >
              On <span>{code.branch.replace(/^the /, "")}</span>
            </i>
          )}
          {hub && (
            <i className={hub.writes ? "hub" : "hub off"} title={hub.about}>
              {hub.label}
              {hub.into && <span>{" → " + hub.into}</span>}
            </i>
          )}
        </span>
      )}
    </>
  );
}

const running = (r: MapRun) =>
  ["Preparing", "Reviewing", "Sending"].includes(r.state);
export const pending = (r: MapRun) => running(r) || r.state === "Queued";
const asks = (r: MapRun) =>
  r.state === "Trial ready" || r.state === "Awaiting approval";
const blocked = (r: MapRun) =>
  ["Blocked", "Interrupted", "Uncertain", "Failed"].includes(r.state);
// Nothing is wrong with this work. It only has to start again.
const interrupted = (r: MapRun) => r.state === "Interrupted";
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
  const named = runs.filter(
    (r) =>
      running(r) ||
      (!!r.source && (asks(r) || blocked(r) || r.state === "Queued")),
  );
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
    [runs.filter(finding).length, "finding the author in Slack", "live"],
    [
      runs.filter((r) => r.state === "Waiting" && !finding(r)).length,
      "waiting",
      "",
    ],
    [runs.filter(asks).length, "need review", "waiting"],
    [runs.filter(interrupted).length, "interrupted", "bad"],
    [
      runs.filter((r) => blocked(r) && !interrupted(r)).length,
      "blocked",
      "bad",
    ],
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
      {named.length > 0 && (
        <span className="line-live">
          {active.length > 0 && <i className="live-dot" />}
          <span>
            {named.slice(0, 3).map((r, i) => {
              const text =
                (step.type === "read" ? "Reviewing " : "") +
                subject(r.number, r.source) +
                (r.attempt > 1 ? " · Attempt " + r.attempt : "");
              return (
                <Fragment key={r.id}>
                  {i > 0 && ", "}
                  {issueOf(r.source) || (r.repo && r.number > 0) ? (
                    <a
                      href={
                        issueOf(r.source)?.url ??
                        "https://github.com/" + r.repo + "/pull/" + r.number
                      }
                      target="_blank"
                      rel="noreferrer"
                      // A drag that starts here moves the board.
                      draggable={false}
                      // The card behind it stays as it is.
                      onClick={(e) => e.stopPropagation()}
                    >
                      {text}
                    </a>
                  ) : (
                    text
                  )}
                </Fragment>
              );
            })}
            {named.length > 3 ? " +" + (named.length - 3) : ""}
          </span>
        </span>
      )}
    </>
  );
}

const starts = (r: MapRun, { branch, slack = false, source }: Trigger) =>
  source
    ? r.source?.triggerId === source.id && r.source.kind === source.on
    : !r.source && r.number < 0 === slack && (r.merged ?? undefined) === branch;
// Runs arrive newest first. Follow the most recent execution for each PR.
// Work goes on in the version it started with. It stays on its step's card when
// the workflow changes.
// A repeated step updates its attempt count, not the number of changes.
function recent(runs: MapRun[], version: number, trigger: Trigger) {
  const included = runs.filter(
    (r) =>
      r.automatic &&
      r.version !== null &&
      r.version <= version &&
      r.step &&
      starts(r, trigger),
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
/** The last work that a person started on a step. It is no change that went
 *  through the workflow, so the counts leave it out. */
export const byHand = (runs: MapRun[], version: number, step: string) =>
  runs.find(
    (r) =>
      !r.automatic &&
      !r.assignment &&
      r.step === step &&
      (r.version === version || pending(r)),
  );
function ByHand({ run: r, open }: { run: MapRun; open: (id: number) => void }) {
  return (
    <span className="line-live">
      {running(r) && <i className="live-dot" />}
      <button
        type="button"
        className="line-test"
        // The card behind it stays as it is.
        onClick={(e) => {
          e.stopPropagation();
          open(r.id);
        }}
      >
        {"Test" +
          (r.number ? " · " + subject(r.number, r.source) : "") +
          " · " +
          outcome(r)}
      </button>
    </span>
  );
}
type Trigger = {
  branch?: string;
  slack?: boolean;
  source?: import("./Workflow").Watched;
};
type Path = "yes" | "no" | "next" | "start" | "join";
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
  const down = verticalScroller(board);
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

function verticalScroller(board: HTMLElement) {
  let page = board.parentElement;
  while (
    page &&
    !(
      page.scrollHeight > page.clientHeight &&
      /auto|scroll/.test(getComputedStyle(page).overflowY)
    )
  )
    page = page.parentElement;
  return page ?? document.scrollingElement;
}

const minZoom = 0.4;
const maxZoom = 2;
function MapBoard({ children }: { children: ReactNode }) {
  const board = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  function resize(next: number, x?: number, y?: number) {
    const viewport = board.current!;
    const content = viewport.querySelector<HTMLElement>(".wfMapContent")!;
    const previous = Number(content.style.zoom) || 1;
    next = Math.max(minZoom, Math.min(maxZoom, next));
    if (previous === next) return;
    const bounds = viewport.getBoundingClientRect();
    x ??= bounds.left + viewport.clientWidth / 2;
    y ??= Math.max(bounds.top, 0) + 60;
    const before = content.getBoundingClientRect();
    const localX = (x - before.left) / previous;
    const localY = (y - before.top) / previous;
    const down = verticalScroller(viewport);
    content.style.zoom = String(next);
    const after = content.getBoundingClientRect();
    viewport.scrollLeft += after.left + localX * next - x;
    if (down) down.scrollTop += after.top + localY * next - y;
    setZoom(next);
  }
  useEffect(() => {
    const viewport = board.current!;
    const wheel = (event: WheelEvent) => {
      if (
        (event.target as Element).closest("[data-map-detail], .wfZoom") ||
        !event.deltaY ||
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
      )
        return;
      event.preventDefault();
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? viewport.clientHeight
            : 1;
      const delta = Math.max(-100, Math.min(100, event.deltaY * unit));
      const content = viewport.querySelector<HTMLElement>(".wfMapContent")!;
      resize(
        (Number(content.style.zoom) || 1) * Math.exp(-delta * 0.002),
        event.clientX,
        event.clientY,
      );
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => viewport.removeEventListener("wheel", wheel);
  }, []);
  return (
    <div className="wfMap" ref={board} onPointerDown={pan}>
      <div
        className="wfZoom"
        role="group"
        aria-label="Workflow zoom"
        data-map-detail
      >
        <button
          type="button"
          aria-label="Zoom out"
          disabled={zoom <= minZoom}
          onClick={() => resize(zoom / 1.2)}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Reset zoom to 100%"
          title="Reset zoom to 100%"
          onClick={() => resize(1)}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          aria-label="Zoom in"
          disabled={zoom >= maxZoom}
          onClick={() => resize(zoom * 1.2)}
        >
          +
        </button>
      </div>
      <div className="wfMapContent">{children}</div>
    </div>
  );
}

export function WorkflowMap({
  graph,
  triggerInfo,
  scheduleAction,
  subflow,
  version,
  runs,
  denied,
  detail,
  picked: tell,
  mark,
  selectRun,
  lane: channels,
  slackChannels,
  held,
  finder,
  branch: main,
  spotlight,
  place,
  sign,
}: Props) {
  const mapId = useId();
  const [selection, select] = useState<{
    entry: string;
    id: string;
    trigger: string;
  }>();
  const byId = new Map(graph.steps.map((step) => [step.id, step]));
  const drawn: { trigger: Trigger; steps: Set<string> }[] = [];
  const side = useRef<HTMLElement>(null);
  const contents = useRef<HTMLDivElement>(null);
  /** The details of the selected step, beside the map. */
  let details: ReactNode;
  // On narrow screens the details follow the entire map. Bring the panel to
  // the top, so its contents do not stay below the viewport or the Assistant.
  useEffect(() => {
    if (!selection) return;
    // Selecting a step can close the conversation and change the space below
    // the map. Scroll after that layout change, not before it.
    const frame = requestAnimationFrame(() => {
      const panel = side.current;
      if (!panel) return;
      contents.current?.scrollTo(0, 0);
      if (
        panel.parentElement &&
        getComputedStyle(panel.parentElement).flexDirection === "column"
      ) {
        panel.scrollIntoView({ block: "start", inline: "nearest" });
        return;
      }
      // Opening the side panel makes the map narrower on a wide screen.
      const { entry, id } = selection;
      const near = { block: "nearest", inline: "nearest" } as const;
      document
        .getElementById(mapId + "-card-" + entry + "-" + id)
        ?.parentElement?.scrollIntoView(near);
      const heading = panel.querySelector("h3");
      if (heading && heading.getBoundingClientRect().bottom > innerHeight)
        heading.scrollIntoView(near);
    });
    return () => cancelAnimationFrame(frame);
  }, [selection, mapId]);
  // A saved change of the workflow leaves the step selected, in its new version.
  // Update its context before measuring the room left by the conversation.
  useLayoutEffect(() => {
    tell?.(selection && byId.get(selection.id), selection?.trigger);
  }, [selection, version]);

  const all = runs;
  function group(entry: string, trigger: Trigger = {}) {
    const { branch, slack, source } = trigger;
    const info = source && triggerInfo?.find((t) => t.id === source.id);
    const lane = source
      ? "trigger-" + source.id
      : slack
        ? "slack"
        : branch
          ? "merge-" + encodeURIComponent(branch)
          : "pr";
    const picked =
      selection?.entry === lane ? byId.get(selection.id) : undefined;
    const activity = recent(runs, version, trigger);
    const seen = new Set<string>();
    let selectedJoin: string | undefined;
    const choose = (id: string) =>
      select({ entry: lane, id, trigger: startedBy });
    const cardId = (id: string) => mapId + "-card-" + lane + "-" + id;
    function follow(id: string) {
      choose(id);
      const ref = document.getElementById(cardId(id));
      ref?.focus({ preventScroll: true });
      ref?.parentElement?.scrollIntoView({
        block: "nearest",
        inline: "center",
      });
    }
    const label = source
      ? source.on === "issue"
        ? "When an issue gets the label " + source.label
        : source.on === "jira"
          ? "When a Jira issue in " +
            source.project +
            " gets the label " +
            source.label
          : source.on === "branch"
            ? "When " + source.branch + " gets new commits"
            : (info?.description ?? scheduleText(source))
      : subflow
        ? "Subflow map · " + subflow
        : slack
          ? "Slack requests"
          : branch
            ? "Merged to " + branch
            : "Pull request opened";
    const startedBy = slack
      ? "Slack request"
      : branch
        ? "Merged into " + branch
        : label;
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
      const manual = byHand(all, version, s.id);
      const first = spotlight === s.id ? manual : undefined;
      const active =
        runs.some(running) || has("live") || (!!manual && running(manual));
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
      // A message has no answer either. It may be the last step of its path.
      const terminal = single || s.type === "notify";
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
        (returns || terminal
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
            {/* The whole card takes the click. Its title is the button for the
                keyboard, because a button cannot hold the links to the PRs. */}
            <div
              className={
                "line-card " +
                state +
                (selected ? " selected" : "") +
                // A light goes round every card where work goes on. The first
                // test has it from the start, and flares with its result.
                (active || (first && pending(first))
                  ? " shines"
                  : first && first.answer !== null
                    ? " shone"
                    : "")
              }
              onClick={() => (selected ? select(undefined) : choose(s.id))}
            >
              <button
                type="button"
                className="line-title"
                aria-label={"Step " + (index + 1) + ": " + s.name}
                id={cardId(s.id)}
                aria-expanded={selected}
                aria-describedby={mapId + "-info-" + lane + "-" + s.id}
              >
                {s.name}
              </button>
              <span
                className="line-content"
                id={mapId + "-info-" + lane + "-" + s.id}
              >
                {recap}
                {mark?.(s) && <span className="line-mark">{mark(s)}</span>}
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
                <Owner
                  step={s}
                  steps={graph.steps}
                  who={settled?.who}
                  finder={slack ? undefined : finder}
                  thread={slack}
                  // A subflow does not know what calls it.
                  reader={
                    subflow
                      ? undefined
                      : slack
                        ? "the request’s thread"
                        : "the task’s developer"
                  }
                  place={place}
                  sign={sign}
                  // A subflow does not know which trigger calls it.
                  into={subflow ? undefined : startOn(s, trigger, main)}
                  code={
                    subflow || groups[s.type] !== "agent"
                      ? undefined
                      : worksOn(graph.steps, entry, s, trigger, main)
                  }
                />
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
                {manual && <ByHand run={manual} open={selectRun} />}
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
            </div>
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
          {(yes || no) && (
            <ul className="line-ways" role="list" style={room(words)}>
              {yes}
              {no}
            </ul>
          )}
        </li>
      );
    }
    const tree = lead(entry);
    drawn.push({ trigger, steps: seen });
    const rows = Array.from(seen).flatMap((id) => activity.get(id) ?? []);
    const live = rows.filter(running).length;
    const changes = slack
      ? (channels?.requests ?? 0)
      : new Set(rows.map((r) => r.number)).size;
    const unit = source
      ? source.on === "issue" || source.on === "jira"
        ? "issue"
        : "run"
      : slack
        ? "request"
        : "change";
    const about =
      picked &&
      seen.has(picked.id) &&
      detail(picked, activity.get(picked.id)?.[0], startedBy, selectedJoin);
    if (about && !subflow) details = about;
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
          <div className={"line" + (slack ? " asked" : branch ? "" : " opens")}>
            {!subflow && (
              <div className="line-event">
                <h3>
                  <Icon
                    name={
                      source
                        ? source.on === "issue" || source.on === "jira"
                          ? "issue"
                          : source.on === "branch"
                            ? "merge"
                            : "wait"
                        : slack
                          ? "slack"
                          : branch
                            ? "merge"
                            : "open"
                    }
                  />
                  {source ? (
                    source.on === "issue" ? (
                      "GitHub issue"
                    ) : source.on === "jira" ? (
                      "Jira issue"
                    ) : source.on === "branch" ? (
                      "New commits"
                    ) : (
                      "Schedule"
                    )
                  ) : slack ? (
                    <span>
                      {channels?.channels ?? slackChannels ?? "Slack request"}
                    </span>
                  ) : branch ? (
                    label
                  ) : (
                    "PR opened"
                  )}
                </h3>
                {source ? (
                  <p>
                    {source.on === "issue"
                      ? source.label
                      : source.on === "jira"
                        ? jiraText(source)
                        : source.on === "branch"
                          ? "on " + source.branch
                          : scheduleText(source)}
                  </p>
                ) : slack ? (
                  (channels?.notes ?? (
                    <p>
                      {slackChannels
                        ? "App mentioned"
                        : "App mentioned in a channel"}
                    </p>
                  ))
                ) : (
                  !branch && <p>or updated</p>
                )}
                {slack && held && <p className="line-issue">{held}</p>}
                {source && source.on !== "schedule" && info?.problem && (
                  <p className="line-issue">{info.problem}</p>
                )}
                <p
                  title={
                    source
                      ? "Recent starts"
                      : slack
                        ? "Recent requests from these channels"
                        : "Unique pull requests in recent workflow runs"
                  }
                >
                  {changes} {changes === 1 ? unit : unit + "s"}
                </p>
                {source?.on === "schedule" && scheduleAction?.(source.id)}
              </div>
            )}
            <ul className="line-ways" role="list">
              {subflow ? tree : way("start", "", tree)}
            </ul>
          </div>
        </div>
        {/* The dialog of a subflow has no room beside its map. */}
        {subflow && about && (
          <div className="line-detail" data-map-detail>
            {about}
          </div>
        )}
      </details>
    );
  }
  const asked = requestEntry(graph);
  // Pull requests stay directly above the branches that they lead to.
  const lanes = [
    !subflow && asked && group(asked, { slack: true }),
    ...watched(graph).map((source) => group(source.entry, { source })),
    graph.entry && group(graph.entry),
    ...(subflow ? [] : (graph.merged ?? [])).map((m) =>
      group(m.entry, { branch: m.branch }),
    ),
  ];
  // Active work whose step has no card any more.
  const removed = runs.filter(
    (r) =>
      r.automatic &&
      r.version !== null &&
      r.version < version &&
      (running(r) ||
        asks(r) ||
        blocked(r) ||
        r.state === "Queued" ||
        r.state === "Waiting") &&
      !drawn.some(
        ({ trigger, steps }) =>
          r.step && steps.has(r.step) && starts(r, trigger),
      ),
  );
  function close() {
    const { entry, id } = selection!;
    select(undefined);
    // Let the panel leave the layout before returning to its card. On a tall
    // map, closing the details otherwise leaves the card far above the screen.
    requestAnimationFrame(() => {
      const card = document.getElementById(mapId + "-card-" + entry + "-" + id);
      card?.focus({ preventScroll: true });
      card?.parentElement?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
    });
  }
  const map = (
    <MapBoard>
      {removed.length > 0 && (
        <details className="wfRemoved">
          <summary>
            {removed.length} active {removed.length === 1 ? "run" : "runs"} at
            steps that were removed from the workflow
          </summary>
          {removed.map((r) => (
            <button type="button" key={r.id} onClick={() => selectRun(r.id)}>
              Run #{r.id} · v{r.version} · {subject(r.number, r.source)} ·{" "}
              {r.label || r.step} · {stateText(r.state)}
            </button>
          ))}
        </details>
      )}
      {lanes}
    </MapBoard>
  );
  if (subflow) return map;
  return (
    <div className="wfStage">
      {map}
      {details && (
        <section
          ref={side}
          className="wfSide"
          aria-label="Selected step"
          onKeyDown={(e) => {
            if (e.key !== "Escape" || e.defaultPrevented) return;
            e.preventDefault();
            close();
          }}
        >
          <div className="wfSideIn" ref={contents}>
            <button
              type="button"
              className="wfSideClose"
              aria-label="Close details"
              onClick={close}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              >
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
            {details}
          </div>
        </section>
      )}
    </div>
  );
}
