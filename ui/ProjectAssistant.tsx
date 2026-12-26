import { useEffect, useId, useRef, useState } from "react";
import "./project-assistant.css";
import type { ModelSource } from "./ModelChoice";

import type { Applied, Preview } from "./Shared";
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
};
type Line = { from: "you" | "assistant" | "note"; text: string };

function describe({ change, impact }: AssistantPlan): string {
  if (change.kind === "createProject") return "Create project · " + change.name;
  if (change.kind === "workflow") {
    const labels = impact.projects[0]?.steps ?? [];
    if (!change.version)
      return (
        "New workflow · " +
        change.flow.steps.length +
        (change.flow.steps.length === 1 ? " step" : " steps")
      );
    const step = change.flow.steps.find((s) => s.name === labels[0]);
    if (labels.length === 1 && step?.agent === "wait")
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
      case "draftAccess":
        return "Draft permissions";
      case "automation":
        return (
          "Monitoring " +
          (op.watch ? "on" : "off") +
          " · Publication " +
          (op.publish ? "on" : "off")
        );
      case "setupRunner":
        return "Runner setup";
      case "runnerLimit":
        return "Concurrent jobs · " + op.max;
      case "assignment":
        return "Read-only task · PR #" + op.number;
      case "stepTrial":
        return "Step trial · PR #" + op.number;
      case "cancelRun":
        return "Cancel run #" + op.id;
      case "retryRun":
        return "Retry run #" + op.id;
    }
  }
  return (change.kind === "agent" ? "Agent · " : "Saved step · ") + change.name;
}

/**
 * Chat panel for one project. It only proposes: a suggested change is handed
 * to `preview`, and the parent shows, confirms and applies it. Mount with
 * `key={repo}` so switching projects drops the thread and any open request.
 */
export function ProjectAssistant({
  repo,
  source,
  close,
  preview,
  applied,
  focus,
  clear,
  hidden,
  discard,
  expired,
  changed,
  targets,
  choose,
  created,
  onWorkflow,
  showDraft,
}: {
  repo: string;
  source: ModelSource;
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
  discard: (plan: Preview, done: () => void) => void;
  expired: () => void;
  changed: (plan?: AssistantPlan) => void;
  targets: string[];
  choose: (target: string) => void;
  created: (name: string, notice?: string) => void;
  onWorkflow: boolean;
  showDraft: () => void;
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
  const thread = useRef<string | undefined>(undefined);
  const request = useRef<AbortController | undefined>(undefined);
  const space = repo === WORKSPACE;
  const endpoint = space
    ? "/api/v1/assistant"
    : "/api/v1/projects/" +
      repo.split("/").map(encodeURIComponent).join("/") +
      "/assistant";
  const [restoring, restore] = useState(true);
  const turn = useRef<string | undefined>(undefined);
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
        void fetch(endpoint + "/stop", stopRequest(turn.current)).catch(
          () => {},
        );
    };
  }, []);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [lines, pending, plan, error]);

  function stopRequest(id: string) {
    return {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turn: id }),
      keepalive: true,
    };
  }
  async function recover(stopped?: string) {
    const controller = new AbortController();
    request.current = controller;
    restore(true);
    try {
      const response = await fetch(endpoint + (stopped ? "/stop" : ""), {
        ...(stopped ? stopRequest(stopped) : {}),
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
      thread.current = saved.thread;
      if (stopped && (!previous || previous.id === plan?.id))
        setLines((all) => [...all, { from: "note", text: "Stopped." }]);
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
      if (!controller.signal.aborted && mounted.current)
        setError(
          "Could not check the pending suggestion. Reopen this project to reconnect.",
        );
    } finally {
      if (mounted.current && request.current === controller) {
        request.current = undefined;
        restore(false);
      }
    }
  }
  async function send() {
    const message = text.trim();
    if (!message || restoring || pending || reviewing || !source.ready) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setText("");
    setError("");
    setPending(true);
    setLines((all) => [...all, { from: "you", text: message }]);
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
          message,
          personal: source.personal,
          turn: turn.current,
          thread: thread.current,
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
      setText((draft) => draft || message);
      setError(failure);
      if (conflict) {
        clear();
        void recover();
      }
      field.current?.focus();
      return;
    }
    thread.current = result.thread;
    setLines((all) => [...all, { from: "assistant", text: result.reply }]);
    const next = result.preview;
    if (next && typeof next === "object") {
      if (next.repo === repo && typeof next.id === "string") setPlan(next);
      else setError("A suggestion for another project was ignored.");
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
          current.change.kind === "createProject" &&
          status?.createdProject === current.change.name
        ) {
          created(current.change.name, status.notice);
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
          { from: "note", text: describe(current) + " · Applied" },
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
          aria-label="Close assistant"
          onClick={() => {
            if (pending) stop();
            close();
          }}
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
      </div>
      <div
        className="paLog"
        ref={log}
        role="log"
        aria-label="Conversation"
        tabIndex={0}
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
        {!lines.length && (
          <p className="paHint">
            {space
              ? "Ask about the workspace, add a project or define a shared agent. Select a project to discuss its workflow."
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
              <p>{line.text}</p>
            </div>
          ),
        )}
        {pending && (
          <p className="paNote" role="status">
            Working…
          </p>
        )}
        {plan && !pending && !restoring && (
          <div className="paPlan">
            <small>
              {plan.change.kind === "workflow"
                ? "Unsaved workflow · " +
                  plan.change.flow.steps.length +
                  (plan.change.flow.steps.length === 1 ? " step" : " steps")
                : describe(plan)}
            </small>
            {plan.change.kind === "workflow" && (
              <span className="paNames">
                {plan.change.flow.steps
                  .slice(0, 4)
                  .map((s) => s.name)
                  .join(" · ")}
                {plan.change.flow.steps.length > 4 &&
                  " · +" + (plan.change.flow.steps.length - 4)}
              </span>
            )}
            {(plan.total ?? 0) > 1 && (
              <small>
                Change {(plan.total ?? 1) - (plan.later?.length ?? 0)} of{" "}
                {plan.total}
                {!!plan.later?.length && " · Next · " + plan.later.join(" → ")}
              </small>
            )}
            <button
              className="primary"
              disabled={reviewing}
              onClick={() => review(plan)}
            >
              Review change
            </button>
            {plan.change.kind === "workflow" && (
              <button
                className={onWorkflow ? "paShowDraft" : undefined}
                disabled={reviewing}
                onClick={showDraft}
              >
                {onWorkflow ? "View draft" : "Show on Workflow"}
              </button>
            )}
            <button
              disabled={reviewing}
              title={
                plan.total && plan.total > 1
                  ? "Earlier changes will remain applied."
                  : undefined
              }
              onClick={() =>
                discard(plan, () => {
                  if (!mounted.current) return;
                  setPlan(undefined);
                  clear();
                  setError("");
                  setLines((all) => [
                    ...all,
                    { from: "note", text: describe(plan) + " · Discarded" },
                  ]);
                  field.current?.focus();
                })
              }
            >
              {plan.later?.length ? "Discard remaining" : "Discard"}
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
                  Step · {focus.name} ·{" "}
                  {plan?.change.kind === "workflow"
                    ? "Draft"
                    : "v" + focus.version}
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
        {source.field(pending || reviewing || restoring)}
        <textarea
          ref={field}
          aria-label="Message"
          disabled={restoring}
          aria-describedby={sent}
          placeholder={
            focus && "run" in focus
              ? "Discuss run #" + focus.run + "…"
              : plan?.change.kind === "workflow"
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
          <p id={sent}>
            {source.personal
              ? "MergeYard sends only your message and fixed instructions to this program. Omit secrets."
              : "Your provider sees only your message. Omit secrets."}
          </p>
          {pending ? (
            <button type="button" onClick={stop}>
              Stop
            </button>
          ) : (
            <button
              className="primary"
              disabled={!text.trim() || reviewing || restoring || !source.ready}
            >
              Send
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
