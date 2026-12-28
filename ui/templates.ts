import data from "../src/templates.json";
import type { Step } from "./Workflow";

type Template = { name: string; about: string };
export type AgentTemplate = Template & {
  expertise: string;
  /** The service without which it has nothing to do. */
  integration?: "slack";
};
/** `role` names the agent template that suits the step. */
export type StepTemplate = Template & {
  type: "read" | "write";
  role: string;
  instructions: string;
  criteria: string;
};
type FlowStep = Partial<Step> & { id: string; name: string; template?: string };
export type WorkflowTemplate = Template & {
  trigger: "pull" | "merge" | "slack" | "schedule" | "issue";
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
/** A new step with the template's text. The caller chooses the agent. */
export function copyStep(own: FlowStep, actor?: string): Step {
  const { template, ...fields } = own;
  const source = stepTemplate(template);
  return {
    type: "read",
    instructions: "",
    publish: false,
    yes: null,
    no: null,
    ...(source && {
      type: source.type,
      instructions: source.instructions,
      criteria: source.criteria,
      actor,
    }),
    ...fields,
  };
}
