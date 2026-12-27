import type { ReactNode } from "react";
import { describeAgentModel } from "./ModelChoice";
import {
  rulesText,
  stepFacts,
  kindOf,
  serves,
  startOf,
  type Graph,
  type Step,
} from "./Workflow";
import { WorkflowMap, mergeTriggers } from "./WorkflowMap";
import "./workflow-draft.css";

type Props = {
  flow: Graph;
  version: number;
  repo: string;
  discuss: (id: string, name: string, trigger: string) => void;
};

const noProblem = () => "";
const noRun = () => {};

// The workflow pending in the conversation, drawn with the saved workflow's
// map. It has no runs: nothing here is applied or started.
export function WorkflowDraft({ flow, version, repo, discuss }: Props) {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const name = (id: string) => byId.get(id)?.name ?? "Unavailable step · " + id;
  const count = flow.steps.length;

  function links(step: Step, join?: string) {
    const end = join ? "Join at “" + name(join) + "”" : "Ends here";
    const destination = (id: string | null) =>
      id && id !== join ? name(id) : end;
    const rows: [string, string][] = [];
    const starts = [
      flow.entry === step.id && "pull request opened or updated",
      flow.slack === step.id && "Slack request",
      ...mergeTriggers(flow)
        .filter((m) => m.entry === step.id)
        .map((m) => "merge to " + m.branch),
    ].filter(Boolean);
    if (starts.length) rows.push(["Starts on", starts.join(", ")]);
    const fork = flow.steps.find((s) => s.join === step.id);
    const from = flow.steps
      .filter(
        (s) =>
          s.id !== step.id &&
          (s.yes === step.id ||
            s.no === step.id ||
            s.retry?.target === step.id ||
            s.branches?.includes(step.id)),
      )
      .map((s) => s.name);
    if (fork?.branches)
      rows.push(["After all", fork.branches.map(name).join(", ")]);
    else if (from.length) rows.push(["Comes from", from.join(", ")]);
    if (step.agent === "parallel") return rows;
    if (
      join &&
      !step.retry &&
      (!step.yes || step.yes === join) &&
      (!step.no || step.no === join)
    ) {
      rows.push(["Branch joins", name(join)]);
      return rows;
    }
    if (
      step.agent === "wait" ||
      step.agent === "define" ||
      step.agent === "notify" ||
      step.agent === "proposal"
    )
      rows.push(["Next", destination(step.yes)]);
    else {
      rows.push(["Yes", destination(step.yes)]);
      rows.push([
        "No",
        step.retry
          ? name(step.retry.target) +
            ", up to " +
            step.retry.limit +
            (step.retry.limit === 1 ? " time" : " times") +
            ". Then: " +
            destination(step.no)
          : destination(step.no),
      ]);
    }
    return rows;
  }

  function facts(step: Step) {
    const ai = step.agent === "read" || step.agent === "write";
    const code = step.agent === "command" || step.agent === "newrelic";
    const text = step.instructions?.trim();
    const reach = serves(flow, step.id);
    const rows: [string, ReactNode][] = [
      ["Step type", kindOf(step, reach)],
      ...stepFacts(step, flow.steps),
      ["Yes when", step.condition && <p>{rulesText(step, flow.steps)}</p>],
      [
        "Agent",
        ai &&
          (step.identity
            ? step.identity.name +
              " · " +
              describeAgentModel(step.identity.config)
            : "No agent chosen"),
      ],
      ["Starts from", step.agent === "write" && startOf(step, reach)],
      ["Only file", step.agent === "write" && step.path],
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
            ? "Query"
            : step.agent === "deployment"
              ? "Environment"
              : step.agent === "approval"
                ? "Question"
                : step.agent === "notify"
                  ? "Message"
                  : "Task",
        text === "@check" ? (
          <p>The project’s saved check</p>
        ) : (
          text && (code ? <pre>{text}</pre> : <p>{text}</p>)
        ),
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
      ["Reads from", !!step.inputs?.length && step.inputs.map(name).join(", ")],
    ];
    return rows.filter((row) => row[1]);
  }

  function detail(
    step: Step,
    _latest: unknown,
    trigger: string,
    join?: string,
  ) {
    const n = flow.steps.indexOf(step);
    return (
      <div
        className="wfdStep"
        role="group"
        aria-label={"Draft step " + (n + 1) + " details"}
      >
        <h3>{step.name}</h3>
        <dl>
          {facts(step).map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <h4>Connections</h4>
        <dl>
          {links(step, join).map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <div className="wfdActions">
          <button onClick={() => discuss(step.id, step.name, trigger)}>
            Discuss this step
          </button>
        </div>
      </div>
    );
  }

  return (
    <section className="wfDraft" aria-label={"Workflow draft for " + repo}>
      <div className="wfdNote" role="note">
        <strong>Draft · not applied</strong>
        <span>
          {repo} · {count} {count === 1 ? "step" : "steps"}.{" "}
          {version
            ? "Saved workflow v" + version + " is still the one in use."
            : "This project has no saved workflow yet."}{" "}
          No runs will start from this draft.
        </span>
      </div>
      {count ? (
        <WorkflowMap
          graph={flow}
          version={version}
          runs={[]}
          denied={noProblem}
          detail={detail}
          selectRun={noRun}
        />
      ) : (
        <p className="wfdEmpty">This draft has no steps yet.</p>
      )}
    </section>
  );
}
