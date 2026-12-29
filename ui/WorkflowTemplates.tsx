import { useState } from "react";
import { AgentEditor, agentNamed, config, type AgentProps } from "./Agents";
import { describeAgentModel } from "./model";
import { requestEntry, settledAt } from "./RequestLane";
import {
  copyStep,
  stepTemplate,
  templates,
  type WorkflowTemplate,
} from "./templates";
import { kindOf, serves, type Graph } from "./Workflow";
import "./workflow-templates.css";

export type Library = Pick<
  AgentProps,
  "busy" | "send" | "fallback" | "computers"
>;
type Props = {
  project: { repo: string; enabled: number | null };
  graph: Graph;
  agents: AgentProps["agents"];
  library: Library;
};

const starts = {
  pull: "Pull request",
  merge: "Merge",
  slack: "Slack request",
  issue: "GitHub issue",
  schedule: "Schedule",
};
const NEW = "@new";

function build(
  template: WorkflowTemplate,
  graph: Graph,
  branch: string,
  label: string,
  time: string,
  zone: string,
  actor: (role: string) => string | undefined,
): Graph {
  const steps = template.steps.map((step) =>
    copyStep(step, actor(stepTemplate(step.template)?.role ?? "")),
  );
  const entry = steps[0].id;
  if (template.trigger === "issue")
    return {
      entry: "",
      steps,
      triggers: [{ on: "issue", id: "ready", entry, label }],
    };
  if (template.trigger === "schedule")
    return {
      entry: "",
      steps,
      triggers: [{ on: "schedule", id: "daily", entry, time, zone }],
    };
  if (template.trigger === "pull") return { entry, steps };
  if (template.trigger === "merge")
    return { entry: "", merged: [{ branch, entry }], steps };
  // The work of a Slack request starts behind the channel's approval.
  const before = graph.steps.map((s) =>
    settledAt(graph, s.id) === "gate" ? { ...s, yes: entry } : s,
  );
  return { entry: "", triggers: graph.triggers, steps: [...before, ...steps] };
}

/** Starting points for a project that has no workflow yet. */
export function WorkflowTemplates({ project, graph, agents, library }: Props) {
  const [picked, pick] = useState<WorkflowTemplate>();
  // Agent names, because a new agent has no ID here before the next refresh.
  const [chosen, choose] = useState<Record<string, string>>({});
  const [creating, create] = useState<string>();
  const [label, setLabel] = useState("ready-for-dev");
  const [time, setTime] = useState("02:00");
  const [zone, setZone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "",
  );
  const [branch, setBranch] = useState("main");

  if (!picked)
    return (
      // The map of a Slack path keeps the free height of the page.
      <details className="wfTemplates" open={!graph.steps.length}>
        <summary>Or start from a template</summary>
        <ul role="list">
          {templates.workflows
            .filter((t) => t.trigger !== "slack" || requestEntry(graph))
            .map((t) => (
              <li key={t.name}>
                <button onClick={() => pick(t)}>
                  <b>{t.name}</b>
                  <small>{starts[t.trigger]}</small>
                  <span>{t.about}</span>
                </button>
              </li>
            ))}
        </ul>
      </details>
    );

  if (creating)
    return (
      <div className="wfTemplates">
        <h3>New agent</h3>
        <AgentEditor
          {...library}
          agents={agents}
          template={creating}
          close={(name) => {
            if (name) choose({ ...chosen, [creating]: name });
            create(undefined);
          }}
        />
      </div>
    );

  const roles = new Map<string, string[]>();
  for (const step of picked.steps) {
    const source = stepTemplate(step.template);
    if (!source) continue;
    roles.set(source.role, [...(roles.get(source.role) ?? []), step.name]);
  }
  const agentFor = (role: string) => agentNamed(agents, chosen[role] ?? role);
  const flow = build(
    picked,
    graph,
    branch.trim(),
    label.trim(),
    time,
    zone.trim(),
    (role) => agentFor(role)?.id,
  );
  const ready = [...roles.keys()].every(agentFor);
  return (
    <form
      className="wfTemplates agentEdit"
      onSubmit={(e) => {
        e.preventDefault();
        library.send(
          "workflows",
          { repo: project.repo, version: 0, flow },
          () => pick(undefined),
        );
      }}
    >
      <h3>{picked.name}</h3>
      <p>{picked.about}</p>
      <ol>
        {picked.steps.map(({ id }) => {
          const step = flow.steps.find((s) => s.id === id)!;
          return (
            <li key={id}>
              {step.name}
              <small>{kindOf(step, serves(flow, id))}</small>
            </li>
          );
        })}
      </ol>
      {picked.trigger === "issue" && (
        <>
          <label>
            Existing GitHub label
            <input
              required
              pattern="[^,]+"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <small>Issues that already have it do not start.</small>
        </>
      )}
      {picked.trigger === "schedule" && (
        <>
          <label>
            Every day at
            <input
              required
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
            />
          </label>
          <label>
            Time zone
            <input
              required
              value={zone}
              onChange={(e) => setZone(e.target.value)}
            />
          </label>
        </>
      )}
      {picked.trigger === "merge" && (
        <label>
          After a merge to
          <input
            required
            maxLength={200}
            pattern="[A-Za-z0-9._\/\-]+"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
          />
        </label>
      )}
      {[...roles].map(([role, steps]) => (
        <label key={role}>
          Agent for {steps.join(", ")}
          <select
            required
            value={agentFor(role)?.name ?? ""}
            onChange={(e) =>
              e.target.value === NEW
                ? create(role)
                : choose({ ...chosen, [role]: e.target.value })
            }
          >
            <option value="">Select an agent</option>
            {agents.map((a) => (
              <option key={a.id} value={a.name}>
                {a.name} · {describeAgentModel(config(a))}
              </option>
            ))}
            {!agentNamed(agents, role) && (
              <option value={NEW}>New agent · {role}…</option>
            )}
          </select>
        </label>
      ))}
      <small>
        {project.enabled == null
          ? "Saving starts automation. To start it later, choose Manual under Settings first."
          : "Saving starts nothing. This project is manual until you start automation under Settings."}{" "}
        Ask Assistant to change any step later.
      </small>
      <div className="buttons">
        <button className="primary" disabled={library.busy || !ready}>
          Save workflow
        </button>
        <button type="button" onClick={() => pick(undefined)}>
          Back
        </button>
      </div>
    </form>
  );
}
