import { useState, type ReactNode } from "react";
import { requestEntry, settledAt } from "./RequestLane";
import type { Graph } from "./Workflow";
import { Settings } from "./Field";
import { SaveState, type Saved, type Send } from "./saving";

type Project = {
  repo: string;
  workflow: number;
  enabled: number | null;
  graph: string | null;
};

type Props = {
  /** Settings that belong with it, such as whose commits to skip. */
  children?: ReactNode;
  project: Project;
  busy: boolean;
  showFlow: (project: string) => void;
  saved: Saved;
  send: Send;
};

/**
 * Automation is on unless someone chose otherwise. A project that never chose
 * starts with its first workflow, because there is nothing to run before.
 */
export const startsWithWorkflow = (p: {
  enabled: number | null;
  workflow: number;
}) => p.enabled == null && !p.workflow;

/** What starts runs, and whether someone approves a Slack request first. */
function triggers(raw: string | null) {
  try {
    const graph = JSON.parse(raw ?? "") as Graph;
    const define = graph.steps.find((s) => s.id === requestEntry(graph));
    const next = graph.steps.find((s) => s.id === define?.yes);
    const gate = next && settledAt(graph, next.id) === "gate";
    return {
      pulls: !!graph.entry,
      requests: gate
        ? (next.yes || next.no) && "approved"
        : next && ("asked" as const),
    };
  } catch {
    return { pulls: true };
  }
}
export function Automation({
  project: p,
  busy,
  saved: state,
  send,
  showFlow,
  children,
}: Props) {
  const saved = p.enabled || startsWithWorkflow(p) ? "on" : "off";
  const [mode, choose] = useState<string>();
  const [error, fail] = useState("");
  const on = (mode ?? saved) === "on";
  const starts = triggers(p.graph);
  function select(next?: string) {
    fail("");
    choose(next === saved ? undefined : next);
  }
  function apply() {
    if (!mode || busy) return;
    fail("");
    void send(
      "policy",
      { repo: p.repo, watch: mode === "on" },
      () => {},
      fail,
      fail,
    );
  }
  return (
    <Settings title="Automation">
      <div className="field">
        <span>Workflow</span>
        <div>
          <label className="workflowSwitch">
            <input
              type="checkbox"
              role="switch"
              aria-label={"Workflow automation for " + p.repo}
              checked={on}
              disabled={busy}
              onChange={(e) => select(e.target.checked ? "on" : "off")}
            />
            {on ? "On" : "Off"}
          </label>
          <output>{p.workflow ? "v" + p.workflow : "None saved"}</output>
          <button onClick={() => showFlow(p.repo)}>
            {p.workflow ? "Open workflow" : "Describe workflow"}
          </button>
          {!mode && <SaveState saved={state} />}
        </div>
      </div>
      {mode && (
        <div className="autoReview" role="group" aria-label="Review automation">
          {mode === "off" ? (
            <p>
              {p.enabled
                ? `Stop automation for ${p.repo}? Pending automatic runs and scheduled merge checks will stop.`
                : `Keep ${p.repo} manual? Its first workflow will not start by itself.`}
            </p>
          ) : !p.workflow ? (
            <p>
              Automation will start with the first workflow of {p.repo}. Coding
              agents then push and open draft PRs by themselves, reviews are
              posted on pull requests and Slack messages are sent.
            </p>
          ) : (
            <>
              <p>
                Start v{p.workflow} on its configured triggers. Its agents and
                commands run on the project’s computer. Coding agents push and
                open draft PRs by themselves, reviews are posted on pull
                requests and Slack messages are sent. Each push can start
                repository CI with access to secrets. Stop automation for this
                repository in other installations first.
              </p>
              {starts.pulls && (
                <p>
                  New pull requests and new commits start runs. For an already
                  open PR, use <b>Run workflow</b> on the workflow page or push
                  a new commit.
                </p>
              )}
              {starts.requests && (
                <p>
                  {starts.requests === "approved"
                    ? "A Slack request starts its steps once an approver of the channel accepts the definition."
                    : "Everyone who can ask in the Slack channel can start the steps of a request. No one approves them first."}
                </p>
              )}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="autoActions">
            <button disabled={busy} onClick={() => select()}>
              Cancel
            </button>
            <button className="primary" disabled={busy} onClick={apply}>
              {mode === "off"
                ? p.enabled
                  ? "Stop automation"
                  : "Keep manual"
                : p.workflow
                  ? "Start automation"
                  : "Start with the first workflow"}
            </button>
          </div>
        </div>
      )}
      {children}
    </Settings>
  );
}
