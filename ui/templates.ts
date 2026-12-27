import data from "../src/templates.json";
import type { Step } from "./Workflow";

type Template = { name: string; about: string };
export type AgentTemplate = Template & { expertise: string };
/** `role` names the agent template that suits the step. */
export type StepTemplate = Template & {
  agent: "read" | "write";
  role: string;
  instructions: string;
  criteria: string;
};
type FlowStep = Partial<Step> & { id: string; name: string; template?: string };
export type WorkflowTemplate = Template & {
  trigger: "pull" | "merge" | "slack";
  steps: FlowStep[];
};
// The server reads the same file, for the Assistant.
export const templates = data as unknown as {
  agents: AgentTemplate[];
  steps: StepTemplate[];
  workflows: WorkflowTemplate[];
};
export const stepTemplate = (name?: string) =>
  templates.steps.find((t) => t.name === name);
export const writesCode = (role: string) =>
  templates.steps.some((t) => t.role === role && t.agent === "write");
/** A new step with the template's text. The caller chooses the agent. */
export function copyStep(own: FlowStep, actor?: string): Step {
  const { template, ...fields } = own;
  const source = stepTemplate(template);
  return {
    agent: "read",
    instructions: "",
    project: "",
    publish: false,
    yes: null,
    no: null,
    ...(source && {
      agent: source.agent,
      instructions: source.instructions,
      criteria: source.criteria,
      actor,
    }),
    ...fields,
  };
}
