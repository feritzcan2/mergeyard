import { draftPaths, type ProjectAccess } from "./DraftPolicy";
import { canDraft, config, describeAccess, type AgentRow } from "./Agents";
import { describeAgentModel, type AgentModel } from "./ModelChoice";
import { useMemo, useState, type ReactNode } from "react";
import "./workflow.css";
import { WorkflowMap, type MapRun } from "./WorkflowMap";
import { WorkflowTrial } from "./WorkflowTrial";
export type Profile = {
  canUndo?: number;
  name: string;
  version: number;
  body: string;
};
export type Step = {
  inputs?: string[];
  outputs?: Record<string, "string" | "boolean" | "number">;
  branches?: string[];
  join?: string;
  subflow?: { name: string; version: number; instance: string; source: string };
  actor?: string;
  identity?: { name: string; version: number; config: AgentModel };
  origin?: { name: string; version: number; linked?: boolean };
  id: string;
  name: string;
  agent:
    | "read"
    | "dotnet"
    | "approval"
    | "condition"
    | "parallel"
    | "wait"
    | "command"
    | "write"
    | "notify"
    | "proposal"
    | "deployment"
    | "newrelic";
  condition?: {
    mode: "all" | "any";
    rules: {
      field:
        | "base"
        | "head"
        | "author"
        | "label"
        | "path"
        | "title"
        | "outcome"
        | "output";
      op:
        | "equals"
        | "contains"
        | "startsWith"
        | "endsWith"
        | "gt"
        | "gte"
        | "lt"
        | "lte";
      value: string | number | boolean;
      key?: string;
      negate?: boolean;
      step?: string;
    }[];
  };
  delayMinutes?: number;
  check?: {
    interval: number;
    timeout: number;
    account: number;
    region: string;
  };
  path?: string;
  timeLimit?: number;
  tokenLimit?: number;
  startFrom?: string;
  pushToBranch?: boolean;
  instructions: string;
  criteria?: string;
  project: string;
  publish: boolean;
  exclusive?: boolean;
  yes: string | null;
  no: string | null;
  retry?: { target: string; limit: number };
};
type MergeTrigger = { entry: string; branch: string };
export type Graph = {
  merged?: MergeTrigger | MergeTrigger[];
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
  runs: MapRun[];
  select: (id: number) => void;
  trialStarted?: (id: number) => void;
  onDiscuss: (step?: Step, trigger?: string) => void;
  assistantOpen: boolean;
  settings: () => void;
  /** What starts outside the workflow and is shown above it. */
  children?: ReactNode;
};
export const kinds: Record<Step["agent"], string> = {
  read: "AI review · Analyze PR",
  write: "Coding agent · Change code",
  command: "Run command · Custom script",
  dotnet: "Run command · .NET tests",
  approval: "Human approval · Admin decision",
  condition: "Condition · Branch on rules",
  parallel: "Parallel · Run branches together",
  wait: "Wait · Pause for a duration",
  deployment: "Check · GitHub deployment",
  newrelic: "Check · New Relic",
  notify: "Notification · Slack DM to PR author",
  proposal: "Action · Open draft PR",
};
export const kindOf = (step: Step) =>
  step.pushToBranch ? "Action · Push to PR branch" : kinds[step.agent];
/** Where a coding agent's copy of the code comes from. */
export const startOf = (step: Step) =>
  step.startFrom === "@target"
    ? "The PR's target branch"
    : step.startFrom || "The PR's own branch";
export function rulesText(step: Step, steps: Step[]) {
  if (!step.condition) return "";
  const { mode, rules } = step.condition;
  const labels = {
    base: "Target branch",
    head: "Source branch",
    author: "Author",
    title: "PR title",
    label: "Any label",
    path: "Any changed path",
  };
  const operators = {
    equals: "equals",
    contains: "contains",
    startsWith: "starts with",
    endsWith: "ends with",
    gt: "is greater than",
    gte: "is at least",
    lt: "is less than",
    lte: "is at most",
  };
  const rows = rules.map((r, i) => {
    const source = steps.find((s) => s.id === r.step)?.name ?? r.step;
    const subject =
      r.field === "outcome"
        ? "Result of " + source
        : r.field === "output"
          ? source + " → " + r.key
          : labels[r.field];
    const clause =
      subject + " " + operators[r.op] + " " + JSON.stringify(r.value);
    return i + 1 + ". " + (r.negate ? "Exclude if " + clause : clause);
  });
  return [
    mode === "all" ? "Match all" : "Match any",
    ...rows,
    ...(rules.some((r) => r.field === "label" || r.field === "author")
      ? [
          "Labels and authors ignore case. Checked when the step runs. Editing a label alone does not start a run.",
        ]
      : []),
  ].join("\n");
}

export function stepFacts(
  step: Step,
  steps: Step[],
  join?: string,
): [string, ReactNode][] {
  const name = (id: string) => steps.find((s) => s.id === id)?.name ?? id;
  const rows: [string, ReactNode][] = [];
  if (step.subflow) {
    rows.push(["Subflow", step.subflow.name + " · v" + step.subflow.version]);
  }
  if (step.branches?.length && step.join) {
    rows.push(
      ["Branches", step.branches.map(name).join(", ")],
      ["Join", "“" + name(step.join) + "” starts after all branches finish."],
    );
  }
  if (join) rows.push(["Branch joins", name(join)]);
  if (step.outputs && Object.keys(step.outputs).length) {
    rows.push([
      "Outputs",
      Object.entries(step.outputs).map(([key, type]) => (
        <p key={key}>
          <code>{key}</code> · {type}
        </p>
      )),
    ]);
  }
  return rows;
}
const outcome = (run: { answer: number | null; state: string }) =>
  run.answer === null ? run.state : run.answer ? "Yes" : "No";

export function Workflow({
  project: p,
  agents,
  runs,
  select,
  trialStarted,
  settings,
  onDiscuss,
  assistantOpen,
  children,
}: Props) {
  const graph = useMemo<Graph>(() => {
    try {
      const parsed = p.graph ? JSON.parse(p.graph) : null;
      if (parsed && Array.isArray(parsed.steps)) return parsed;
    } catch {}
    return { entry: "", steps: [] };
  }, [p.graph]);
  const allowed = draftPaths(p);
  const named = (id: string | null | undefined) =>
    graph.steps.find((x) => x.id === id);
  const agentOf = (step: Step) => agents.find((a) => a.id === step.actor);
  function denied(step: Step) {
    if ((step.agent === "read" || step.agent === "write") && !step.actor)
      return "No agent is chosen for this AI step.";
    if (step.agent !== "write") return "";
    const path = step.path ?? "";
    if (
      allowed &&
      !(path ? allowed.some((dir) => path.startsWith(dir)) : allowed.length)
    )
      return path
        ? "Project draft access excludes this file."
        : "Project draft access is read only.";
    const actor = agentOf(step);
    const own = actor && config(actor);
    if (!own || !canDraft(own)) return "This agent is read only.";
    if (
      path &&
      !own.fullRepository &&
      !own.draftPaths.some((dir) => path.startsWith(dir))
    )
      return "The agent cannot change files in this directory.";
    return "";
  }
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
          "Works on its own copy of the code in the project VM. It can run any command there and use the internet, but not your local network.",
          step.path
            ? "Can submit changes to " + step.path + " only."
            : "Can submit changes to every file that the project and the agent allow.",
          "Has no access to the GitHub token or the model key. This step pushes nothing.",
          "Project draft access: " +
            (allowed === null
              ? "all files"
              : allowed.length
                ? allowed.join(", ")
                : "read only") +
            ".",
          "Agent: " + (actor ? describeAccess(config(actor)) : "none") + ".",
        ];
      case "command":
      case "dotnet":
        return [
          "Runs in the project runner VM.",
          ...(step.exclusive ? ["Runs alone, for fixed ports."] : []),
        ];
      case "condition":
        return [
          "Checks pull request details, earlier decisions or outputs without a model or runner.",
        ];
      case "parallel":
        return [
          "Starts each branch and waits for all of them without holding a runner.",
        ];
      case "approval":
        return ["Decided by an administrator."];
      case "notify":
        return [
          "Sends a Slack DM to the PR author when project publication is on.",
        ];
      case "proposal":
        if (step.pushToBranch)
          return [
            !p.branchPush
              ? "This project does not allow pushes to pull request branches yet. Change it under Draft access in Projects."
              : p.branchPush === 2
                ? "Adds a commit to the pull request branch without approval once the tests pass. Publication must be on."
                : "Adds a commit to the pull request branch after an administrator approves the change. Publication must be on.",
            "Never forces a push and never writes to forks or the default branch. The new commit starts this workflow again. One pull request receives at most 3 fixes.",
          ];
        return [
          p.autoPublish
            ? "Opens a draft PR without approval once the tests pass. Publication must be on."
            : "Opens a draft PR after an administrator approves the changes. Publication must be on.",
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
  function facts(step: Step, join?: string): [string, ReactNode][] {
    const actor = agentOf(step);
    const ai = step.agent === "read" || step.agent === "write";
    const rows: [string, ReactNode][] = [
      ["Step type", kindOf(step)],
      ...stepFacts(step, graph.steps, join),
      ["Yes when", step.condition && <p>{rulesText(step, graph.steps)}</p>],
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
            ? actor.name +
              " · v" +
              actor.version +
              " · " +
              describeAgentModel(step.identity?.config ?? config(actor))
            : step.actor
              ? "Unavailable agent"
              : "Not chosen"),
      ],
      ["Starts from", step.agent === "write" && startOf(step)],
      [
        "Only file",
        step.agent === "write" && step.path && <code>{step.path}</code>,
      ],
      [
        "Limits",
        step.agent === "write" &&
          (step.timeLimit ?? 180) +
            " minutes" +
            (step.tokenLimit
              ? " · " + step.tokenLimit.toLocaleString("en") + " model tokens"
              : ""),
      ],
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
        step.instructions?.trim() &&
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

  function detail(
    step: Step,
    run: MapRun | undefined,
    trigger: string,
    join?: string,
  ) {
    const n = graph.steps.indexOf(step);
    const actor = agentOf(step);
    const problem = denied(step);
    return (
      <div
        className="wfDetail"
        role="group"
        aria-label={"Step " + (n + 1) + " details"}
      >
        <h3>{step.name}</h3>
        {problem && <p role="alert">{problem}</p>}
        <dl>
          {facts(step, join).map(([label, value]) => (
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
        {(step.agent === "read" || step.agent === "write") && !problem && (
          <PromptPreview
            key={JSON.stringify([step, p.draftVersion, actor?.version])}
            step={step}
            repo={p.repo}
          />
        )}
        <div className="wfActions">
          {run && (
            <button
              className={
                run.state === "Trial ready" ? "reviewPending" : undefined
              }
              onClick={() => select(run.id)}
            >
              Run #{run.id} · {outcome(run)}
            </button>
          )}
          <button onClick={() => onDiscuss(step, trigger)}>
            Discuss this step
          </button>
        </div>
      </div>
    );
  }
  return (
    <section className="wf">
      <div className="wfHead">
        <div>
          <small>
            {p.workflow ? "v" + p.workflow : "No workflow"} ·{" "}
            {p.enabled ? "Watching pull requests" : "Automation off"}
          </small>
        </div>
        {p.workflow > 0 && graph.steps.length > 0 && (
          <WorkflowTrial
            key={p.workflow}
            repo={p.repo}
            version={p.workflow}
            graph={graph}
            started={trialStarted ?? select}
          />
        )}
        <button onClick={settings}>Project settings</button>
      </div>
      {children}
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
        <WorkflowMap
          graph={graph}
          version={p.workflow}
          runs={runs}
          denied={denied}
          detail={detail}
          selectRun={select}
        />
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
          <small>
            {describeAgentModel({
              provider: step.identity?.config.provider,
              model: preview.model,
            })}{" "}
            · System instructions
          </small>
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
