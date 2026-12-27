import { useState, type ReactNode } from "react";
import { settledAt } from "./RequestLane";
import type { Graph } from "./Workflow";
import { Field, Settings } from "./Field";

type Project = {
  repo: string;
  workflow: number;
  enabled: number;
  publish: number;
  graph: string | null;
};

type Props = {
  /** Settings that belong with it, such as whose commits to skip. */
  children?: ReactNode;
  project: Project;
  busy: boolean;
  showFlow: (project: string) => void;
  send: (
    path: string,
    body: unknown,
    done: () => void,
    conflict?: (why: string) => void,
    failed?: (why: string) => void,
  ) => Promise<void>;
};

/** What starts runs, and whether someone approves a Slack request first. */
function triggers(raw: string | null) {
  try {
    const graph = JSON.parse(raw ?? "") as Graph;
    const define = graph.steps.find((s) => s.id === graph.slack);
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
  send,
  showFlow,
  children,
}: Props) {
  const saved = !p.enabled ? "off" : p.publish ? "publish" : "watch";
  const [mode, choose] = useState<string>();
  const [error, fail] = useState("");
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
      { repo: p.repo, watch: mode !== "off", publish: mode === "publish" },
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
          <output>{p.workflow ? "v" + p.workflow : "None saved"}</output>
          <button onClick={() => showFlow(p.repo)}>
            {p.workflow ? "Open workflow" : "Describe workflow"}
          </button>
        </div>
      </div>
      {p.workflow || p.enabled ? (
        <Field label="New commits">
          <select
            disabled={busy}
            aria-label={"Automation for " + p.repo}
            value={mode ?? saved}
            onChange={(e) => select(e.target.value)}
          >
            <option value="off">Manual</option>
            <option value="watch">Run workflow</option>
            <option value="publish">Workflow + publication</option>
          </select>
        </Field>
      ) : null}
      {mode && (
        <div className="autoReview" role="group" aria-label="Review automation">
          {mode === "off" ? (
            <p>
              Stop automation for {p.repo}? Pending automatic runs and scheduled
              merge checks will stop.
            </p>
          ) : (
            <>
              <p>
                Start v{p.workflow} on its configured triggers. Its agents and
                commands run on the project’s computer.{" "}
                {mode === "publish"
                  ? "Coding agents push and open draft PRs by themselves, reviews are posted on pull requests and Slack messages are sent. Each push can start repository CI with access to secrets. Turn off publication in other installations first."
                  : "Publication stays off."}
              </p>
              {starts.pulls && (
                <p>
                  New pull requests and new commits start runs. For an already
                  open PR, use <b>Try workflow</b> or push a new commit.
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
                ? "Stop automation"
                : mode === "publish"
                  ? "Enable publication"
                  : "Start monitoring"}
            </button>
          </div>
        </div>
      )}
      {children}
    </Settings>
  );
}
