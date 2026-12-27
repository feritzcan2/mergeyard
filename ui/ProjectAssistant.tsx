import { Steps, useEntries } from "./Activity";
import { Markdown } from "./Markdown";
import { useEffect, useId, useRef, useState } from "react";
import "./project-assistant.css";
import { slackLabel } from "./AssistantSummary";

import {
  SeparateApprovals,
  subflowLabel,
  workflowDraft,
  type Applied,
  type ChangeDetail,
  type Preview,
} from "./Shared";
export const WORKSPACE = "@workspace";
export type AssistantPlan = Preview & { repo: string };
export type Selection = { repo: string; name: string } & (
  { step: string; version: number; trigger?: string } | { run: number }
);
type Continuation = { repo: string; count: number };
export type AssistantResult = {
  continuations?: Continuation[];
  reply: string;
  thread: string;
  preview?: AssistantPlan;
  history?: { message: string; reply: string }[];
};
type Line = { from: "you" | "assistant" | "note"; text: string };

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
      case "automation":
        return "Automation " + (op.watch ? "on" : "off");
      case "assignment":
        return "Read-only task · PR #" + op.number;
      case "stepTrial":
        return "Step trial · PR #" + op.number;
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
  const count = plan.groups?.[0]?.items.length ?? 1;
  return count > 1 ? count + " changes" : describe(plan);
}

function PlanSummary({ plan }: { plan: AssistantPlan }) {
  const groups = plan.groups ?? [];
  const first = groups[0];
  const items = first?.items ?? [plan];
  return (
    <>
      {items.length > 1 && <h3>Save {items.length} changes together</h3>}
      {first?.reason && <strong className="paReason">{first.reason}</strong>}
      <ul>
        {items.map((item, index) => {
          if (
            (item.change.kind !== "workflow" &&
              item.change.kind !== "subflow") ||
            !item.change.flow
          )
            return <li key={index}>{describe(item)}</li>;
          const { steps } = item.change.flow;
          return (
            <li key={index}>
              <span>
                {item.change.kind === "subflow"
                  ? describe(item)
                  : "Unsaved workflow"}{" "}
                · {steps.length} {steps.length === 1 ? "step" : "steps"}
              </span>
              <small>
                {steps
                  .slice(0, 4)
                  .map((s) => s.name)
                  .join(" · ")}
                {steps.length > 4 && " · +" + (steps.length - 4)}
              </small>
            </li>
          );
        })}
      </ul>
      <SeparateApprovals groups={groups} />
    </>
  );
}

// Mount by device and scope. Reviews always go through the parent dialog.
export function ProjectAssistant({
  repo,
  close,
  preview,
  applied,
  focus,
  clear,
  hidden,
  expired,
  changed,
  targets,
  choose,
  created,
  onWorkflow,
  showDraft,
  keep,
}: {
  repo: string;
  close: () => void;
  preview: (
    plan: Preview,
    applied: (status?: Applied | null) => void,
    cancelled: () => void,
    conflict: (reason: string) => void,
  ) => void;
  focus?: Selection;
  clear: () => void;
  hidden: boolean;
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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [plan, setPlan] = useState<AssistantPlan>();
  const [reviewing, setReviewing] = useState(false);
  useEffect(() => {
    changed(plan);
  }, [plan, changed]);
  const needed = pending || !!text;
  useEffect(() => {
    keep(needed);
  }, [needed, keep]);
  const [thread, setThread] = useState<string>();
  const draft = workflowDraft(plan);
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
  const closed = useRef(hidden);
  closed.current = hidden;
  const mounted = useRef(true);
  const log = useRef<HTMLDivElement>(null);
  const sent = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!hidden && !restoring) field.current?.focus();
  }, [hidden, focus, restoring]);
  useEffect(() => {
    mounted.current = true;
    void recover();
    return () => {
      mounted.current = false;
      request.current?.abort();
      if (turn.current)
        void fetch(endpoint + "/stop", post({ turn: turn.current })).catch(
          () => {},
        );
    };
  }, []);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [lines, pending, plan, error]);
  // New steps must not pull someone away from an earlier message.
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && log.current)
      log.current.scrollTop = log.current.scrollHeight;
  }, [steps]);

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
      setUnknown(false);
      // Keep local notes unless another conversation took over.
      const history = saved.history ?? [];
      if (history.length && saved.thread !== thread)
        setLines(
          history.flatMap(({ message, reply }): Line[] => [
            { from: "you", text: message },
            { from: "assistant", text: reply },
          ]),
        );
      if (stopped && (!previous || previous.id === plan?.id)) {
        setLines((all) => [...all, { from: "note", text: "Stopped." }]);
        returnMessage();
      }
      if (previous?.repo === repo && typeof previous.id === "string") {
        setPlan(previous);
        if (previous.id !== plan?.id)
          setLines((old) => [
            ...old,
            {
              from: "note",
              text: stopped
                ? "The request finished before it could be stopped. Review the updated suggestion."
                : "Your previous suggestion is ready to review.",
            },
          ]);
      } else {
        setPlan(undefined);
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
  // The server does not keep the message of a stopped request.
  function returnMessage() {
    setText((draft) => draft || message.current);
  }
  async function send() {
    const sending = text.trim();
    if (!sending || restoring || unknown || pending || reviewing) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    message.current = sending;
    setText("");
    setError("");
    setPending(true);
    setLines((all) => [...all, { from: "you", text: sending }]);
    turn.current = crypto.randomUUID();
    let conflict = false;
    let failure = "";
    let result: AssistantResult | undefined;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: sending,
          turn: turn.current,
          thread,
          prior: plan?.id,
          focus:
            focus && "step" in focus
              ? { step: focus.step, version: focus.version }
              : undefined,
          run: focus && "run" in focus ? focus.run : undefined,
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
      failure = "Could not reach the server. Try again.";
    }
    if (
      controller.signal.aborted ||
      request.current !== controller ||
      !mounted.current
    )
      return;
    request.current = undefined;
    setPending(false);
    turn.current = undefined;
    if (!result) {
      setLines((all) => all.slice(0, -1));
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
    setLines((all) => [...all, { from: "assistant", text: result.reply }]);
    const next = result.preview;
    if (next && typeof next === "object") {
      if (next.repo === repo && typeof next.id === "string") {
        setPlan(next);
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
    const stopped = turn.current;
    turn.current = undefined;
    void recover(stopped);
  }
  async function reset(newChat: boolean) {
    if (pending || reviewing || restoring) return;
    if (
      newChat &&
      plan &&
      !confirm(
        "Discard the unsaved plan and start a new chat? Applied changes will stay.",
      )
    )
      return;
    const controller = new AbortController();
    request.current = controller;
    restore(true);
    setError("");
    const updates: [string, object][] = [];
    if (plan) updates.push(["/api/v1/changes/discard", { repo, id: plan.id }]);
    if (newChat && thread) updates.push([endpoint + "/stop", { thread }]);
    try {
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
      clear();
      if (newChat) {
        setThread(undefined);
        setLines([]);
        setText("");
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
      void recover();
    } finally {
      if (mounted.current && request.current === controller) {
        request.current = undefined;
        restore(false);
      }
    }
  }
  function review(current: AssistantPlan) {
    setReviewing(true);
    preview(
      current,
      (status) => {
        if (!mounted.current) return;
        applied();
        setReviewing(false);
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
          now === current ? (valid ? { ...next, repo } : undefined) : now,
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
      () => {
        if (mounted.current) setReviewing(false);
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
  return (
    <section
      hidden={hidden}
      className="assistant"
      aria-label={space ? "Workspace assistant" : "Assistant for " + repo}
    >
      <div className="paHead">
        <div>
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
        </div>
        <button
          className="paNew"
          disabled={
            pending ||
            reviewing ||
            restoring ||
            (!thread && !plan && !lines.length && !text && !focus)
          }
          onClick={() => reset(true)}
        >
          New chat
        </button>
        <button aria-label="Close assistant" onClick={close}>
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
        {thread && !lines.length && (
          <p className="paNote">Continuing your recent chat in this scope.</p>
        )}
        {!lines.length && (
          <p className="paHint">
            {space
              ? "Describe a project, its agents and when the workflow should run. Review the whole plan before saving."
              : focus && "run" in focus
                ? "Ask about the recorded result, or request a retry or cancellation."
                : focus
                  ? "Describe what “" + focus.name + "” should do differently."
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
                <p>{line.text}</p>
              ) : (
                <Markdown text={line.text} />
              )}
            </div>
          ),
        )}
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
        {pending && (
          <p className="paNote" role="status">
            Working…
          </p>
        )}
        {plan && !pending && !restoring && (
          <div className="paPlan" role="group" aria-label="Proposed plan">
            <PlanSummary plan={plan} />
            <button
              className="primary"
              disabled={reviewing}
              onClick={() => review(plan)}
            >
              {(plan.groups?.[0]?.items.length ?? 1) > 1
                ? "Review plan"
                : "Review change"}
            </button>
            {draft && (
              <button
                className={onWorkflow ? "paShowDraft" : undefined}
                disabled={reviewing}
                onClick={() => showDraft(true)}
              >
                {onWorkflow ? "View draft" : "Show on Workflow"}
              </button>
            )}
            <button disabled={reviewing} onClick={() => reset(false)}>
              {(plan.groups?.length ?? 0) > 1 ? "Discard plan" : "Discard"}
            </button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
      <form
        className="paForm"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {focus && (
          <div className="paFocus" role="group" aria-label="Local context">
            <small title={focus.name}>
              {"run" in focus ? (
                <>
                  Run #{focus.run} · {focus.name}
                </>
              ) : (
                <>
                  Step · {focus.name} · {draft ? "Draft" : "v" + focus.version}
                  {focus.trigger && <span>{focus.trigger}</span>}
                </>
              )}
            </small>
            <button
              type="button"
              disabled={pending || reviewing}
              onClick={clear}
            >
              {"run" in focus ? "Clear run" : "Whole workflow"}
            </button>
          </div>
        )}
        <textarea
          ref={field}
          aria-label="Message"
          disabled={restoring}
          aria-describedby={sent}
          placeholder={
            focus && "run" in focus
              ? "Discuss run #" + focus.run + "…"
              : draft
                ? "Refine the suggested workflow…"
                : focus
                  ? "Discuss this step…"
                  : "Message"
          }
          rows={3}
          maxLength={4000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !text.includes("\n") &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="paSend">
          <details className="paContext">
            <summary id={sent}>
              Claude Code on the project’s computer receives your message,
              recent chat and relevant app data. Omit secrets.
            </summary>
            <p>
              MergeYard keeps the last 100 exchanges for this device and scope
              until 30 days pass without a new one. Up to six recent exchanges
              are shared. The assistant can read filtered details about your
              project, workflow, draft, selected step or run, and request
              related agents, saved steps, results and problems. New chat
              deletes the conversation for this scope.
            </p>
          </details>
          {pending ? (
            <button
              type="button"
              // Stop takes the place of Send, so the second click of a double
              // click on Send lands here.
              onClick={(e) => {
                if (e.detail < 2) stop();
              }}
            >
              Stop
            </button>
          ) : (
            <button
              className="primary"
              disabled={!text.trim() || reviewing || restoring || unknown}
            >
              Send
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
