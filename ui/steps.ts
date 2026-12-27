import type { Step } from "./Workflow";

type Kind = Step["type"];
export type Labels = { yes: string; no: string };

/** What each step does. The map, the details and every list use this name. */
export const kinds: Record<Kind, string> = {
  read: "Review",
  write: "Write code",
  define: "Define request",
  command: "Run command",
  approval: "Ask for approval",
  condition: "Branch",
  parallel: "Run in parallel",
  wait: "Wait",
  deployment: "Wait for deployment",
  proposal: "Open draft PR",
  notify: "Send Slack message",
};

/** Who or what does the work. It decides the color on the map. */
export const groups: Record<Kind, string> = {
  read: "agent",
  write: "agent",
  define: "agent",
  command: "command",
  approval: "person",
  condition: "flow",
  parallel: "flow",
  wait: "flow",
  deployment: "service",
  proposal: "service",
  notify: "service",
};

const fixed: Partial<Record<Kind, Labels>> = {
  approval: { yes: "Approved", no: "Declined" },
  condition: { yes: "Match", no: "No match" },
  deployment: { yes: "Deployed", no: "Failed or timed out" },
};

/**
 * The words for a step's two answers. A review or a command can answer any
 * question, so only its author knows better words than Yes and No.
 */
export const answers = (step: {
  type?: string | null;
  labels?: Labels | null;
}): Labels =>
  step.labels ?? fixed[step.type as Kind] ?? { yes: "Yes", no: "No" };

/** The answer of a run in the words of its step. */
export const answerOf = (
  run: { stepType?: string | null; labels?: Labels | null },
  yes: unknown,
) => answers({ type: run.stepType, labels: run.labels })[yes ? "yes" : "no"];
