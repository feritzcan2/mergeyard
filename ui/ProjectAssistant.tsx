import type { Run } from "./app";
import { repaired, RepairState, RepairTalk, type Provide } from "./RepairTalk";
import {
  LookState,
  LookTalk,
  preparedRun,
  preparing,
  type Look,
} from "./LookTalk";
import type { Problem } from "./Problems";
import { Steps, useEntries } from "./Activity";
import { Dots } from "./Dots";
import { failedTest, type Tried } from "./RunsIn";
import { Markdown } from "./Markdown";
import {
  AssistantImages,
  type AssistantImage,
  imageLimit,
  MAX_IMAGES,
  readImage,
} from "./AssistantImages";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type ClipboardEvent,
} from "react";
import { createPortal } from "react-dom";
import "./project-assistant.css";
import { slackLabel } from "./AssistantSummary";
import { WorkflowNotes } from "./WorkflowNotes";
import { trialsText, type Impact } from "./LibraryImpact";

import {
  approvalOf,
  savedOnMap,
  subflowLabel,
  workflowDraft,
  type Applied,
  type ChangeDetail,
  type Preview,
} from "./Shared";
export const WORKSPACE = "@workspace";
export type AssistantPlan = Preview & {
  repo: string;
  /** The runs whose suggestion this plan carries out. */
  runs?: number[];
};
// The server does not know it, so this tab remembers it for its next visit.
const PREPARED = "mergeyard-prepared";
function preparedRuns(id: string): number[] {
  try {
    const kept = JSON.parse(sessionStorage.getItem(PREPARED) ?? "null");
    return kept?.plan === id && Array.isArray(kept.runs) ? kept.runs : [];
  } catch {
    return [];
  }
}
export type Selection = {
  repo: string;
  name: string;
  /** It is only what the page shows. Nobody turned to the Assistant for it. */
  seen?: boolean;
} & (
  | { step: string; version: number; trigger?: string }
  | { run: number }
  /** The code of an open problem, and the run or request it is about. */
  | { problem: string; of: number | null; request: number | null }
  /** The name of a shared agent. */
  | { agent: string }
);
type Continuation = { repo: string; count: number };
export type AssistantResult = {
  continuations?: Continuation[];
  reply: string;
  thread: string;
  preview?: AssistantPlan;
  /** Without a message, the agent began by itself. */
  history?: { message: string; reply: string; images?: AssistantImage[] }[];
  /** Short answers to the agent's last question. */
  offers?: string[];
  /** The message that Assistant answers now. */
  working?: { turn: string; message: string; images?: AssistantImage[] };
  /** The last message, if it got no answer. */
  failed?: { message: string; error: string; images?: AssistantImage[] };
  /** Assistant goes on by itself once what was approved has ended. */
  awaits?: boolean;
};
type Line = {
  from: "you" | "assistant" | "note";
  text: string;
  images?: AssistantImage[];
};

function describe({ change, impact }: ChangeDetail): string {
  if (change.kind === "createProject") return "Create project · " + change.name;
  if (change.kind === "subflow") return subflowLabel(change);
  if (change.kind === "workflow") {
    const labels = impact.projects[0]?.steps ?? [];
    if (!change.version)
      return (
        "New workflow · " +
        change.flow.steps.length +
        (change.flow.steps.length === 1 ? " step" : " steps")
      );
    const step = change.flow.steps.find((s) => s.name === labels[0]);
    if (labels.length === 1 && step?.type === "wait")
      return (
        step.name +
        " · Wait " +
        step.delayMinutes +
        (step.delayMinutes === 1 ? " minute" : " minutes")
      );
    return (
      "Workflow v" +
      (change.version + 1) +
      (labels.length
        ? " · " + labels.slice(0, 2).join(", ") + (labels.length > 2 ? "…" : "")
        : "")
    );
  }
  if (change.kind === "project") {
    const op = change.operation;
    switch (op.type) {
      case "developers":
        return "Excluded GitHub accounts";
      case "runsIn":
        return "How jobs run";
      case "outside":
        return "Work on the computer";
      case "automation":
        return "Automation " + (op.watch ? "on" : "off");
      case "assignment":
        return "Read-only task · PR #" + op.number;
      case "stepTrial":
        return "Step test · PR #" + op.number;
      case "cancelRun":
        return "Cancel run #" + op.id;
      case "retryRun":
        return "Retry run #" + op.id;
      default:
        return slackLabel(op) ?? "Project settings";
    }
  }
  return (change.kind === "agent" ? "Agent · " : "Saved step · ") + change.name;
}

function summary(plan: AssistantPlan) {
  const count = approvalOf(plan).length;
  return count > 1 ? count + " changes" : describe(plan);
}

const has = (type: string, plan?: AssistantPlan) =>
  !!plan &&
  approvalOf(plan).some(
    ({ change }) => change.kind === "project" && change.operation.type === type,
  );
/** Whether it changes how the jobs of the project run. */
export const setsRuntime = (plan?: AssistantPlan) => has("runsIn", plan);

/** What to say about a failed test, also when Assistant does so by itself. */
const FAILED =
  "The suggested settings for how jobs run failed their test. Find the cause and solve it.";

type Content = (item: ChangeDetail, together: ChangeDetail[]) => ReactNode;

/** The button says what it does when it starts, stops or removes something. */
function action(plan: AssistantPlan) {
  const items = approvalOf(plan);
  if (items.length > 1) return "Apply all";
  const { change } = items[0];
  if (change.kind === "workflow") return "Save workflow";
  if (change.kind === "agent" && !change.agent) return "Remove agent";
  if (change.kind === "savedStep" && !change.step) return "Remove saved step";
  if (change.kind === "subflow" && !change.flow) return "Remove subflow";
  if (change.kind !== "project") return "Apply";
  switch (change.operation.type) {
    case "assignment":
      return "Start task";
    case "stepTrial":
      return "Start test";
    case "runsIn":
      return "Test and use";
    case "outside":
      return "Allow once";
    case "cancelRun":
      return "Cancel run";
    case "retryRun":
      return "Retry run";
    case "retryRequest":
      return "Retry request";
    case "removeSlackChannel":
      return "Remove channel";
    default:
      return "Apply";
  }
}

/** What an item changes beyond itself. */
function Effects({ impact, all }: { impact: Impact; all: boolean }) {
  const trials = impact.projects.reduce((n, p) => n + p.trials.length, 0);
  return (
    <>
      {impact.projects.map((p) => (
        <p key={p.repo}>
          {p.repo} · New workflow v{p.version}
          {p.steps.length > 0 && " · " + p.steps.join(", ")}
        </p>
      ))}
      {trials > 0 && <p>{trialsText(trials)}</p>}
      {all && impact.warnings.map((text) => <p key={text}>{text}</p>)}
    </>
  );
}

/** Everything about a plan in one place. What matters most is in view, and the
 *  rest opens below it. */
function PlanSummary({
  plan,
  content,
  onMap,
  whole,
}: {
  plan: AssistantPlan;
  content: Content;
  /** The map of its workflow is beside it. */
  onMap: boolean;
  /** Shows the details at once. */
  whole?: boolean;
}) {
  const [group, ...later] = plan.groups ?? [];
  const alone = !!group?.reason;
  const items = approvalOf(plan);
  const several = items.length > 1;
  const others = items.filter((item) => item.change.kind !== "workflow");
  const workflow = items.find((item) => item.change.kind === "workflow");
  const change =
    workflow?.change.kind === "workflow" ? workflow.change : undefined;
  // Several items often share the same effect, which is one line then.
  const reasons = new Map<string, string[]>();
  for (const item of others)
    if (item.impact.reason)
      reasons.set(item.impact.reason, [
        ...(reasons.get(item.impact.reason) ?? []),
        describe(item),
      ]);
  const notes = alone
    ? items[0].impact.warnings
    : [...reasons].map(
        ([reason, names]) => (several ? names.join(", ") + " · " : "") + reason,
      );
  return (
    <>
      {several && <h3>{items.length} changes</h3>}
      {others.length > 0 && <p>{others.map(describe).join(", ")}</p>}
      {change && (
        <div>
          <span>
            Unsaved workflow · {change.flow.steps.length}{" "}
            {change.flow.steps.length === 1 ? "step" : "steps"}
          </span>
          {workflow!.impact.triggerInfo?.map((t) => (
            <p key={t.id}>{t.description}</p>
          ))}
          {!onMap &&
            workflow!.impact.warnings
              .filter((w) => /^Remove (schedule|issue|branch) trigger/.test(w))
              .map((w) => <p key={w}>{w}</p>)}
          {onMap ? (
            <WorkflowNotes
              flow={change.flow}
              version={change.version}
              impact={workflow!.impact}
              reason={workflow!.impact.reason}
            />
          ) : (
            <small>
              {change.flow.steps
                .slice(0, 4)
                .map((s) => s.name)
                .join(" · ")}
              {change.flow.steps.length > 4 &&
                " · +" + (change.flow.steps.length - 4)}
            </small>
          )}
        </div>
      )}
      {notes.length > 0 && (
        <ul className="paWarn">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        // Nobody approves a script or work on a computer without seeing it.
        <details
          className="paDetails"
          open={whole || has("outside", plan) || setsRuntime(plan)}
        >
          <summary>Details</summary>
          {others.map((item, index) => (
            <section key={index}>
              {several && <h4>{describe(item)}</h4>}
              {content(item, items)}
              <Effects impact={item.impact} all={!alone} />
            </section>
          ))}
        </details>
      )}
      {later.length > 0 && (
        <small>
          Asked separately after this ·{" "}
          {later.flatMap((g) => g.items.map((i) => i.title)).join(", ")}
        </small>
      )}
    </>
  );
}

function AssistantIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinejoin="round"
    >
      <path d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H7l-4 3v-3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5Z" />
      <path d="M4.6 6h6.8M4.6 8.3h4.2" />
    </svg>
  );
}

// Mount by device and scope. A change is saved right here, beside what it does,
// and a workflow beside its map.
const words = (focus: Selection) =>
  "run" in focus
    ? {
        clear: "Clear run",
        write: "Discuss run #" + focus.run + "…",
        hint: "Ask what happened, why it failed or took long, or request a retry or cancellation.",
      }
    : "problem" in focus
      ? {
          clear: "Clear problem",
          write: "Ask why this happened or how to solve it…",
          hint: "Ask why this needs attention and what solves it.",
        }
      : "agent" in focus
        ? {
            clear: "Clear agent",
            write: "Discuss this agent…",
            hint: "Ask what “" + focus.name + "” does, or describe a change.",
          }
        : {
            clear: "Whole workflow",
            write: "Discuss this step…",
            hint: "Describe what “" + focus.name + "” should do differently.",
          };

export function ProjectAssistant({
  repo,
  open,
  docked,
  onMapPage,
  talking,
  show,
  asking,
  asked,
  works,
  halting,
  halted,
  close,
  apply,
  content,
  applied,
  focus,
  clear,
  expired,
  changed,
  targets,
  choose,
  created,
  onWorkflow,
  showDraft,
  keep,
  begins,
  alone,
  leave,
  help,
  outside,
  curable,
  helped,
  runtime,
  onRuntime,
  name,
  model,
  tried,
  repairs,
  readRepair,
  looks,
  runs,
  dismiss,
  busy,
  provide,
  stopOutside,
}: {
  repo: string;
  /** The runs that Assistant repairs, has a question about or repaired lately. */
  repairs: Run[];
  /** Takes a finished repair off the conversation. */
  readRepair: (run: number) => void;
  /** The long runs that Assistant looks at or has a suggestion about. */
  looks: Look[];
  runs: Run[];
  /** Takes a suggestion off the list. */
  dismiss: (problem: Problem) => void;
  busy: boolean;
  /** Ends the work of Assistant outside of where a job runs. */
  stopOutside: (run: Run) => void;
  /** Gives Assistant what it asked for, and starts the step again. */
  provide: Provide;
  /** The last test of how the jobs of the project run. */
  tried?: Tried;
  /** The agent speaks first, as long as nothing was said here. */
  begins: boolean;
  /** Nothing else of the app is shown yet, so there is nothing to choose. */
  alone: boolean;
  /** Opens the rest of the app without a workflow. */
  leave: () => void;
  /** What can be done here when the agent cannot work. */
  help?: ReactNode;
  /** What Assistant asks to do on the computer while no job can start. */
  outside?: ReactNode;
  /** That is about the failed test of suggested settings. */
  curable?: boolean;
  /** The last work of Assistant on the computer itself, as JSON. */
  helped?: string;
  /** The place on the project's Runtime for a plan that is about it. */
  runtime?: Element | null;
  /** The project's Runtime is open. It says itself how the test went. */
  onRuntime: boolean;
  /** What people call the project. */
  name: string;
  /** Shows and changes what the messages run with. */
  model: ReactNode;
  /** The conversation is open, over the page. */
  open: boolean;
  /** The line to write in stays below the page while the conversation is
   *  closed. */
  docked: boolean;
  /** The page is the workflow, which is what most messages there are about. */
  onMapPage: boolean;
  /** The conversation has the whole window, because there is no page yet. */
  talking: boolean;
  show: () => void;
  /** A message that someone sends with a button of the page. */
  asking?: string;
  /** It was sent, or it is in the field. */
  asked: () => void;
  /** What it does now, for the other pages. Only an answer can be stopped
   *  there. */
  works: (now?: "answer" | "repair") => void;
  /** Someone stops the answer with a button of the page. */
  halting: boolean;
  halted: () => void;
  close: () => void;
  apply: (
    plan: Preview,
    applied: (status?: Applied | null) => void,
    cancelled: (problem?: string) => void,
    conflict: (reason: string) => void,
  ) => void;
  /** What a change saves, in full. */
  content: Content;
  focus?: Selection;
  /** `byHand` also takes off the run whose page is open. */
  clear: (byHand?: boolean) => void;
  expired: () => void;
  changed: (plan?: AssistantPlan) => void;
  targets: string[];
  choose: (target: string) => void;
  created: (name: string, notice?: string) => void;
  onWorkflow: boolean;
  showDraft: (openMap: boolean) => void;
  /** A hidden panel must stay mounted: unmounting stops its request. */
  keep: (needed: boolean) => void;
  applied: () => void;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [continuations, setContinuations] = useState<Continuation[]>([]);
  const [text, setText] = useState("");
  const [images, showImages] = useState<AssistantImage[]>([]);
  const imageDraft = useRef(images);
  function setImages(next: AssistantImage[]) {
    imageDraft.current = next;
    showImages(next);
  }
  const [readingImages, setReadingImages] = useState(0);
  const imageReads = useRef(0);
  const imageGeneration = useRef(0);
  const [imageError, setImageError] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [plan, setPlan] = useState<AssistantPlan>();
  const [reviewing, setReviewing] = useState(false);
  useEffect(() => {
    changed(plan);
  }, [plan, changed]);
  useEffect(() => {
    if (!plan?.runs?.length) return;
    try {
      sessionStorage.setItem(
        PREPARED,
        JSON.stringify({ plan: plan.id, runs: plan.runs }),
      );
    } catch {
      // Only a reload forgets it then.
    }
  }, [plan]);
  const needed = pending || !!text || images.length > 0 || readingImages > 0;
  useEffect(() => {
    keep(needed);
  }, [needed, keep]);
  const [thread, setThread] = useState<string>();
  const [offers, setOffers] = useState<string[]>([]);
  // The agent began by itself. It does so once, and again only when asked to.
  const [began, setBegan] = useState(false);
  const [opening, setOpening] = useState(false);
  // The failed test that was already talked about here.
  const [settled, setSettled] = useState<string>();
  const testing = tried?.suggested && tried.state === "running";
  const watched = useRef(false);
  useEffect(() => {
    if (testing) watched.current = true;
    else if (watched.current) {
      watched.current = false;
      if (tried?.suggested && tried.state === "passed")
        setLines((all) => [
          ...all,
          {
            from: "note",
            text: "The new settings passed their test. Jobs use them from now on.",
          },
        ]);
    }
  }, [testing, tried]);
  const spoken = lines.some((line) => line.from !== "note");
  // The first conversation waits until the agent can work, and then begins.
  const blocked = alone && begins && !!help && !spoken && !pending && !plan;
  // The answer in progress has no open request of this page.
  const [following, setFollowing] = useState(false);
  const [awaits, setAwaits] = useState(false);
  const received = useRef<(saved: Partial<AssistantResult>) => void>(() => {});
  const lastHelp: { id: number; state: string } | undefined = helped
    ? JSON.parse(helped)
    : undefined;
  const draft = workflowDraft(plan);
  const onMap = !!plan && savedOnMap(plan);
  const request = useRef<AbortController | undefined>(undefined);
  const space = repo === WORKSPACE;
  const endpoint = space
    ? "/api/v1/assistant"
    : "/api/v1/projects/" +
      repo.split("/").map(encodeURIComponent).join("/") +
      "/assistant";
  const { entries: steps } = useEntries(
    pending ? endpoint + "/activity" : undefined,
    pending,
    1000,
  );
  const [restoring, restore] = useState(true);
  // Sending without the saved thread would replace that conversation.
  const [unknown, setUnknown] = useState(false);
  const turn = useRef<string | undefined>(undefined);
  const message = useRef("");
  const sentImages = useRef<AssistantImage[]>([]);
  const hidden = !open && !docked;
  const atWork = pending || repairs.some((r) => r.repairing);
  useEffect(() => {
    works(pending ? "answer" : atWork ? "repair" : undefined);
    return () => works(undefined);
  }, [pending, atWork, works]);
  useEffect(() => {
    if (!halting) return;
    halted();
    if (pending) stop();
  }, [halting]);
  const asks = repairs.filter((r) => r.ask);
  const looking = looks.some((l) => !l.suggestion);
  const moves = atWork || looking;
  const suggested = looks.filter((l) => l.suggestion);
  // A question or a suggestion that arrives now opens the conversation, once. Whoever writes
  // something elsewhere is not interrupted.
  const asksNow = [
    ...asks.map((r) => r.id),
    ...suggested.map((l) => "look-" + l.run),
  ].join(" ");
  const known = useRef(asksNow);
  useEffect(() => {
    const before = known.current.split(" ");
    known.current = asksNow;
    if (!asksNow || asksNow.split(" ").every((id) => before.includes(id)))
      return;
    const at = document.activeElement;
    const writes =
      at instanceof HTMLElement &&
      at !== field.current &&
      at.matches("input, textarea, select, [contenteditable]");
    if (!writes && !document.querySelector("dialog[open]")) show();
  }, [asksNow, show]);
  const closed = useRef(hidden);
  closed.current = hidden;
  const mounted = useRef(true);
  const log = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const dock = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const talk = useId();
  const [tall, setTall] = useState(false);
  // The line is there on every page. It takes the keyboard only when someone
  // turns to it.
  useEffect(() => {
    if ((open || (focus && !focus.seen)) && !restoring) field.current?.focus();
  }, [open, focus, restoring, opening]);
  // The field grows with the message.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "";
    if (text && el.scrollHeight) el.style.height = el.scrollHeight + "px";
  }, [text, hidden]);
  // The top of the conversation stays in the window, however tall the plan and
  // the message below it are.
  useLayoutEffect(() => {
    const el = dock.current;
    if (!el || !open) return;
    const measure = () =>
      el.style.setProperty(
        "--room",
        Math.max(130, el.getBoundingClientRect().top - 68) + "px",
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [open]);
  useEffect(() => {
    if (!begins && opening) stop();
    if (blocked) {
      setBegan(false);
      setError("");
      return;
    }
    if (begins && open && !restoring && !unknown && !began && !spoken) {
      setBegan(true);
      if (!plan) void send("", true);
    }
  }, [begins, open, restoring, unknown, blocked]);
  // The server goes on without this page. What it does for a message that was
  // sent before the page opened, or after an approval, arrives here.
  useEffect(() => {
    if (!following && !awaits) return;
    let stop = false;
    const look = async () => {
      if (stop) return;
      // This page asks something itself, and hears of it by itself.
      if (!request.current) {
        const res = await fetch(endpoint, { cache: "no-store" }).catch(
          () => undefined,
        );
        const saved: Partial<AssistantResult> | undefined = res?.ok
          ? await res.json().catch(() => undefined)
          : undefined;
        if (stop) return;
        if (res?.status === 401) return expired();
        if (saved && !request.current) received.current(saved);
      }
      setTimeout(look, 1000);
    };
    void look();
    return () => {
      stop = true;
    };
  }, [following, awaits]);
  useEffect(() => {
    if (!asking || restoring) return;
    asked();
    // It waits in the field while something else is not finished.
    if (pending || reviewing || unknown) setText((draft) => draft || asking);
    else void send(asking);
  }, [asking, restoring]);
  useEffect(() => {
    mounted.current = true;
    void recover();
    return () => {
      mounted.current = false;
      // The server goes on with the answer.
      request.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [lines, pending, plan, error, open]);
  // New steps must not pull someone away from an earlier message.
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && log.current)
      log.current.scrollTop = log.current.scrollHeight;
  }, [steps]);
  // What Assistant needs comes first, also below a long conversation.
  useEffect(() => {
    if (open && asksNow)
      log.current?.querySelector(".paAsking")?.scrollIntoView({
        block: "start",
      });
  }, [open, asksNow, restoring]);

  function post(body: object) {
    return {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
    };
  }
  async function recover(stopped?: string) {
    const controller = new AbortController();
    request.current = controller;
    restore(true);
    try {
      const response = await fetch(endpoint + (stopped ? "/stop" : ""), {
        ...(stopped ? post({ turn: stopped }) : {}),
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 401) {
        if (mounted.current) expired();
        return;
      }
      if (!response.ok) throw Error();
      const saved: Partial<AssistantResult> = await response.json();
      if (!mounted.current || request.current !== controller) return;
      if (space) setContinuations(saved.continuations ?? []);
      const previous = saved.preview;
      setThread(saved.thread);
      setOffers(saved.offers ?? []);
      setUnknown(false);
      // Keep local notes unless another conversation took over.
      const history = saved.history ?? [];
      if (history.length && saved.thread !== thread)
        setLines(
          history.flatMap(({ message, reply, images }): Line[] => [
            ...(message || images?.length
              ? [{ from: "you", text: message, images } as const]
              : []),
            { from: "assistant", text: reply },
          ]),
        );
      if (stopped && (!previous || previous.id === plan?.id)) {
        setLines((all) => [...all, { from: "note", text: "Stopped." }]);
        returnMessage();
      }
      if (previous?.repo === repo && typeof previous.id === "string") {
        setPlan({ ...previous, runs: preparedRuns(previous.id) });
        if (previous.id !== plan?.id)
          setLines((old) => [
            ...old,
            {
              from: "note",
              text: stopped
                ? "The request finished before it could be stopped. Look at the updated suggestion."
                : "Your previous suggestion is still here.",
            },
          ]);
      } else {
        setPlan(undefined);
      }
      setAwaits(!!saved.awaits);
      if (stopped) return;
      if (saved.working) attach(saved.working);
      else if (saved.failed) {
        message.current = saved.failed.message;
        sentImages.current = saved.failed.images ?? [];
        returnMessage();
        setError(saved.failed.error);
      }
    } catch {
      if (!controller.signal.aborted && mounted.current) {
        if (stopped) returnMessage();
        setUnknown(!thread);
        setError(
          "Could not check the pending suggestion. Reopen this project to reconnect.",
        );
      }
    } finally {
      if (mounted.current && request.current === controller) {
        request.current = undefined;
        restore(false);
      }
    }
  }
  /** Shows an answer in progress that this page did not ask for. */
  function attach(working: NonNullable<AssistantResult["working"]>) {
    turn.current = working.turn;
    message.current = working.message;
    sentImages.current = working.images ?? [];
    setSettled(tried?.id);
    if (working.message || working.images?.length)
      setLines((all) => [
        ...all,
        { from: "you", text: working.message, images: working.images },
      ]);
    else setOpening(true);
    setPending(true);
    setFollowing(true);
  }
  /** What the server says about an answer that this page has no request for. */
  function receive(saved: Partial<AssistantResult>) {
    setAwaits(!!saved.awaits);
    if (saved.working) {
      if (saved.working.turn !== turn.current) attach(saved.working);
      return;
    }
    const last = saved.history?.at(-1);
    if (!following) {
      // It can begin and end between two looks.
      if (saved.thread !== thread || saved.awaits) return;
      const known = lines.filter((line) => line.from === "assistant").at(-1);
      if (!last || known?.text === last.reply) return;
      setLines((all) => [
        ...all,
        { from: "you", text: last.message, images: last.images },
      ]);
    }
    setFollowing(false);
    setPending(false);
    setOpening(false);
    turn.current = undefined;
    setThread(saved.thread);
    if (following && (saved.failed || last?.message !== message.current)) {
      if (message.current || sentImages.current.length)
        setLines((all) => all.slice(0, -1));
      returnMessage();
      setError(
        saved.failed?.error ?? "The answer did not arrive. Send it again.",
      );
      return;
    }
    if (last)
      setLines((all) => [...all, { from: "assistant", text: last.reply }]);
    setOffers(saved.offers ?? []);
    if (saved.preview?.repo === repo)
      setPlan({ ...saved.preview, runs: preparedRuns(saved.preview.id) });
  }
  // It looks at the page as it is now, not as it was when the wait began.
  received.current = receive;
  // The server does not keep the message of a stopped request.
  function returnMessage() {
    setText((draft) => draft || message.current);
    // Keep a new draft as well as the images from the interrupted message.
    const restored = sentImages.current;
    sentImages.current = [];
    if (restored.length) setImages([...restored, ...imageDraft.current]);
  }
  function pasteImages(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file);
    if (!files.length) return;
    event.preventDefault();
    const generation = imageGeneration.current;
    if (files.length + imageDraft.current.length > MAX_IMAGES) {
      setImageError("Attach at most 4 images per message.");
      return;
    }
    setImageError("");
    setReadingImages(++imageReads.current);
    void Promise.all(files.map(readImage))
      .then((added) => {
        if (!mounted.current || generation !== imageGeneration.current) return;
        const next = [...imageDraft.current, ...added];
        const error = imageLimit(next);
        if (error) setImageError(error);
        else setImages(next);
      })
      .catch((error: unknown) => {
        if (mounted.current && generation === imageGeneration.current)
          setImageError(
            error instanceof Error
              ? error.message
              : "The image could not be read. Copy it again.",
          );
      })
      .finally(() => {
        if (mounted.current && generation === imageGeneration.current)
          setReadingImages(--imageReads.current);
      });
  }
  /** Sends a message, or lets the agent begin without one. */
  async function send(sending?: string, begin = false) {
    const attachments =
      sending === undefined && !begin ? imageDraft.current : [];
    sending ??= text.trim();
    if (
      !(sending || attachments.length) !== begin ||
      restoring ||
      unknown ||
      pending ||
      reviewing ||
      imageReads.current
    )
      return;
    const limit = imageLimit(attachments);
    if (limit) {
      setImageError(limit);
      return;
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    message.current = sending;
    sentImages.current = attachments;
    const about = preparedRun(sending);
    if (sending === text.trim()) setText("");
    if (attachments.length) setImages([]);
    setImageError("");
    setError("");
    setPending(true);
    setOpening(begin);
    setSettled(tried?.id);
    if (!begin) {
      setLines((all) => [
        ...all,
        { from: "you", text: sending, images: attachments },
      ]);
      show();
    }
    turn.current = crypto.randomUUID();
    let conflict = false;
    let failure = "";
    let lost = false;
    let result: AssistantResult | undefined;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: sending,
          images: attachments.length ? attachments : undefined,
          zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          start: begin || undefined,
          turn: turn.current,
          thread,
          prior: plan?.id,
          focus:
            !about && focus && "step" in focus
              ? { step: focus.step, version: focus.version }
              : undefined,
          run:
            about ??
            (focus && "run" in focus
              ? focus.run
              : focus && "problem" in focus
                ? (focus.of ?? undefined)
                : undefined),
          problem:
            !about && focus && "problem" in focus ? focus.problem : undefined,
          agent: !about && focus && "agent" in focus ? focus.agent : undefined,
        }),
        signal: controller.signal,
      });
      const body: unknown = await res.json().catch(() => undefined);
      const data = (body && typeof body === "object" ? body : {}) as Partial<
        AssistantResult & { error: string }
      >;
      if (res.status === 401 && !controller.signal.aborted && mounted.current)
        expired();
      conflict = res.status === 409;
      if (!res.ok)
        failure =
          typeof data.error === "string" && data.error
            ? data.error
            : res.status === 401
              ? "Sign in again to continue."
              : "The assistant is unavailable. Try again.";
      else if (
        typeof data.reply !== "string" ||
        typeof data.thread !== "string"
      )
        failure = "The assistant sent an unreadable answer. Try again.";
      else result = data as AssistantResult;
    } catch {
      lost = true;
    }
    if (
      controller.signal.aborted ||
      request.current !== controller ||
      !mounted.current
    )
      return;
    request.current = undefined;
    // Only the connection ended. The server may still have the message.
    if (lost) return setFollowing(true);
    setPending(false);
    setOpening(false);
    turn.current = undefined;
    if (!result) {
      if (!begin) setLines((all) => all.slice(0, -1));
      returnMessage();
      setError(failure);
      if (conflict) {
        clear();
        void recover();
      }
      field.current?.focus();
      return;
    }
    setThread(result.thread);
    setOffers(result.offers ?? []);
    setLines((all) => [...all, { from: "assistant", text: result.reply }]);
    const next = result.preview;
    if (next && typeof next === "object") {
      if (next.repo === repo && typeof next.id === "string") {
        setPlan({
          ...next,
          // A later message refines the same plan.
          runs: [...(plan?.runs ?? []), ...(about ? [about] : [])],
        });
        // An answer to a closed panel must not change the page.
        if (!closed.current && !draft && workflowDraft(next)) showDraft(false);
      } else setError("A suggestion for another project was ignored.");
    }
    field.current?.focus();
  }
  function stop() {
    request.current?.abort();
    request.current = undefined;
    setPending(false);
    setOpening(false);
    setFollowing(false);
    const stopped = turn.current;
    turn.current = undefined;
    void recover(stopped);
  }
  async function reset(newChat: boolean) {
    if ((pending && !newChat) || reviewing || restoring) return;
    if (
      newChat &&
      plan &&
      !confirm(
        "Discard the unsaved plan and start a new chat? Applied changes will stay.",
      )
    )
      return;
    const running = turn.current;
    turn.current = undefined;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(false);
    setOpening(false);
    setFollowing(false);
    restore(true);
    setError("");
    try {
      let current = { thread, plan };
      if (running) {
        // The request may have begun the conversation or changed the plan.
        const response = await fetch(endpoint + "/stop", {
          ...post({ turn: running }),
          signal: controller.signal,
        });
        if (!mounted.current || request.current !== controller) return;
        if (response.status === 401) return expired();
        if (!response.ok) throw Error();
        const saved: Partial<AssistantResult> = await response.json();
        if (!mounted.current || request.current !== controller) return;
        current = { thread: saved.thread, plan: saved.preview ?? undefined };
      }
      const updates: [string, object][] = [];
      if (current.plan)
        updates.push([
          "/api/v1/changes/discard",
          { repo, id: current.plan.id },
        ]);
      if (newChat && current.thread)
        updates.push([endpoint + "/stop", { thread: current.thread }]);
      for (const [url, body] of updates) {
        const response = await fetch(url, {
          ...post(body),
          signal: controller.signal,
        });
        if (!mounted.current || request.current !== controller) return;
        if (response.status === 401) return expired();
        if (!response.ok) throw Error();
      }
      setPlan(undefined);
      setOffers([]);
      if (newChat) setAwaits(false);
      clear();
      if (newChat) {
        setThread(undefined);
        setLines([]);
        setText("");
        imageGeneration.current++;
        imageReads.current = 0;
        setReadingImages(0);
        setImages([]);
        setImageError("");
        sentImages.current = [];
      } else if (plan) {
        setLines((all) => [
          ...all,
          { from: "note", text: summary(plan) + " · Discarded" },
        ]);
      }
    } catch {
      if (controller.signal.aborted || !mounted.current) return;
      clear();
      setError(
        newChat
          ? "Could not start a new chat. Check this conversation and try again."
          : "Could not discard the plan. Try again.",
      );
      void recover(running);
    } finally {
      if (mounted.current && request.current === controller) {
        request.current = undefined;
        restore(false);
      }
    }
  }
  function save(current: AssistantPlan) {
    setReviewing(true);
    apply(
      current,
      (status) => {
        if (!mounted.current) return;
        if (setsRuntime(current) || has("outside", current)) setAwaits(true);
        applied();
        setReviewing(false);
        setOffers([]);
        if (
          space &&
          status?.createdProject &&
          status.createdProject === current.target
        ) {
          created(status.createdProject, status.notice);
          return;
        }
        const next = status?.next;
        const valid = next?.repo === repo && typeof next.id === "string";
        setPlan((now) =>
          now === current
            ? valid
              ? { ...next, repo, runs: current.runs }
              : undefined
            : now,
        );
        setError(
          next && !valid
            ? "A suggestion for another project was ignored."
            : (status?.notice ?? ""),
        );
        setLines((all) => [
          ...all,
          { from: "note", text: summary(current) + " · Applied" },
        ]);
      },
      (problem = "") => {
        if (!mounted.current) return;
        setReviewing(false);
        setError(problem);
      },
      (reason) => {
        if (!mounted.current) return;
        setReviewing(false);
        setError(reason);
        clear();
        void recover();
      },
    );
  }
  /** The line stays on the page, so the keyboard stays with it. */
  function shut() {
    close();
    if (docked) toggle.current?.focus();
  }
  const said = lines.filter((line) => line.from !== "note").length;
  // Both are in the conversation, or on the line while it is closed.
  const working = pending && (
    <p className="paNote paWorking" role="status">
      Working…
      <Dots />
      <span className="paLong">This can take a while.</span>
    </p>
  );
  // There is always something to press, also when the agent offered nothing.
  const answers =
    offers.length > 0 || plan || testing || lastHelp?.state === "running"
      ? offers
      : ["Do what you recommend", "Show me what I can choose from"];
  const offered =
    answers.length > 0 &&
    !pending &&
    !restoring &&
    lines.at(-1)?.from === "assistant";
  const trouble = error && <p role="alert">{error}</p>;
  const test = testing ? (
    <p className="paNote" role="status">
      Testing the new settings: {tried.detail}…
    </p>
  ) : (
    tried?.suggested &&
    tried.state === "failed" &&
    tried.id !== settled &&
    !pending &&
    !restoring && (
      <div className="paOffers" role="group" aria-label="Failed test">
        <p role="alert">{failedTest(tried)}</p>
        {curable ? (
          outside
        ) : (
          <button
            disabled={reviewing || unknown}
            onClick={() => void send(FAILED)}
          >
            Let Assistant solve it
          </button>
        )}
      </div>
    )
  );
  const decide = (plan: AssistantPlan, whole = false) => (
    <div
      className="paPlan"
      role="group"
      aria-label={whole ? "Suggested settings" : "Proposed plan"}
    >
      <div className="paWhat">
        {begins && (
          <p className="paReady">
            <b>Your workflow is ready.</b> Look through it on the map and save
            it to start.
          </p>
        )}
        <PlanSummary
          key={plan.id}
          plan={plan}
          content={content}
          onMap={onWorkflow}
          whole={whole}
        />
      </div>
      <div className="paDecide">
        {(!onMap || onWorkflow) && (
          <button
            className="primary"
            disabled={reviewing}
            // What follows takes the place of this button, so the second
            // click of a double click lands on it.
            onClick={(e) => {
              if (e.detail < 2) save(plan);
            }}
          >
            {action(plan)}
          </button>
        )}
        {draft && (open || !onWorkflow) && (
          <button
            className={onMap && !onWorkflow ? "primary" : undefined}
            disabled={reviewing}
            onClick={() => showDraft(true)}
          >
            {onWorkflow ? "View draft" : "Show on Workflow"}
          </button>
        )}
        <button disabled={reviewing} onClick={() => reset(false)}>
          {approvalOf(plan).length > 1 || (plan.groups?.length ?? 0) > 1
            ? "Discard plan"
            : "Discard"}
        </button>
      </div>
    </div>
  );
  return (
    <section
      ref={dock}
      hidden={hidden}
      className="assistant"
      aria-label={space ? "Workspace assistant" : "Assistant for " + repo}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          !open ||
          talking ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        shut();
      }}
    >
      <div
        id={talk}
        className={"paTalk" + (tall ? " paTall" : "")}
        hidden={!open}
      >
        {!alone && (
          <div className="paHead">
            <h2>Assistant</h2>
            <select
              aria-label="Assistant scope"
              value={repo}
              title={space ? "Workspace" : repo}
              disabled={reviewing}
              onChange={(event) => choose(event.target.value)}
            >
              <option value={WORKSPACE}>Workspace</option>
              {targets.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <button
              className="paNew"
              disabled={
                reviewing ||
                restoring ||
                (!pending &&
                  !thread &&
                  !plan &&
                  !lines.length &&
                  !text &&
                  !focus)
              }
              title={pending ? "Stop and start a new chat" : undefined}
              onClick={() => reset(true)}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
              New chat
            </button>
            <button
              aria-label={tall ? "Shrink conversation" : "Enlarge conversation"}
              title={tall ? "Shrink conversation" : "Enlarge conversation"}
              onClick={() => setTall(!tall)}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path
                  d={
                    tall
                      ? "M19 5l-6 6M13 6v5h5M5 19l6-6M6 13h5v5"
                      : "M13 11l6-6M14 5h5v5M11 13l-6 6M5 14v5h5"
                  }
                />
              </svg>
            </button>
            <button aria-label="Close assistant" onClick={shut}>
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
          </div>
        )}
        <div
          className="paLog"
          ref={log}
          role="log"
          aria-label="Conversation"
          tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {space &&
            continuations.map((item) => (
              <div key={item.repo} className="paResume">
                <small>
                  {item.count} {item.count === 1 ? "change" : "changes"} waiting
                  for review
                </small>
                <button
                  type="button"
                  disabled={pending || reviewing}
                  onClick={() => choose(item.repo)}
                >
                  Continue in {item.repo}
                </button>
              </div>
            ))}
          {thread && !lines.length && !begins && (
            <p className="paNote">Continuing your recent chat in this scope.</p>
          )}
          {blocked && (
            <div className="paOpening">
              <h1>One more step before the agent can begin</h1>
              {help}
              <p>It then gets to know {name} by itself.</p>
            </div>
          )}
          {opening && (
            <div className="paOpening">
              {alone && <h1>Getting to know {name}</h1>}
              <p>
                The agent looks at the code and the pull requests first. Then it
                suggests how to begin.
              </p>
            </div>
          )}
          {!lines.length &&
            !repairs.length &&
            !looks.length &&
            !opening &&
            !blocked &&
            (!begins || (began && !error)) && (
              <p className="paHint">
                {focus
                  ? words(focus).hint
                  : space
                    ? "Describe a project, its agents and when the workflow should run. Review the whole plan before saving."
                    : "Describe when the workflow should start and what each step should do. You can refine a suggestion before applying it."}
              </p>
            )}
          {lines.map((line, n) =>
            line.from === "note" ? (
              <p key={n} className="paNote">
                {line.text}
              </p>
            ) : (
              <div key={n} className={"paLine pa-" + line.from}>
                <h3>{line.from === "you" ? "You" : "Assistant"}</h3>
                {line.from === "you" ? (
                  <>
                    {line.text && <p>{line.text}</p>}
                    <AssistantImages images={line.images} />
                  </>
                ) : (
                  <Markdown text={line.text} />
                )}
              </div>
            ),
          )}
          <RepairTalk
            runs={repairs}
            busy={busy || !!testing}
            provide={provide}
            stop={stopOutside}
            dismiss={readRepair}
            done={(text) => setLines((all) => [...all, { from: "note", text }])}
          />
          <LookTalk
            looks={looks}
            runs={runs}
            busy={busy || pending || reviewing || restoring || unknown}
            prepare={(look) => void send(preparing(look.run))}
            prepared={
              plan && {
                runs: plan.runs ?? [],
                // A draft is looked at on the map before it is saved.
                label:
                  onMap && !onWorkflow
                    ? "Show on Workflow"
                    : draft
                      ? "Save change"
                      : action(plan),
                accept: () =>
                  onMap && !onWorkflow ? showDraft(true) : save(plan),
              }
            }
            dismiss={dismiss}
            proceed={space ? choose : undefined}
            done={(text) => setLines((all) => [...all, { from: "note", text }])}
          />
          {!(curable && test) && outside}
          {pending && steps.length > 0 && (
            <div
              className="paSteps"
              role="group"
              aria-label="Assistant activity"
              aria-live="off"
            >
              <Steps entries={steps} active />
            </div>
          )}
          {open && working}
          {offered && (
            <div
              className="paOffers"
              role="group"
              aria-label={plan ? "Optional changes" : "Suggested answers"}
            >
              {/* The plan below is complete without them. */}
              {plan && <p className="paNote">You can change it first:</p>}
              {answers.map((offer) => (
                <button
                  key={offer}
                  disabled={reviewing || unknown}
                  onClick={() => void send(offer)}
                >
                  {offer}
                </button>
              ))}
              {/* Nobody has to take one of them. */}
              {!plan && (
                <button
                  className="paOwn"
                  onClick={() => field.current?.focus()}
                >
                  Write my own answer
                </button>
              )}
            </div>
          )}
          {open && test}
          {open && trouble}
          {alone && opening && <button onClick={stop}>Stop</button>}
          {begins &&
            began &&
            !blocked &&
            !spoken &&
            !pending &&
            !restoring &&
            !unknown &&
            !plan && (
              <button onClick={() => void send("", true)}>
                Let the agent begin
              </button>
            )}
          {error && !pending && !blocked && help}
          {/* Nobody is locked in when the agent cannot work here. */}
          {alone && (error || blocked) && !pending && (
            <button onClick={leave}>Continue without the agent</button>
          )}
        </div>
      </div>
      {!open &&
        (working ||
          trouble ||
          (test && !onRuntime) ||
          repairs.length > 0 ||
          looks.length > 0) && (
          <div className="paState">
            <RepairState runs={repairs} show={show} />
            <LookState looks={looks} show={show} />
            {working}
            {!onRuntime && test}
            {trouble}
          </div>
        )}
      {plan && !pending && !restoring && (
        <>
          {/* The page shows it as well, but the open conversation covers it. */}
          {(open || !runtime) && decide(plan)}
          {runtime &&
            setsRuntime(plan) &&
            createPortal(decide(plan, true), runtime)}
        </>
      )}
      {!(alone && (opening || blocked)) && (
        <>
          <form
            className="paForm"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <AssistantImages
              images={images}
              remove={(index) => {
                setImages(imageDraft.current.filter((_, n) => n !== index));
                setImageError("");
                field.current?.focus();
              }}
            />
            {readingImages > 0 && (
              <p className="paNote" role="status">
                Reading images…
              </p>
            )}
            {imageError && <p role="alert">{imageError}</p>}
            {focus && (
              <div className="paFocus" role="group" aria-label="Local context">
                <span className="paAbout">Asking about</span>
                <small title={focus.name}>
                  {"run" in focus ? (
                    <>
                      Run #{focus.run} · {focus.name}
                    </>
                  ) : "problem" in focus ? (
                    focus.name
                  ) : "agent" in focus ? (
                    <>Agent · {focus.name}</>
                  ) : (
                    <>
                      Step · {focus.name} ·{" "}
                      {draft ? "Draft" : "v" + focus.version}
                      {focus.trigger && <span>{focus.trigger}</span>}
                    </>
                  )}
                </small>
                <button
                  type="button"
                  aria-label={words(focus).clear}
                  title={
                    "step" in focus
                      ? "Ask about the whole workflow instead"
                      : words(focus).clear
                  }
                  disabled={pending || reviewing}
                  onClick={() => {
                    clear(true);
                    field.current?.focus();
                  }}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  >
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
            )}
            <div className="paRow">
              {docked && !talking && (
                <button
                  ref={toggle}
                  type="button"
                  className={
                    "paToggle" +
                    (moves
                      ? " paAtWork"
                      : asksNow || repairs.some(repaired)
                        ? " paAsks"
                        : "")
                  }
                  title={
                    moves
                      ? "Assistant is working"
                      : asks.length
                        ? "Assistant needs you"
                        : suggested.length
                          ? "Assistant has a suggestion"
                          : repairs.some(repaired)
                            ? "Assistant repaired a problem"
                            : undefined
                  }
                  aria-label="Conversation"
                  aria-expanded={open}
                  aria-controls={talk}
                  onClick={() => (open ? shut() : show())}
                >
                  <AssistantIcon />
                  <span>Conversation</span>
                  {moves ? <Dots /> : said > 0 && <small>{said}</small>}
                </button>
              )}
              <div className="paBox">
                <textarea
                  ref={field}
                  aria-label="Message"
                  title="Write a message or paste an image"
                  disabled={restoring}
                  placeholder={
                    offered && !plan && offers.length > 0
                      ? "Write your own answer…"
                      : focus && !("step" in focus)
                        ? words(focus).write
                        : draft
                          ? "Refine the suggested workflow…"
                          : focus
                            ? words(focus).write
                            : !docked || begins
                              ? "Message"
                              : !onMapPage
                                ? space
                                  ? "Ask about your projects, or describe a change…"
                                  : "Ask about " +
                                    name +
                                    ", or describe a change…"
                                : space
                                  ? "Describe a project and its workflow…"
                                  : "Tell Assistant what this workflow should do…"
                  }
                  rows={1}
                  maxLength={4000}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onPaste={pasteImages}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !text.includes("\n") &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                {pending ? (
                  <button
                    type="button"
                    // Stop takes the place of Send, so the second click of a
                    // double click on Send lands here.
                    onClick={(e) => {
                      if (e.detail < 2) stop();
                    }}
                  >
                    Stop
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={
                      (!text.trim() && !images.length) ||
                      readingImages > 0 ||
                      reviewing ||
                      restoring ||
                      unknown
                    }
                  >
                    Send
                  </button>
                )}
              </div>
            </div>
          </form>
          {!alone && model}
        </>
      )}
    </section>
  );
}
