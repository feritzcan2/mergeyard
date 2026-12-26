import { mergeTriggers } from "./WorkflowMap";
import { describeAgentModel } from "./ModelChoice";
import type { Impact } from "./LibraryImpact";
import { rulesText, kinds, type Graph, type Step } from "./Workflow";

type Operation =
  | { type: "automation"; watch: boolean; publish: boolean }
  | { type: "developers" | "draftAccess" | "setupRunner" }
  | { type: "runnerLimit"; max: number }
  | { type: "assignment"; number: number; question: string }
  | { type: "stepTrial"; number: number; step: string }
  | { type: "cancelRun" | "retryRun"; id: number };

export type AssistantChange =
  | { kind: "workflow"; version: number; flow: Graph }
  | { kind: "project"; operation: Operation };

type PlanStep = Step & {
  branches?: string[];
  join?: string;
  outputs?: Record<string, string>;
  subflow?: { name: string; version: number; instance: string; source: string };
};

// An omitted route inside a parallel branch returns to its innermost join.
function destinations(steps: PlanStep[]) {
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

  function routes(step: PlanStep) {
    if (step.branches?.length)
      return (
        "In parallel · " +
        step.branches.map(name).join(", ") +
        " · Join at " +
        name(step.join)
      );
    const join = joins.get(step.id);
    const next = (id: string | null) =>
      id ? name(id) : join ? "Join at " + name(join) : "End";
    if (["wait", "notify", "proposal"].includes(step.agent))
      return "Next → " + next(step.yes);
    if (!step.yes && !step.no)
      return join ? "Join at " + name(join) : "Ends here";
    return "Yes → " + next(step.yes) + " · No → " + next(step.no);
  }
  return { name, routes };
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
          <b>Monitoring {op.watch ? "on" : "off"}</b>
          <p>Publication {op.publish ? "on" : "off"}</p>
        </>
      );
    case "developers":
    case "draftAccess":
      return (
        <>
          <b>
            {op.type === "developers"
              ? "Excluded GitHub accounts"
              : "Draft access"}
          </b>
          {lists?.map((items, i) => (
            <p key={i}>
              {i ? "After" : "Before"} · {items.join(", ") || "None"}
            </p>
          ))}
        </>
      );
    case "setupRunner":
      return <b>Set up the project runner</b>;
    case "runnerLimit":
      return (
        <b>
          Allow up to {op.max} concurrent {op.max === 1 ? "job" : "jobs"}
        </b>
      );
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
          Try {op.step} on PR #{op.number}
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

export function AssistantSummary({
  change,
  impact,
}: {
  change: AssistantChange;
  impact: Impact;
}) {
  if (change.kind === "project")
    return <ProjectAction op={change.operation} lists={impact.lists} />;
  const { entry } = change.flow;
  const steps: PlanStep[] = change.flow.steps;
  const merges = mergeTriggers(change.flow);
  const { name, routes } = destinations(steps);
  return (
    <>
      <b>Proposed workflow v{change.version + 1}</b>
      <p>Pull request · {entry ? name(entry) : "Off"}</p>
      {merges.length === 0 ? (
        <p>After merge · Off</p>
      ) : (
        merges.map((m) => (
          <p key={m.branch}>
            After merge · {m.branch} → {name(m.entry)}
          </p>
        ))
      )}
      {steps.map((s, i) => (
        <div className="proposalStep" key={s.id}>
          <strong>
            {i + 1}. {s.name}
          </strong>
          <small>{kinds[s.agent]}</small>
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
          {s.criteria && <p>Yes when · {s.criteria}</p>}
          {s.path && <p>Source · {s.path}</p>}
          {s.project && <p>Test project · {s.project}</p>}
          {s.delayMinutes && (
            <p>
              Wait {s.delayMinutes}{" "}
              {s.delayMinutes === 1 ? "minute" : "minutes"}
            </p>
          )}
          {s.check && (
            <p>
              Every {s.check.interval} min for up to {s.check.timeout} min
              {s.agent === "newrelic" &&
                " · Account " + s.check.account + " (" + s.check.region + ")"}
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
          {s.exclusive && <p>Uses the whole runner</p>}
          {s.publish && <p>May post a GitHub review</p>}
          {s.retry && (
            <p>
              On No, retry via {name(s.retry.target)} up to {s.retry.limit}×
            </p>
          )}
          <small>{routes(s)}</small>
        </div>
      ))}
    </>
  );
}
