import { jiraText } from "./Jira";
import { scheduleText } from "./schedules";
import { useMemo } from "react";
import { Facts, StepDetails } from "./StepDetails";
import type { Graph, Step } from "./Workflow";
import { answers } from "./steps";
import { WorkflowMap } from "./WorkflowMap";
import "./workflow-draft.css";

type Props = {
  flow: Graph;
  triggerInfo?: import("./Workflow").TriggerInfo[];
  version: number;
  /** What the draft changes, by the names of its steps. */
  changes?: string[];
  /** The workflow that the draft replaces. */
  saved?: string | null;
  repo: string;
  /** How and where the project’s jobs run. */
  place: string;
  /** The sign for that. */
  sign?: string;
  /** The repository's default branch, once GitHub named it. */
  branch?: string | null;
  /** The agent that finds authors in Slack who are not linked yet. */
  finder?: string;
  slackChannels?: string;
  discuss: (id: string, name: string, trigger: string) => void;
  picked: (step?: Step, trigger?: string) => void;
};

const noProblem = () => "";
const noRun = () => {};

// The workflow pending in the conversation, drawn with the saved workflow's
// map. It has no runs: nothing here is applied or started.
export function WorkflowDraft({
  flow,
  triggerInfo,
  version,
  changes,
  saved,
  repo,
  place,
  sign,
  branch,
  finder,
  slackChannels,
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
      ...(flow.triggers ?? [])
        .filter((t) => t.entry === step.id)
        .map((t) =>
          t.on === "slack"
            ? "Slack request"
            : t.on === "issue"
              ? "issue labeled " + t.label
              : t.on === "jira"
                ? "Jira issue in " + jiraText(t)
                : t.on === "branch"
                  ? "new commits on " + t.branch
                  : scheduleText(t),
        ),
      ...(flow.merged ?? [])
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

  function detail(
    step: Step,
    _latest: unknown,
    trigger: string,
    join?: string,
  ) {
    const n = flow.steps.indexOf(step);
    return (
      <div
        className="wfdStep stepDetails"
        role="group"
        aria-label={"Draft step " + (n + 1) + " details"}
      >
        <StepDetails
          graph={flow}
          step={step}
          agent={step.identity ?? "No agent chosen"}
          place={place}
          branch={branch}
          actions={
            <button onClick={() => discuss(step.id, step.name, trigger)}>
              Discuss this step
            </button>
          }
        >
          <h4>Connections</h4>
          <Facts rows={links(step, join)} className="sdRows" />
        </StepDetails>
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
          place={place}
          sign={sign}
          graph={flow}
          triggerInfo={triggerInfo}
          version={version}
          runs={[]}
          denied={noProblem}
          detail={detail}
          picked={picked}
          mark={mark}
          selectRun={noRun}
          finder={finder}
          slackChannels={slackChannels}
          branch={branch}
        />
      ) : (
        <p className="wfdEmpty">This draft has no steps yet.</p>
      )}
    </section>
  );
}
