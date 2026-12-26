import { mergeTriggers } from "./WorkflowMap";
import { describeAgentModel } from "./ModelChoice";
import type { Impact } from "./LibraryImpact";
import { rulesText, kinds, type Graph } from "./Workflow";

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
  const { steps, entry } = change.flow;
  const merges = mergeTriggers(change.flow);
  const name = (id?: string | null) =>
    steps.find((s) => s.id === id)?.name ?? "End";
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
          {s.exclusive && <p>Uses the whole runner</p>}
          {s.publish && <p>May post a GitHub review</p>}
          {s.retry && (
            <p>
              On No, retry via {name(s.retry.target)} up to {s.retry.limit}×
            </p>
          )}
          <small>
            {s.agent === "wait"
              ? "Next → " + name(s.yes)
              : s.yes || s.no
                ? "Yes → " + name(s.yes) + " · No → " + name(s.no)
                : "Ends here"}
          </small>
        </div>
      ))}
    </>
  );
}
