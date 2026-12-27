import { useMemo, type ReactNode } from "react";
import { describeAgentModel } from "./model";
import {
  rulesText,
  stepFacts,
  kindOf,
  serves,
  startOf,
  pushesTo,
  worksOnText,
  type Graph,
  type Step,
} from "./Workflow";
import { answers } from "./steps";
import { WorkflowMap, mergeTriggers } from "./WorkflowMap";
import "./workflow-draft.css";

type Props = {
  flow: Graph;
  version: number;
  /** What the draft changes, by the names of its steps. */
  changes?: string[];
  /** The workflow that the draft replaces. */
  saved?: string | null;
  repo: string;
  /** How and where the project’s jobs run. */
  place: string;
  /** The repository's default branch, once GitHub named it. */
  branch?: string | null;
  /** The agent that finds authors in Slack who are not linked yet. */
  finder?: string;
  discuss: (id: string, name: string, trigger: string) => void;
  picked: (step?: Step, trigger?: string) => void;
};

const noProblem = () => "";
const noRun = () => {};

// The workflow pending in the conversation, drawn with the saved workflow's
// map. It has no runs: nothing here is applied or started.
export function WorkflowDraft({
  flow,
  version,
  changes,
  saved,
  repo,
  place,
  branch,
  finder,
  discuss,
  picked,
}: Props) {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const name = (id: string) => byId.get(id)?.name ?? "Unavailable step · " + id;
  const count = flow.steps.length;
  const before = useMemo(
    () =>
      new Set(
        saved ? (JSON.parse(saved) as Graph).steps.map((step) => step.id) : [],
      ),
    [saved],
  );
  // In a first workflow every step is new.
  const mark = (step: Step) =>
    version && changes?.includes(step.name)
      ? before.has(step.id)
        ? "Changed"
        : "New"
      : "";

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
    if (step.type === "parallel") return rows;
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
      step.type === "wait" ||
      step.type === "define" ||
      step.type === "notify"
    )
      rows.push(["Next", destination(step.yes)]);
    else {
      rows.push([answers(step).yes, destination(step.yes)]);
      rows.push([
        answers(step).no,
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
    const ai = step.type === "read" || step.type === "write";
    const code = step.type === "command";
    const text = step.instructions?.trim();
    const reach = serves(flow, step.id);
    const rows: [string, ReactNode][] = [
      ["Step type", kindOf(step, reach)],
      ...stepFacts(step, flow.steps),
      [
        answers(step).yes + " when",
        step.condition && <p>{rulesText(step, flow.steps)}</p>,
      ],
      [
        "Agent",
        ai &&
          (step.identity
            ? step.identity.name +
              " · " +
              describeAgentModel(step.identity.config)
            : "No agent chosen"),
      ],
      [
        "Saved step",
        step.origin &&
          (step.origin.linked ? "Linked to " : "Copied from ") +
            step.origin.name +
            " · v" +
            step.origin.version,
      ],
      ["Runs on", ai && place],
      ["Runs alone", step.exclusive && "On its computer"],
      [
        "Works on",
        (step.type === "read" || step.type === "define") &&
          worksOnText(flow, step, branch),
      ],
      ["Starts from", step.type === "write" && startOf(step, reach, branch)],
      ["Pushes to", step.type === "write" && pushesTo(step, reach, branch)],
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
        text && (code ? <pre>{text}</pre> : <p>{text}</p>),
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
        <strong>Draft · not saved</strong>
        <span>
          {repo} · {count} {count === 1 ? "step" : "steps"}.{" "}
          {version
            ? "Workflow v" + version + " stays in use until you save this one."
            : "Nothing runs until you save it."}
        </span>
      </div>
      {count ? (
        <WorkflowMap
          graph={flow}
          version={version}
          runs={[]}
          denied={noProblem}
          detail={detail}
          picked={picked}
          mark={mark}
          selectRun={noRun}
          finder={finder}
          branch={branch}
        />
      ) : (
        <p className="wfdEmpty">This draft has no steps yet.</p>
      )}
    </section>
  );
}
