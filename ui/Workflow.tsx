import { config, type AgentRow } from "./Agents";
import { startsWithWorkflow } from "./Automation";
import { describeAgentModel, type AgentModel } from "./model";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { settledAt, type Lane } from "./RequestLane";
import "./workflow.css";
import { outcome, subject } from "./RunChain";
import {
  WorkflowMap,
  mergeTriggers,
  type MapRun,
  byHand,
  pending,
} from "./WorkflowMap";
import {
  answers,
  codeText,
  kinds,
  startOn,
  worksOn,
  type Labels,
} from "./steps";
import { canTry, WorkflowTrial } from "./WorkflowTrial";
import { WorkflowTemplates, type Library } from "./WorkflowTemplates";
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
  type:
    | "read"
    | "approval"
    | "condition"
    | "parallel"
    | "wait"
    | "command"
    | "write"
    | "notify"
    | "deployment"
    | "define";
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
  };
  timeLimit?: number;
  tokenLimit?: number;
  startFrom?: string;
  pushToBranch?: boolean;
  /** Words for Yes and No, on read and command steps. */
  labels?: Labels;
  instructions: string;
  criteria?: string;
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
  /** The define step where Slack requests begin. */
  slack?: string;
  steps: Step[];
};
type Props = {
  agents: AgentRow[];
  /** The agent that finds authors in Slack who are not linked yet. */
  finder?: string;
  /** How and where the project’s jobs run. */
  place: string;
  project: {
    repo: string;
    enabled: number | null;
    workflow: number;
    graph: string | null;
    /** The repository's default branch, once GitHub named it. */
    branch?: string | null;
  };
  runs: MapRun[];
  select: (id: number) => void;
  trialStarted?: (id: number) => void;
  /** Asks for a pull request and tests one saved step on it. The person can
   *  stay here to follow it on the map. */
  tryStep: (step: Step, stay?: boolean) => void;
  onDiscuss: (step?: Step, trigger?: string) => void;
  picked?: (step?: Step, trigger?: string) => void;
  assistantOpen: boolean;
  settings: () => void;
  lane?: Lane;
  library: Library;
};
/** The triggers whose runs can reach a step. */
export type Serves = {
  pulls: boolean;
  requests: boolean;
  gate?: boolean;
  /** Whether an opened or updated pull request reaches it. */
  opened?: boolean;
  /** The branches whose merges reach it. */
  merged?: string[];
};
export function serves(graph: Graph, id: string): Serves {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  function reaches(starts: (string | undefined)[]) {
    const seen = new Set<string>();
    const next: (string | null | undefined)[] = [...starts];
    while (next.length) {
      const at = next.pop();
      const step = at && !seen.has(at) && byId.get(at);
      if (!step) continue;
      seen.add(step.id);
      next.push(
        step.yes,
        step.no,
        step.join,
        step.retry?.target,
        ...(step.branches ?? []),
      );
    }
    return seen.has(id);
  }
  const requests = reaches([graph.slack]);
  const opened = reaches([graph.entry]);
  const merged = [
    ...new Set(
      mergeTriggers(graph)
        .filter((m) => reaches([m.entry]))
        .map((m) => m.branch),
    ),
  ];
  return {
    requests,
    opened,
    merged,
    gate: settledAt(graph, id) === "gate",
    pulls: !requests || opened || merged.length > 0,
  };
}
export const kindOf = (
  step: Step,
  { pulls, requests, gate }: Serves = { pulls: true, requests: false },
) =>
  step.pushToBranch
    ? kinds.write + " · Push to PR branch"
    : gate
      ? kinds.approval + " · In Slack"
      : step.type === "notify"
        ? kinds.notify +
          (!requests
            ? " · DM to PR author"
            : pulls
              ? " · DM or request thread"
              : " · Request thread")
        : kinds[step.type];
/** The branch a coding step works on, for each kind of work that reaches it. */
function branches(
  step: Step,
  { pulls, requests, opened = pulls, merged = [] }: Serves,
  main?: string | null,
): [label: string, branch: string][] {
  if (step.startFrom && step.startFrom !== "@target")
    return [["", step.startFrom]];
  const lanes: [string, string][] = [];
  if (opened || !(requests || merged.length))
    lanes.push(["", startOn(step, {})]);
  if (merged.length) lanes.push(["After a merge", merged.join(" or ")]);
  if (requests)
    lanes.push([
      "For a Slack request",
      main ? main + " (default branch)" : "the repository's default branch",
    ]);
  return lanes;
}
const sentence = (text: string) => text.replace(/^the /, "The ");
/** Where a coding agent's copy of the code comes from. */
export function startOf(
  step: Step,
  reach: Serves = { pulls: true, requests: false },
  /** The repository's default branch, once GitHub named it. */
  main?: string | null,
) {
  return said(branches(step, reach, main));
}
/** One kind of work needs no label. Several are told apart. */
const said = (lanes: [label: string, branch: string][]) =>
  lanes.length === 1
    ? sentence(lanes[0][1])
    : lanes
        .map(([label, branch]) =>
          label ? label + ": " + branch : sentence(branch),
        )
        .join(". ");
/** The branch a reviewing agent works on, for each trigger that reaches it. */
export function worksOnText(graph: Graph, step: Step, main?: string | null) {
  const lanes: [string, string][] = [];
  const add = (
    label: string,
    entry: string | undefined,
    trigger: { branch?: string; slack?: boolean },
  ) => {
    const code = worksOn(graph.steps, entry, step, trigger, main);
    if (code) lanes.push([label, codeText(code)]);
  };
  add("", graph.entry, {});
  for (const m of mergeTriggers(graph))
    add("After a merge", m.entry, { branch: m.branch });
  add("For a Slack request", graph.slack, { slack: true });
  return said(lanes);
}
/** Where a coding agent's commits go. Work returns to the branch it began on. */
export function pushesTo(
  step: Step,
  reach: Serves = { pulls: true, requests: false },
  main?: string | null,
) {
  if (step.pushToBranch && !reach.requests) return "The PR's own branch";
  const lanes = branches(step, reach, main);
  return (
    "A new branch, with a draft PR into " +
    (lanes.length === 1 ? lanes[0][1] : "the branch that it started from")
  );
}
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
    const from = steps.find((s) => s.id === r.step);
    const source = from?.name ?? r.step;
    const subject =
      r.field === "outcome"
        ? "Result of " + source
        : r.field === "output"
          ? source + " → " + r.key
          : labels[r.field];
    const clause =
      r.field === "outcome" && from
        ? subject +
          " is “" +
          answers(from)[r.value === "yes" ? "yes" : "no"] +
          "”"
        : subject + " " + operators[r.op] + " " + JSON.stringify(r.value);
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

export function Workflow({
  project: p,
  agents,
  finder,
  place,
  runs,
  select,
  trialStarted,
  tryStep,
  settings,
  onDiscuss,
  picked,
  assistantOpen,
  lane,
  library,
}: Props) {
  // The first workflow was saved while this page was open. A test shows what it
  // does, because automation skips the pull requests that are already there.
  const before = useRef(p.workflow);
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!before.current && p.workflow) setFresh(true);
    before.current = p.workflow;
  }, [p.workflow]);
  const graph = useMemo<Graph>(() => {
    try {
      const parsed = p.graph ? JSON.parse(p.graph) : null;
      if (parsed && Array.isArray(parsed.steps)) return parsed;
    } catch {}
    return { entry: "", steps: [] };
  }, [p.graph]);
  const named = (id: string | null | undefined) =>
    graph.steps.find((x) => x.id === id);
  const agentOf = (step: Step) => agents.find((a) => a.id === step.actor);
  function denied(step: Step) {
    if ((step.type === "read" || step.type === "write") && !step.actor)
      return "No agent is chosen for this AI step.";
    return "";
  }
  /** What the step may read, run or publish, in plain sentences. */
  function access(step: Step): string[] {
    const { pulls, requests } = serves(graph, step.id);
    if (settledAt(graph, step.id) === "gate")
      return ["Decided in Slack, under the definition."];
    switch (step.type) {
      case "define":
        return ["Cannot change code, run commands or edit this workflow."];
      case "read":
        if (requests)
          return [
            (pulls ? "Reads the pull request diff, or the" : "Reads the") +
              " definition of a Slack request and the change made for it. Its file changes are thrown away.",
            step.publish
              ? "Posts its report on the pull request, or in the request’s thread while there is none."
              : "Posts nothing.",
          ];
        return [
          "Runs the agent on the project’s computer in its own copy of the code. It can run commands there. Its file changes are thrown away.",
          step.publish
            ? "Posts its review on the pull request itself."
            : "Cannot post PR comments.",
        ];
      case "write":
        return [
          "Works on its own copy of the code on the project’s computer. It can run any command there and use the network.",
          !requests && step.pushToBranch
            ? "Commits and pushes to the pull request’s own branch by itself. One pull request receives at most 3 fixes."
            : "Commits, pushes a branch and opens a draft PR by itself. Later coding steps go on with the same PR.",
          "A test of this step is a dry run, and nothing reaches GitHub. The rules of the repository, such as branch protection, apply to the agent.",
        ];
      case "command":
        return [
          "Runs on the project’s computer and can use everything that a job can reach there.",
          ...(step.exclusive ? ["Runs alone, for fixed ports."] : []),
        ];
      case "condition":
        return [
          "Checks pull request details, earlier decisions or outputs without a model or computer.",
        ];
      case "parallel":
        return [
          "Starts each branch and waits for all of them without using a computer.",
        ];
      case "approval":
        return [
          requests
            ? "Decided by an administrator here, or by the channel’s approvers in the request’s thread."
            : "Decided by an administrator.",
        ];
      case "notify":
        return [
          (pulls ? "Sends a Slack DM to the PR author" : "Writes") +
            (requests
              ? (pulls ? ", or writes" : "") + " in the request’s Slack thread"
              : "") +
            ".",
          ...(pulls
            ? [
                finder
                  ? "If the author is not linked to a Slack account yet, " +
                    finder +
                    " looks for them first. If it is not certain who they are, the message is left out and the workflow goes on."
                  : "An author without a linked Slack account gets no message.",
              ]
            : []),
        ];
      case "deployment":
        return ["Reads deployment status from GitHub for the exact commit."];
      case "wait":
        return ["Uses no access and no computer while waiting."];
    }
  }
  /** The step's settings as label and value rows; empty values are skipped. */
  function facts(step: Step, join?: string): [string, ReactNode][] {
    const actor = agentOf(step);
    const reach = serves(graph, step.id);
    const at = settledAt(graph, step.id);
    const ai = step.type === "read" || step.type === "write";
    const rows: [string, ReactNode][] = [
      ["Step type", kindOf(step, reach)],
      ...((at && lane?.facts(at)) || []),
      ...stepFacts(step, graph.steps, join),
      [
        answers(step).yes + " when",
        step.condition && <p>{rulesText(step, graph.steps)}</p>,
      ],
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
      ["Runs on", ai && place],
      [
        "Works on",
        (step.type === "read" || step.type === "define") &&
          worksOnText(graph, step, p.branch),
      ],
      ["Starts from", step.type === "write" && startOf(step, reach, p.branch)],
      ["Pushes to", step.type === "write" && pushesTo(step, reach, p.branch)],
      [
        "Limits",
        step.type === "write" &&
          (step.timeLimit ?? 180) +
            " minutes" +
            (step.tokenLimit
              ? " · " + step.tokenLimit.toLocaleString("en") + " model tokens"
              : ""),
      ],
      [
        step.type === "command"
          ? "Command"
          : step.type === "deployment"
            ? "Environment"
            : step.type === "approval"
              ? "Question"
              : step.type === "notify"
                ? "Message"
                : "Task",
        step.instructions?.trim() &&
          (step.type === "command" ? (
            <pre>{step.instructions}</pre>
          ) : (
            <p>{step.instructions}</p>
          )),
      ],
      [
        answers(step).yes + " when",
        ai && step.criteria?.trim() && <p>{step.criteria}</p>,
      ],
      ["Wait", step.type === "wait" && (step.delayMinutes ?? 0) + " minutes"],
      [
        "Check",
        step.check &&
          "every " +
            step.check.interval +
            " min, for up to " +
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
        {(step.type === "read" || step.type === "write") && !problem && (
          <PromptPreview
            key={JSON.stringify([step, actor?.version])}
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
              Run #{run.id}
              {run.version !== p.workflow && " · v" + run.version} ·{" "}
              {outcome(run)}
            </button>
          )}
          {!problem && canTry(step.type) && serves(graph, step.id).pulls && (
            <button onClick={() => tryStep(step)}>Test this step</button>
          )}
          <button onClick={() => onDiscuss(step, trigger)}>
            Discuss this step
          </button>
          {lane && settledAt(graph, step.id) && (
            <>
              <button onClick={lane.open}>Show requests</button>
              <button onClick={lane.settings}>Slack settings</button>
            </>
          )}
        </div>
      </div>
    );
  }
  const pulls = !!graph.entry || mergeTriggers(graph).length > 0;
  const sample =
    fresh &&
    graph.steps.find(
      (s) => s.type === "read" && serves(graph, s.id).opened && !denied(s),
    );
  const tested = sample ? byHand(runs, p.workflow, sample.id) : undefined;
  const gate = graph.steps.find((s) => settledAt(graph, s.id) === "gate");
  const define = graph.steps.find((s) => s.id === graph.slack);
  const follows = gate ? gate.yes || gate.no : define?.yes;
  return (
    <section className="wf">
      <div className="wfHead">
        <div>
          <small>
            {p.workflow ? "v" + p.workflow : "No workflow"} ·{" "}
            {startsWithWorkflow(p)
              ? "Automation starts with it"
              : !p.enabled
                ? "Automation off"
                : pulls
                  ? "Watching pull requests"
                  : "Automation on"}
          </small>
        </div>
        {!!p.enabled && <CheckGitHub key={p.repo} repo={p.repo} />}
        {p.workflow > 0 && pulls && (
          <WorkflowTrial
            key={p.workflow}
            repo={p.repo}
            version={p.workflow}
            enabled={!!p.enabled}
            graph={graph}
            started={trialStarted ?? select}
          />
        )}
        <button onClick={settings}>Project settings</button>
      </div>
      {sample && (
        <div className="wfSample" role="group" aria-label="Try the workflow">
          <div>
            <h3>
              {!tested
                ? "Your workflow is saved. See what it does."
                : pending(tested)
                  ? "Your first agent is at work"
                  : tested.answer === null
                    ? "The test stopped without a result"
                    : "Your first result is here: " + outcome(tested)}
            </h3>
            <p>
              {!tested
                ? `Test “${sample.name}” on a pull request that is already open. Nothing is posted to GitHub.`
                : pending(tested)
                  ? `“${sample.name}” looks at ${subject(tested.number)}. Follow it on the map, or watch each of its steps.`
                  : tested.answer === null
                    ? "Open it to see why. Then you can test the step again from there."
                    : `“${sample.name}” has finished ${subject(tested.number)}. This was a test, so nothing was posted to GitHub.`}
            </p>
          </div>
          {tested ? (
            <button className="primary" onClick={() => select(tested.id)}>
              {pending(tested)
                ? "Watch it work"
                : tested.answer === null
                  ? "See what happened"
                  : "Read the result"}
            </button>
          ) : (
            <button className="primary" onClick={() => tryStep(sample, true)}>
              Choose a pull request
            </button>
          )}
          <button onClick={() => setFresh(false)}>
            {tested ? "Close" : "Not now"}
          </button>
        </div>
      )}
      {graph.steps.length > 0 && (
        <WorkflowMap
          graph={graph}
          version={p.workflow}
          runs={runs}
          denied={denied}
          detail={detail}
          picked={picked}
          selectRun={select}
          lane={lane}
          held={follows && !p.enabled ? "Automation is off" : ""}
          finder={finder}
          branch={p.branch}
          spotlight={sample ? sample.id : undefined}
        />
      )}
      {!p.workflow && (
        <div className="wfBlank">
          <h3>No workflow yet</h3>
          <p>
            {graph.slack
              ? "An approved request ends here. Tell the Assistant which steps should follow it, or what to check on pull requests."
              : "Tell the Assistant when this project’s workflow should start and what it should check."}{" "}
            You review every change before it is saved.
          </p>
          {!assistantOpen && (
            <button className="primary" onClick={() => onDiscuss()}>
              Describe your workflow
            </button>
          )}
        </div>
      )}
      {!p.workflow && (
        <WorkflowTemplates
          project={p}
          graph={graph}
          agents={agents}
          library={library}
        />
      )}
    </section>
  );
}

/** Looks for new pull requests and commits without waiting for the next scan. */
function CheckGitHub({ repo }: { repo: string }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);
  async function check() {
    setBusy(true);
    setNote("");
    setFailed(false);
    try {
      const response = await fetch("/api/v1/projects/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.error)
        throw Error(result.error || "Cannot check GitHub. Try again.");
      setNote(
        result.started
          ? "Started " +
              result.started +
              (result.started === 1 ? " new run." : " new runs.")
          : result.first
            ? "Open pull requests recorded. Their next commit starts a run."
            : "No new commits.",
      );
    } catch (e) {
      setFailed(true);
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {note && <small role={failed ? "alert" : "status"}>{note}</small>}
      <button disabled={busy} onClick={() => void check()}>
        {busy ? "Checking…" : "Check GitHub"}
      </button>
    </>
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
              ...step.identity?.config,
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
