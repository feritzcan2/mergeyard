import { useState } from "react";
import { AgentEditor, canDraft, config, type AgentProps } from "./Agents";
import { draftPaths, type ProjectAccess } from "./DraftPolicy";
import { describeAgentModel } from "./model";
import { settledAt } from "./RequestLane";
import {
  copyStep,
  stepTemplate,
  templates,
  type WorkflowTemplate,
} from "./templates";
import { kindOf, serves, type Graph } from "./Workflow";
import "./workflow-templates.css";

export type Library = Pick<AgentProps, "busy" | "send" | "fallback">;
type Props = {
  project: ProjectAccess & { repo: string };
  graph: Graph;
  agents: AgentProps["agents"];
  library: Library;
  settings: () => void;
};

const starts = {
  pull: "Pull request",
  merge: "Merge",
  slack: "Slack request",
};
const NEW = "@new";

function build(
  template: WorkflowTemplate,
  graph: Graph,
  branch: string,
  actor: (role: string) => string | undefined,
): Graph {
  const steps = template.steps.map((step) =>
    copyStep(step, actor(stepTemplate(step.template)?.role ?? "")),
  );
  const entry = steps[0].id;
  if (template.trigger === "pull") return { entry, steps };
  if (template.trigger === "merge")
    return { entry: "", merged: [{ branch, entry }], steps };
  // The work of a Slack request starts behind the channel's approval.
  const before = graph.steps.map((s) =>
    settledAt(graph, s.id) === "gate" ? { ...s, yes: entry } : s,
  );
  return { entry: "", slack: graph.slack, steps: [...before, ...steps] };
}

/** Starting points for a project that has no workflow yet. */
export function WorkflowTemplates({
  project,
  graph,
  agents,
  library,
  settings,
}: Props) {
  const [picked, pick] = useState<WorkflowTemplate>();
  // Agent names, because a new agent has no ID here before the next refresh.
  const [chosen, choose] = useState<Record<string, string>>({});
  const [creating, create] = useState<string>();
  const [branch, setBranch] = useState("main");

  if (!picked)
    return (
      // The map of a Slack path keeps the free height of the page.
      <details className="wfTemplates" open={!graph.steps.length}>
        <summary>Or start from a template</summary>
        <ul role="list">
          {templates.workflows
            .filter((t) => t.trigger !== "slack" || graph.slack)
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
          template={creating}
          close={(name) => {
            if (name) choose({ ...chosen, [creating]: name });
            create(undefined);
          }}
        />
      </div>
    );

  const roles = new Map<string, { steps: string[]; writes: boolean }>();
  for (const step of picked.steps) {
    const source = stepTemplate(step.template);
    if (!source) continue;
    const role = roles.get(source.role) ?? { steps: [], writes: false };
    role.steps.push(step.name);
    role.writes ||= source.agent === "write";
    roles.set(source.role, role);
  }
  const writes = [...roles.values()].some((r) => r.writes);
  const usable = (role: string) => (a: (typeof agents)[number]) =>
    !roles.get(role)?.writes || canDraft(config(a));
  const agentFor = (role: string) =>
    agents.filter(usable(role)).find((a) => a.name === (chosen[role] ?? role));
  const flow = build(
    picked,
    graph,
    branch.trim(),
    (role) => agentFor(role)?.id,
  );
  const closed = writes && draftPaths(project)?.length === 0;
  const ready = [...roles.keys()].every(agentFor) && !closed;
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
      {[...roles].map(([role, { steps, writes }]) => (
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
              <option key={a.id} value={a.name} disabled={!usable(role)(a)}>
                {a.name} · {describeAgentModel(config(a))}
                {usable(role)(a) ? "" : " · read only"}
              </option>
            ))}
            <option value={NEW}>New agent · {role}…</option>
          </select>
          {writes && <small>This agent needs code access.</small>}
        </label>
      ))}
      {closed && (
        <p role="alert">
          This project does not let agents change code. Change it under Draft
          access in Projects.{" "}
          <button type="button" onClick={settings}>
            Project settings
          </button>
        </p>
      )}
      <small>
        {picked.steps.some((s) => s.instructions === "@check") &&
          "Run checks uses the project’s saved check. Prepare it under Tools and tests in Projects. "}
        Saving starts nothing. Automation stays off until you turn it on. Ask
        Assistant to change any step later.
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
