import { answers } from "./steps";
import { WorkflowMap } from "./WorkflowMap";
import { describeAgentModel } from "./model";
import type { Impact } from "./LibraryImpact";
import type { SubflowChange } from "./Shared";
import {
  rulesText,
  kindOf,
  serves,
  startOf,
  type Graph,
  type Step,
} from "./Workflow";

type Operation =
  | { type: "automation"; watch: boolean }
  | { type: "developers" }
  | { type: "runsIn"; settings?: Record<string, string | null> }
  | { type: "outside"; plan: string }
  | { type: "assignment"; number: number; question: string }
  | { type: "stepTrial"; number: number; step: string }
  | { type: "slackChannel" | "removeSlackChannel"; name: string }
  | { type: "slackRecipient"; github: string }
  | { type: "slackFinder"; agent: string }
  | { type: "retryRequest"; id: number }
  | { type: "cancelRun" | "retryRun"; id: number };

export type AssistantChange =
  | { kind: "workflow"; version: number; flow: Graph }
  | { kind: "project"; operation: Operation };

// An omitted route inside a parallel branch returns to its innermost join.
function destinations(steps: Step[]) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const joins = new Map<string, string>();
  const name = (id?: string | null) =>
    id ? (byId.get(id)?.name ?? id) : "End";
  function walk(id: string | null | undefined, join: string) {
    if (!id || id === join || joins.has(id)) return;
    const step = byId.get(id);
    if (!step) return;
    joins.set(id, join);
    if (step.join) {
      walk(step.join, join);
    } else {
      walk(step.yes, join);
      walk(step.no, join);
      walk(step.retry?.target, join);
    }
  }
  for (const step of steps)
    if (step.join)
      for (const branch of step.branches ?? []) walk(branch, step.join);

  function routes(step: Step) {
    if (step.branches?.length)
      return (
        "In parallel · " +
        step.branches.map(name).join(", ") +
        " · Join at " +
        name(step.join)
      );
    const join = joins.get(step.id);
    const next = (id: string | null) =>
      join && (!id || id === join)
        ? "Join at " + name(join)
        : id
          ? name(id)
          : "Exit to caller";
    if (step.type === "notify" && !join && !step.yes) return "Ends here";
    if (["wait", "define", "notify"].includes(step.type))
      return "Next → " + next(step.yes);
    if (!step.yes && !step.no)
      return join
        ? "Join at " + name(join)
        : "Return " +
            answers(step).yes +
            " or " +
            answers(step).no +
            " to the calling workflow";
    const { yes, no } = answers(step);
    return yes + " → " + next(step.yes) + " · " + no + " → " + next(step.no);
  }
  return { name, routes };
}

export function slackLabel(op: Operation) {
  switch (op.type) {
    case "slackChannel":
      return "Slack channel · " + op.name;
    case "removeSlackChannel":
      return "Remove Slack channel · " + op.name;
    case "slackRecipient":
      return "Slack recipient · " + op.github;
    case "slackFinder":
      return "Who finds people in Slack";
    case "retryRequest":
      return "Retry Slack request #" + op.id;
  }
}

function Fields({ fields = [] }: Pick<Impact, "fields">) {
  if (!fields.length) return null;
  return (
    <dl className="impactFields">
      {fields.map(({ label, before, after }) => (
        <div key={label}>
          <dt>{label}</dt>
          {before && (
            <dd>
              <del>{before}</del>
            </dd>
          )}
          <dd>{after}</dd>
        </div>
      ))}
    </dl>
  );
}

function ProjectAction({
  op,
  lists,
}: {
  op: Operation;
  lists: Impact["lists"];
}) {
  switch (op.type) {
    case "automation":
      return (
        <>
          <b>Automation {op.watch ? "on" : "off"}</b>
          {op.watch && <p>Agents write to GitHub and messages go to Slack.</p>}
        </>
      );
    case "developers":
      return (
        <>
          <b>Excluded GitHub accounts</b>
          {lists?.map((items, i) => (
            <p key={i}>
              {i ? "After" : "Before"} · {items.join(", ") || "None"}
            </p>
          ))}
        </>
      );
    case "runsIn":
      return <b>How jobs of this project run</b>;
    case "outside":
      return <b>Work on the computer</b>;
    case "slackChannel":
    case "removeSlackChannel":
    case "slackRecipient":
    case "slackFinder":
    case "retryRequest":
      return <b>{slackLabel(op)}</b>;
    case "assignment":
      return (
        <>
          <b>Read-only task on PR #{op.number}</b>
          <pre>{op.question}</pre>
        </>
      );
    case "stepTrial":
      return (
        <b>
          Test {op.step} on PR #{op.number}
        </b>
      );
    case "cancelRun":
    case "retryRun":
      return (
        <b>
          {op.type === "cancelRun" ? "Cancel" : "Retry"} run #{op.id}
        </b>
      );
  }
}

// The details open in a small scrolling part of the page, below the map.
const revealStep = (panel: HTMLDivElement | null) =>
  panel?.scrollIntoView({ block: "nearest" });

export function AssistantSummary({
  change,
  impact,
  agentOf,
}: {
  change: Extract<AssistantChange, { kind: "project" }> | SubflowChange;
  impact: Impact;
  agentOf: (id: string) => Step["identity"];
}) {
  if (change.kind === "project")
    return (
      <>
        <ProjectAction op={change.operation} lists={impact.lists} />
        <Fields fields={impact.fields} />
      </>
    );
  if (!change.flow)
    return (
      <p>
        Removes the shared definition from the library. Existing runs keep their
        original settings.
      </p>
    );
  const { flow } = change;
  const { entry } = flow;
  const steps = change.flow.steps.map((step) =>
    !step.identity && step.actor
      ? { ...step, identity: agentOf(step.actor) }
      : step,
  );
  const { name, routes } = destinations(steps);
  const summary = (s: Step, i: number) => (
    <div className="proposalStep" key={s.id}>
      <strong>
        {i + 1}. {s.name}
      </strong>
      <small>{kindOf(s, serves(flow, s.id))}</small>
      {s.condition && <pre>{rulesText(s, steps)}</pre>}
      {s.identity && (
        <p>
          Agent · {s.identity.name} v{s.identity.version} ·{" "}
          {describeAgentModel(s.identity.config)}
        </p>
      )}
      {s.origin?.linked && (
        <p>
          Linked to {s.origin.name} v{s.origin.version}
        </p>
      )}
      {s.subflow && (
        <p>
          Subflow · {s.subflow.name} v{s.subflow.version}
        </p>
      )}
      {s.instructions && <pre>{s.instructions}</pre>}
      {s.criteria && (
        <p>
          {answers(s).yes} when · {s.criteria}
        </p>
      )}
      {(s.startFrom || (s.type === "write" && serves(flow, s.id).requests)) && (
        <p>Starts from · {startOf(s, serves(flow, s.id))}</p>
      )}
      {s.type === "write" && (
        <p>
          {s.pushToBranch
            ? "Pushes to the pull request’s own branch"
            : "Pushes a new branch and opens a draft PR"}
        </p>
      )}
      {s.delayMinutes && (
        <p>
          Wait {s.delayMinutes} {s.delayMinutes === 1 ? "minute" : "minutes"}
        </p>
      )}
      {s.check && (
        <p>
          Every {s.check.interval} min for up to {s.check.timeout} min
        </p>
      )}
      {s.inputs?.length ? (
        <p>Inputs · {s.inputs.map(name).join(", ")}</p>
      ) : null}
      {s.outputs && Object.keys(s.outputs).length > 0 && (
        <p>
          Outputs ·{" "}
          {Object.entries(s.outputs)
            .map(([field, type]) => field + " (" + type + ")")
            .join(", ")}
        </p>
      )}
      {s.onlyText && <p>Only its own text, no results</p>}
      {s.reply && (
        <p>
          Answer ·{" "}
          {s.reply.type === "text"
            ? "in their own words"
            : s.reply.choices.join(", ")}
        </p>
      )}
      {s.exclusive && <p>Runs alone on its computer</p>}
      {s.publish && serves(flow, s.id).pulls && (
        <p>The agent posts its review on GitHub</p>
      )}
      {s.publish && serves(flow, s.id).requests && (
        <p>May post its report in the request’s Slack thread</p>
      )}
      {s.retry && (
        <p>
          On {answers(s).no}, retry via {name(s.retry.target)} up to{" "}
          {s.retry.limit}×
        </p>
      )}
      <small>{routes(s)}</small>
    </div>
  );
  return (
    <>
      <p>
        This shared subflow has no trigger of its own. A workflow calls it at “
        {name(entry)}” and chooses where each exit leads.
      </p>
      {impact.projects.length > 0 && (
        <p>
          Linked workflows ·{" "}
          {impact.projects.map((p) => p.repo + " v" + p.version).join(", ")}
        </p>
      )}
      <WorkflowMap
        subflow={change.name}
        graph={{ entry, steps }}
        version={change.version}
        runs={[]}
        denied={() => ""}
        selectRun={() => {}}
        detail={(step) => (
          <div
            key={step.id}
            ref={revealStep}
            className="wfDetail"
            aria-label="Subflow step details"
            role="group"
          >
            {summary(step, steps.indexOf(step))}
          </div>
        )}
      />
      <details open>
        <summary>All step settings</summary>
        {steps.map(summary)}
      </details>
    </>
  );
}
