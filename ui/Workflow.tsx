import { config, type AgentRow } from "./Agents";
import { startsWithWorkflow } from "./Automation";
import { describeAgentModel, type AgentModel } from "./model";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { settledAt, type Lane, requestEntry, watched } from "./RequestLane";
import { StepDetails } from "./StepDetails";
import "./workflow.css";
import { outcome, subject } from "./RunChain";
import { WorkflowMap, type MapRun, byHand, pending } from "./WorkflowMap";
import {
  codeText,
  kinds,
  startOn,
  ruleText,
  worksOn,
  type Labels,
} from "./steps";
import { OnlyGit } from "./GitSource";
import { canTry, WorkflowTrial } from "./WorkflowTrial";
import { WorkflowTemplates, type Library } from "./WorkflowTemplates";
export type Profile = {
  canUndo?: number;
  name: string;
  version: number;
  body: string;
};
/** A person or a channel, or whoever has the role in the task then. */
type Recipient = { integration: "slack" } & (
  { team: string; id: string; name: string } | { role: "owner" | "developer" }
);
export const recipientOf = (to: Recipient) =>
  "role" in to ? "the task’s " + to.role : to.name;
export type Reply = { type: "text" } | { type: "choice"; choices: string[] };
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
  recipient?: Recipient;
  /** What an approval wants to hear besides Yes or No. */
  reply?: Reply;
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
export type TriggerInfo = {
  id: string;
  description: string;
  next?: number | null;
  issuesAccessMissing?: boolean;
  problem?: string | null;
};
export type Trigger = { id: string; entry: string } & (
  | {
      on: "schedule";
      time?: string;
      every?: number;
      zone: string;
      days?: string[];
    }
  | { on: "issue"; label: string }
  /** New commits, in a project with only a Git address. */
  | { on: "branch"; branch: string }
  /** A label on an open issue in one project of Jira. */
  | { on: "jira"; project: string; label: string; component?: string }
  /** A mention in a linked channel. The entry is the define step. */
  | { on: "slack" }
);
/** The triggers whose work the server looks for itself. */
export type Watched = Exclude<Trigger, { on: "slack" }>;
export type Graph = {
  triggers?: Trigger[];
  merged?: MergeTrigger[];
  entry: string;
  steps: Step[];
};
type Props = {
  agents: AgentRow[];
  /** The agent that finds authors in Slack who are not linked yet. */
  finder?: string;
  /** How and where the project’s jobs run. */
  place: string;
  /** The sign for that. */
  sign?: string;
  project: {
    repo: string;
    enabled: number | null;
    workflow: number;
    graph: string | null;
    triggerInfo?: TriggerInfo[];
    /** The repository's default branch, once GitHub named it. */
    branch?: string | null;
    source?: unknown;
  };
  runs: MapRun[];
  select: (id: number) => void;
  busy: boolean;
  runNow: (id: string) => void;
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
  sources?: Trigger[];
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
  const sources = watched(graph).filter((t) => reaches([t.entry]));
  const requests = reaches([requestEntry(graph)]);
  const opened = reaches([graph.entry]);
  const merged = [
    ...new Set(
      (graph.merged ?? [])
        .filter((m) => reaches([m.entry]))
        .map((m) => m.branch),
    ),
  ];
  return {
    requests,
    opened,
    merged,
    gate: settledAt(graph, id) === "gate",
    sources,
    pulls: (!requests && !sources.length) || opened || merged.length > 0,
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
          (step.recipient
            ? " · " + recipientOf(step.recipient)
            : !requests
              ? " · DM to PR author"
              : pulls
                ? " · DM or request thread"
                : " · Request thread")
        : step.type === "approval" && step.recipient
          ? kinds.approval + " · " + recipientOf(step.recipient)
          : kinds[step.type];
/** The branch a coding step works on, for each kind of work that reaches it. */
function branches(
  step: Step,
  { pulls, requests, sources = [], opened = pulls, merged = [] }: Serves,
  main?: string | null,
): [label: string, branch: string][] {
  if (step.startFrom && step.startFrom !== "@target")
    return [["", step.startFrom]];
  const lanes: [string, string][] = [];
  const watch = sources.flatMap((s) => (s.on === "branch" ? [s.branch] : []));
  if (watch.length) lanes.push(["For new commits", watch.join(" or ")]);
  if (sources.length > watch.length)
    lanes.push([
      "For issues or schedules",
      main || "the repository's default branch",
    ]);
  if (opened || !(requests || merged.length || sources.length))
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
    trigger: { branch?: string; slack?: boolean; source?: Watched },
  ) => {
    const code = worksOn(graph.steps, entry, step, trigger, main);
    if (code) lanes.push([label, codeText(code)]);
  };
  add("", graph.entry, {});
  for (const m of graph.merged ?? [])
    add("After a merge", m.entry, { branch: m.branch });
  add("For a Slack request", requestEntry(graph), { slack: true });
  for (const source of watched(graph))
    add(
      source.on === "issue" || source.on === "jira"
        ? "For issues"
        : source.on === "branch"
          ? "For new commits"
          : "On schedule",
      source.entry,
      {
        source,
      },
    );
  return said(lanes);
}
/** Where a coding agent's commits go. Work returns to the branch it began on. */
export function pushesTo(
  step: Step,
  reach: Serves = { pulls: true, requests: false },
  main?: string | null,
  onlyGit = false,
) {
  if (step.pushToBranch && !reach.requests) return "The PR's own branch";
  const lanes = branches(step, reach, main);
  if (onlyGit) return "A new branch, for people to merge";
  return (
    "A new branch, with a draft PR into " +
    (lanes.length === 1 ? lanes[0][1] : "the branch that it started from")
  );
}
export function rulesText(step: Step, steps: Step[]) {
  if (!step.condition) return "";
  const { mode, rules } = step.condition;
  const rows = rules.map((r, i) => i + 1 + ". " + ruleText(r, steps));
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

export function Workflow({
  project: p,
  agents,
  finder,
  place,
  sign,
  runs,
  select,
  trialStarted,
  busy,
  runNow,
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
    const { pulls, requests, sources } = serves(graph, step.id);
    if (settledAt(graph, step.id) === "gate")
      return ["Decided in Slack, under the definition."];
    switch (step.type) {
      case "define":
        return ["Cannot change code, run commands or edit this workflow."];
      case "read":
        if (sources?.length)
          return [
            "Reads the code on the project's computer. File changes are thrown away.",
            step.publish
              ? "Posts a review on the pull request. Without one, issue and schedule reports stay in Runs."
              : "Posts nothing.",
          ];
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
            : p.source
              ? "Commits and pushes a new branch by itself. Later coding steps go on with the same branch."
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
        if (step.recipient)
          return [
            "Asks " +
              recipientOf(step.recipient) +
              " in a direct message in Slack. An administrator can also " +
              (step.reply ? "answer" : "decide") +
              " here.",
          ];
        return [
          requests
            ? "Decided by an administrator here, or by the channel’s approvers in the request’s thread."
            : "Decided by an administrator.",
        ];
      case "notify": {
        const included = step.inputs?.length
          ? ["Tells what the chosen earlier steps say about their results."]
          : [];
        if (step.recipient)
          return [
            "Sends a message to " + recipientOf(step.recipient) + " in Slack.",
            ...included,
            "A trial names the recipient and sends nothing. One PR or started piece of work receives at most three messages.",
          ];
        return [
          (pulls ? "Sends a Slack DM to the PR author" : "Writes") +
            (requests
              ? (pulls ? ", or writes" : "") + " in the request’s Slack thread"
              : "") +
            ".",
          ...included,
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
      }
      case "deployment":
        return ["Reads deployment status from GitHub for the exact commit."];
      case "wait":
        return ["Uses no access and no computer while waiting."];
    }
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
    const at = settledAt(graph, step.id);
    return (
      <div
        className="wfDetail stepDetails"
        role="group"
        aria-label={"Step " + (n + 1) + " details"}
      >
        <StepDetails
          graph={graph}
          step={step}
          join={join}
          agent={
            actor
              ? {
                  name: actor.name,
                  version: actor.version,
                  config: step.identity?.config ?? config(actor),
                }
              : step.actor
                ? "Unavailable agent"
                : "No agent chosen"
          }
          place={place}
          branch={p.branch}
          problem={problem}
          extra={at && lane?.facts(at)}
          access={access(step)}
          actions={
            <>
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
              {!problem &&
                canTry(step.type) &&
                serves(graph, step.id).pulls && (
                  <button onClick={() => tryStep(step)}>Test this step</button>
                )}
              <button onClick={() => onDiscuss(step, trigger)}>
                Discuss this step
              </button>
              {lane && at && (
                <>
                  <button onClick={lane.open}>Show requests</button>
                  <button onClick={lane.settings}>Slack settings</button>
                </>
              )}
            </>
          }
        />
        {(step.type === "read" || step.type === "write") && !problem && (
          <PromptPreview
            key={JSON.stringify([step, actor?.version])}
            step={step}
            repo={p.repo}
            start={previewOf(serves(graph, step.id))}
          />
        )}
      </div>
    );
  }
  const pulls = !!graph.entry || !!graph.merged?.length;
  const sample =
    fresh &&
    graph.steps.find(
      (s) => s.type === "read" && serves(graph, s.id).opened && !denied(s),
    );
  const tested = sample ? byHand(runs, p.workflow, sample.id) : undefined;
  const gate = graph.steps.find((s) => settledAt(graph, s.id) === "gate");
  const define = graph.steps.find((s) => s.id === requestEntry(graph));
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
        {!!p.enabled && !p.source && <CheckGitHub key={p.repo} repo={p.repo} />}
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
        <OnlyGit value={!!p.source}>
          <WorkflowMap
            place={place}
            sign={sign}
            graph={graph}
            triggerInfo={p.triggerInfo}
            scheduleAction={(id) => (
              <>
                <button
                  disabled={busy || !p.enabled}
                  onClick={(event) => {
                    if (event.detail > 1) return;
                    if (
                      confirm(
                        p.source
                          ? "Start a real run now? Agents can push a branch. The next planned start is skipped if this work is still going."
                          : "Start a real run now? Agents can push a branch and open a draft PR. The next planned start is skipped if this work is still going or its PR is open.",
                      )
                    )
                      runNow(id);
                  }}
                >
                  Run now
                </button>
                {!p.enabled && <p>Start automation first.</p>}
              </>
            )}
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
        </OnlyGit>
      )}
      {!p.workflow && (
        <div className="wfBlank">
          <h3>No workflow yet</h3>
          <p>
            {requestEntry(graph)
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

/** The one kind of start that a preview shows. */
function previewOf({ pulls, requests, sources }: Serves) {
  if (pulls) return {};
  if (requests) return { request: true as const };
  return sources?.length ? { source: sources[0].on } : {};
}
function PromptPreview({
  step,
  repo,
  start,
}: {
  step: Step;
  repo: string;
  /** What starts the work, where that is not a pull request. */
  start: { source?: string; request?: true };
}) {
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
        body: JSON.stringify({ repo, step, ...start }),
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
