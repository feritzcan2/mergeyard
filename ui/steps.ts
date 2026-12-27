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
  notify: "Send Slack message",
};

/**
 * The part about GitHub in the instructions of a step's agent, in a run that
 * automation started. The server chooses it the same way for each run.
 */
export function github(
  step: Pick<Step, "type" | "publish" | "pushToBranch">,
): { label: string; about: string; writes: boolean } | null {
  // A trial has read-only access, like a job without write access.
  const without =
    " A trial of the step and a job without write access to the repository get a dry run instead.";
  if (step.type === "write")
    return step.pushToBranch
      ? {
          label: "Pushes to PR",
          about:
            "The agent is told to commit and push to the pull request’s own branch, never to force the push and to open no other pull request." +
            without,
          writes: true,
        }
      : {
          label: "Opens draft PR",
          about:
            "The agent is told to commit, push to a new branch and open one draft pull request to the branch that the work started from. If an earlier step opened the pull request, it pushes to that branch instead." +
            without,
          writes: true,
        };
  if (step.type !== "read") return null;
  return step.publish
    ? {
        label: "Posts review",
        about:
          "The agent is told to post its report as one review on the pull request, without approving and without requesting changes. A trial of the step posts nothing.",
        writes: true,
      }
    : {
        label: "Posts nothing",
        about:
          "The agent is told not to write to GitHub. MergeYard keeps its result.",
        writes: false,
      };
}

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
