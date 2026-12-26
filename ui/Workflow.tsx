import { draftPaths, type ProjectAccess } from "./DraftPolicy";
import { config, type AgentRow } from "./Agents";
import { useMemo, useState, type ReactNode } from "react";
import "./workflow.css";
export type Profile = {
  canUndo?: number;
  name: string;
  version: number;
  body: string;
};
export type Step = {
  inputs?: string[];
  actor?: string;
  identity?: { name: string; version: number; config: { model: string } };
  origin?: { name: string; version: number; linked?: boolean };
  id: string;
  name: string;
  agent:
    | "read"
    | "dotnet"
    | "approval"
    | "wait"
    | "command"
    | "write"
    | "notify"
    | "proposal"
    | "deployment"
    | "newrelic";
  delayMinutes?: number;
  check?: {
    interval: number;
    timeout: number;
    account: number;
    region: string;
  };
  path?: string;
  instructions: string;
  criteria?: string;
  project: string;
  publish: boolean;
  exclusive?: boolean;
  yes: string | null;
  no: string | null;
  retry?: { target: string; limit: number };
};
export type Graph = {
  merged?: { entry: string; branch: string };
  entry: string;
  steps: Step[];
};
type Props = {
  agents: AgentRow[];
  project: ProjectAccess & {
    repo: string;
    enabled: number;
    workflow: number;
    graph: string | null;
  };
  runs: {
    id: number;
    step: string | null;
    answer: number | null;
    state: string;
    version: number | null;
  }[];
  select: (id: number) => void;
  onDiscuss: (step?: Step) => void;
  assistantOpen: boolean;
  settings: () => void;
};
export const kinds: Record<Step["agent"], string> = {
  read: "AI review · Analyze PR",
  write: "AI draft · Edit a file",
  command: "Run command · Custom script",
  dotnet: "Run command · .NET tests",
  approval: "Human approval · Admin decision",
  wait: "Wait · Pause for a duration",
  deployment: "Check · GitHub deployment",
  newrelic: "Check · New Relic",
  notify: "Notification · Slack DM to PR author",
  proposal: "Action · Open draft PR",
};
const outcome = (run: { answer: number | null; state: string }) =>
  run.answer === null ? run.state : run.answer ? "Yes" : "No";

export function Workflow({
  project: p,
  agents,
  runs,
  select,
  settings,
  onDiscuss,
  assistantOpen,
}: Props) {
  const graph = useMemo<Graph>(() => {
    try {
      const parsed = p.graph ? JSON.parse(p.graph) : null;
      if (parsed && Array.isArray(parsed.steps)) return parsed;
    } catch {}
    return { entry: "", steps: [] };
  }, [p.graph]);
  const [open, pick] = useState<string | null>(null);
  const allowed = draftPaths(p);
  const named = (id: string | null | undefined) =>
    graph.steps.find((x) => x.id === id);
  const agentOf = (step: Step) => agents.find((a) => a.id === step.actor);
  function denied(step: Step) {
    if ((step.agent === "read" || step.agent === "write") && !step.actor)
      return "No agent is chosen for this AI step.";
    if (step.agent !== "write" || !step.path) return "";
    const path = step.path;
    if (allowed && !allowed.some((dir) => path.startsWith(dir)))
      return "Project draft access excludes this file.";
    const actor = agentOf(step);
    if (!actor || !config(actor).draftPaths.some((dir) => path.startsWith(dir)))
      return "The agent cannot draft changes in this directory.";
    return "";
  }
  const jump = (id: string | null) => {
    const target = named(id);
    return target ? (
      <button className="wfJump" onClick={() => pick(target.id)}>
        {target.name || "Unnamed step"}
      </button>
    ) : (
      <span>End</span>
    );
  };
  /** What the step may read, run or publish, in plain sentences. */
  function access(step: Step): string[] {
    const actor = agentOf(step);
    switch (step.agent) {
      case "read":
        return [
          "Reads the pull request diff. Runs no commands and changes no files.",
          step.publish
            ? "May post a PR comment when project publication is on."
            : "Cannot post PR comments.",
        ];
      case "write":
        return [
          "Drafts an edit to " +
            (step.path || "a file") +
            ". Nothing is pushed.",
          "Project draft access: " +
            (allowed === null
              ? "supported files"
              : allowed.length
                ? allowed.join(", ")
                : "read only") +
            ".",
          "Agent draft access: " +
            (actor && config(actor).draftPaths.length
              ? config(actor).draftPaths.join(", ")
              : "none") +
            ".",
        ];
      case "command":
      case "dotnet":
        return [
          "Runs in the project runner VM.",
          ...(step.exclusive ? ["Runs alone, for fixed ports."] : []),
        ];
      case "approval":
        return ["Decided by an administrator."];
      case "notify":
        return [
          "Sends a Slack DM to the PR author when project publication is on.",
        ];
      case "proposal":
        return [
          "Opens a draft PR after an administrator approves the changes. Publication must be on.",
        ];
      case "deployment":
        return ["Reads deployment status from GitHub for the exact commit."];
      case "newrelic":
        return ["Runs a read-only New Relic query."];
      case "wait":
        return ["Uses no access and holds no runner while waiting."];
    }
  }
  /** The step's settings as label and value rows; empty values are skipped. */
  function facts(step: Step): [string, ReactNode][] {
    const actor = agentOf(step);
    const ai = step.agent === "read" || step.agent === "write";
    const rows: [string, ReactNode][] = [
      [
        "Saved step",
        step.origin &&
          (step.origin.linked ? "Linked to " : "Copied from ") +
            step.origin.name +
            " · v" +
            step.origin.version,
      ],
      [
        "Agent",
        ai &&
          (actor
            ? actor.name + " · v" + actor.version + " · " + config(actor).model
            : step.actor
              ? "Unavailable agent"
              : "Not chosen"),
      ],
      ["Source path", step.agent === "write" && <code>{step.path}</code>],
      [
        step.agent === "command"
          ? "Command"
          : step.agent === "newrelic"
            ? "NRQL"
            : step.agent === "deployment"
              ? "Environment"
              : step.agent === "approval"
                ? "Question"
                : step.agent === "notify"
                  ? "Message"
                  : "Task",
        step.instructions.trim() &&
          (step.agent === "command" || step.agent === "newrelic" ? (
            <pre>{step.instructions}</pre>
          ) : (
            <p>{step.instructions}</p>
          )),
      ],
      ["Yes when", ai && step.criteria?.trim() && <p>{step.criteria}</p>],
      [
        "Test project",
        step.agent === "dotnet" && (step.project || "Repository default"),
      ],
      ["Wait", step.agent === "wait" && (step.delayMinutes ?? 0) + " minutes"],
      [
        "Check",
        step.check &&
          (step.agent === "newrelic"
            ? "Account " +
              step.check.account +
              " · " +
              step.check.region +
              " · "
            : "") +
            "every " +
            step.check.interval +
            " min, No after " +
            step.check.timeout +
            " min",
      ],
      [
        "Inputs",
        !!step.inputs?.length &&
          step.inputs
            .map((id) => named(id)?.name ?? "Unavailable step")
            .join(", "),
      ],
    ];
    return rows.filter((row) => row[1]);
  }
  const starts = (id: string) =>
    [
      graph.entry === id && "pull request",
      graph.merged?.entry === id &&
        "after merge" +
          (graph.merged.branch ? " into " + graph.merged.branch : ""),
    ].filter(Boolean);
  return (
    <section className="wf">
      <div className="wfHead">
        <div>
          <h2 className="wfRepo">{p.repo}</h2>
          <small>
            {p.workflow ? "v" + p.workflow : "No workflow"} ·{" "}
            {p.enabled ? "Watching pull requests" : "Automation off"}
          </small>
        </div>
        <button onClick={settings}>Project settings</button>
        {graph.steps.length > 0 && (
          <button onClick={() => onDiscuss()}>Discuss workflow</button>
        )}
      </div>
      {!graph.steps.length ? (
        <div className="wfBlank">
          <h3>No workflow yet</h3>
          <p>
            Tell the Assistant when this project’s workflow should start and
            what it should check. You review every change before it is saved.
          </p>
          {!assistantOpen && (
            <button className="primary" onClick={() => onDiscuss()}>
              Describe your workflow
            </button>
          )}
        </div>
      ) : (
        <>
          <dl className="wfTriggers">
            <div>
              <dt>Pull request</dt>
              <dd>{graph.entry ? jump(graph.entry) : <span>Off</span>}</dd>
            </div>
            <div>
              <dt>After merge</dt>
              <dd>
                {graph.merged ? (
                  <>
                    <span>into {graph.merged.branch || "—"}</span>
                    {jump(graph.merged.entry)}
                  </>
                ) : (
                  <span>Off</span>
                )}
              </dd>
            </div>
          </dl>
          <ol className="wfFlow">
            {graph.steps.map((step, n) => {
              const run = runs.find(
                (r) => r.version === p.workflow && r.step === step.id,
              );
              const problem = denied(step);
              const shown = open === step.id;
              const begins = starts(step.id);
              const actor = agentOf(step);
              return (
                <li key={step.id} className={shown ? "on" : ""}>
                  <button
                    className="wfPick"
                    aria-label={
                      "Step " + (n + 1) + ": " + (step.name || "Unnamed step")
                    }
                    aria-expanded={shown}
                    onClick={() => pick(shown ? null : step.id)}
                  >
                    <span className="wfNum">{n + 1}</span>
                    <span className="wfName">
                      {step.name || "Unnamed step"}
                    </span>
                    <span className="wfState">
                      {problem ? "Needs attention" : run ? outcome(run) : ""}
                    </span>
                    <span className="wfKind">
                      {kinds[step.agent]}
                      {step.actor &&
                        " · " + (actor?.name ?? "Unavailable agent")}
                      {begins.length > 0 &&
                        " · Starts on " + begins.join(" and ")}
                    </span>
                  </button>
                  <dl className="wfLinks">
                    {!step.yes && !step.no && !step.retry ? (
                      <div>
                        <dd>Ends here</dd>
                      </div>
                    ) : step.agent === "wait" ? (
                      <div>
                        <dt>Next</dt>
                        <dd>{jump(step.yes)}</dd>
                      </div>
                    ) : (
                      <>
                        <div className="yes">
                          <dt>Yes</dt>
                          <dd>{jump(step.yes)}</dd>
                        </div>
                        <div className="no">
                          <dt>No</dt>
                          <dd>
                            {step.retry && (
                              <>
                                <span>retry via</span>
                                {jump(step.retry.target)}
                                <span>up to {step.retry.limit}×, then</span>
                              </>
                            )}
                            {jump(step.no)}
                          </dd>
                        </div>
                      </>
                    )}
                  </dl>
                  {shown && (
                    <div
                      className="wfDetail"
                      role="group"
                      aria-label={"Step " + (n + 1) + " details"}
                    >
                      {problem && <p role="alert">{problem}</p>}
                      <dl>
                        {facts(step).map(([label, value]) => (
                          <div key={label}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                          </div>
                        ))}
                        <div>
                          <dt>Access</dt>
                          <dd>
                            {access(step).map((line) => (
                              <p key={line}>{line}</p>
                            ))}
                          </dd>
                        </div>
                      </dl>
                      {(step.agent === "read" || step.agent === "write") &&
                        !problem &&
                        (step.agent === "read" || step.path) && (
                          <PromptPreview
                            key={JSON.stringify([
                              step,
                              p.draftVersion,
                              actor?.version,
                            ])}
                            step={step}
                            repo={p.repo}
                          />
                        )}
                      <div className="wfActions">
                        {run && (
                          <button
                            className={
                              run.state === "Trial ready"
                                ? "reviewPending"
                                : undefined
                            }
                            onClick={() => select(run.id)}
                          >
                            Run #{run.id} · {outcome(run)}
                          </button>
                        )}
                        <button onClick={() => onDiscuss(step)}>
                          Discuss this step
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

function PromptPreview({ step, repo }: { step: Step; repo: string }) {
  const [preview, set] = useState<{
    system: string;
    model: string;
    content: string;
  }>();
  const [error, fail] = useState(false);
  async function load() {
    fail(false);
    try {
      const response = await fetch("/api/v1/workflows/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo, step }),
      });
      if (!response.ok) throw Error();
      set(await response.json());
    } catch {
      fail(true);
    }
  }
  return (
    <details
      className="wfPreview"
      onToggle={(e) => {
        if (e.currentTarget.open && !preview) void load();
      }}
    >
      <summary>Preview prompt</summary>
      {error ? (
        <small role="alert">
          Cannot prepare this prompt. Check the agent, permissions and step
          settings.
        </small>
      ) : preview ? (
        <>
          <small>{preview.model} · System instructions</small>
          <pre>{preview.system}</pre>
          <small>
            Data placeholders · Filled at runtime. Preview stays on this server.
          </small>
          <pre>{preview.content}</pre>
        </>
      ) : (
        <small>Preparing preview…</small>
      )}
    </details>
  );
}
