import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { describeAgentModel } from "./model";
import type { Graph, Step } from "./Workflow";
import "./library-impact.css";
import "./workflow-trial.css";

type Props = {
  repo: string;
  version: number;
  graph: Graph;
  started: (id: number) => void;
};

const unsupported: Record<Step["type"], string> = {
  read: "",
  condition: "",
  parallel: "",
  approval: "",
  command: "",
  write: "",
  notify: "",
  wait: "uses a timer",
  deployment: "checks an external deployment",
  define: "starts from a Slack request",
};

/** Whether a step does something by itself that a trial can show. */
export const canTry = (type?: string | null) =>
  !["approval", "wait", "parallel", "define"].includes(type ?? "");

// Include possible outcomes and retries, but never a merge-only trigger.
export function trialPlan(graph: Graph) {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const jobs: Step[] = [];
  const problems: string[] = [];
  function visit(id?: string | null) {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const step = byId.get(id);
    if (!step) {
      problems.push("Missing step “" + id + "”.");
      return;
    }
    const reason = unsupported[step.type] ?? "is unavailable for trials";
    if (reason) problems.push("“" + step.name + "” " + reason + ".");
    else if (step.type === "command") jobs.push(step);
    else if (step.type === "read" || step.type === "write") {
      if (!step.actor || !step.identity)
        problems.push("“" + step.name + "” needs a saved agent.");
      else jobs.push(step);
    }
    step.branches?.forEach(visit);
    visit(step.join);
    visit(step.yes);
    visit(step.no);
    visit(step.retry?.target);
  }
  if (graph.entry) visit(graph.entry);
  else problems.push("This workflow has no pull request trigger.");
  return { byId, problems, jobs };
}

export function WorkflowTrial(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Try workflow
      </button>
      {open &&
        createPortal(
          <TrialDialog {...props} close={() => setOpen(false)} />,
          document.body,
        )}
    </>
  );
}

type OpenPull = { number: number; title: string; reason: string };

export function OpenPulls({
  repo,
  busy,
  choose,
}: {
  repo: string;
  busy: boolean;
  choose: (number: string) => void;
}) {
  const [list, setList] = useState<OpenPull[]>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      setList(undefined);
      setError("");
      try {
        const response = await fetch("/api/v1/projects/" + repo + "/pulls", {
          signal,
          cache: "no-store",
        });
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.pulls))
          throw Error(body.error || "Could not read open pull requests.");
        if (!signal.aborted) setList(body.pulls);
      } catch (err) {
        if (!signal.aborted) setError((err as Error).message);
      }
    }
    void read();
    return () => controller.abort();
  }, [repo, attempt]);
  return (
    <section className="wtOpen">
      <div className="wtProviders">
        <h3>Open pull requests</h3>
        <button
          type="button"
          disabled={busy || (!list && !error)}
          onClick={() => retry(attempt + 1)}
        >
          Refresh
        </button>
      </div>
      {error ? (
        <p role="status">{error} You can still enter a number.</p>
      ) : !list ? (
        <p role="status">Reading from GitHub…</p>
      ) : !list.length ? (
        <p>No open pull requests in {repo}.</p>
      ) : (
        <div className="wtPulls">
          {list.map((p) => (
            <button
              type="button"
              key={p.number}
              disabled={busy || !!p.reason}
              onClick={() => choose(String(p.number))}
            >
              <b>#{p.number}</b> {p.title}{" "}
              {p.reason && <small> · {p.reason}</small>}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function TrialDialog({
  repo,
  version,
  graph,
  started,
  close,
}: Props & { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const last = useRef<{ body: string; key: string } | null>(null);
  const { byId, problems, jobs } = trialPlan(graph);
  const [pr, setPr] = useState("");
  const [confirmed, confirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const valid = /^[1-9][0-9]{0,9}$/.test(pr) && Number(pr) <= 4294967295;
  const allowed = !problems.length && valid && confirmed && !busy;
  async function submit() {
    if (!allowed) return;
    setBusy(true);
    fail("");
    const payload = { repo, version, number: Number(pr) };
    // A lost response must not start another run on the next click.
    try {
      const body = JSON.stringify(payload);
      if (last.current?.body !== body)
        last.current = { body, key: crypto.randomUUID() };
      const response = await fetch("/api/v1/workflow-trials", {
        method: "POST",
        signal: AbortSignal.timeout(60000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, key: last.current.key }),
      });
      const reply = await response.json().catch(() => null);
      if (!response.ok) {
        confirm(false);
        fail(
          typeof reply?.error === "string"
            ? reply.error
            : response.status === 409
              ? "The workflow changed. Check the saved version."
              : response.status === 403
                ? "Administrator access is required."
                : "Could not start this trial. Check the pull request and connections.",
        );
        return;
      }
      if (!Number.isSafeInteger(reply?.id) || reply.id <= 0) throw Error();
      close();
      started(reply.id);
    } catch {
      fail(
        "Could not confirm the trial. Retry here to check the same request.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      className="changeDialog wfTrial"
      aria-label="Try workflow"
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <h2>Try workflow</h2>
      <p>
        {repo} · Saved v{version} · Pull request trigger
      </p>
      {problems.length ? (
        <>
          <h3>This workflow can’t run as a trial</h3>
          <ul>
            {problems.map((problem, i) => (
              <li key={i}>{problem}</li>
            ))}
          </ul>
          <p>
            Trials support agents, commands, messages, conditions, parallel
            branches and human decisions. You can still try a single step:
            select it in the workflow.
          </p>
          <div className="wtActions">
            <button type="button" onClick={close}>
              Close
            </button>
          </div>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <OpenPulls
            repo={repo}
            busy={busy}
            choose={(number) => {
              setPr(number);
              confirm(false);
              fail("");
            }}
          />
          <label className="wtPr">
            Pull request number
            <input
              inputMode="numeric"
              required
              placeholder="123"
              autoComplete="off"
              disabled={busy}
              value={pr}
              onChange={(e) => {
                setPr(e.target.value);
                confirm(false);
                fail("");
              }}
            />
          </label>
          <p>
            {pr && !valid
              ? "Enter a number from 1 to 4294967295."
              : "Use an open, non-draft PR from this repository."}
          </p>
          {jobs.length > 0 && (
            <section className="wtProvider">
              <h3>Agents and commands</h3>
              <p>
                Each one runs on the project’s computer, in its own copy of the
                pull request’s code.
              </p>
              {jobs.some((s) => s.type === "write") && (
                <p>
                  A coding step is a dry run. It pushes nothing and answers No,
                  so the trial follows its No path.
                </p>
              )}
              {jobs.map((s) => (
                <div key={s.id}>
                  <b>{s.name}</b> ·{" "}
                  {s.identity
                    ? describeAgentModel(s.identity.config)
                    : "Command"}
                  {!!s.inputs?.length && (
                    <small>
                      Inputs ·{" "}
                      {s.inputs
                        .map((id) => byId.get(id)?.name ?? id)
                        .join(", ")}
                    </small>
                  )}
                </div>
              ))}
            </section>
          )}
          <p className="wtNote">
            Nothing is published on GitHub, and Slack messages are only shown
            here. This trial leaves automation and future approval requirements
            unchanged.
          </p>
          <label className="wtConsent">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={!valid || busy}
              onChange={(e) => confirm(e.target.checked)}
            />
            Run this workflow once. I trust the code of this pull request.
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="wtActions">
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!allowed}>
              {busy ? "Starting…" : "Start trial"}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
