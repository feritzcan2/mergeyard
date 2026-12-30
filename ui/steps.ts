import type { Watched } from "./Workflow";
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
 * The branch that one trigger's work is on at a coding step. It has a name
 * where the workflow or GitHub tells one. The branch of a pull request differs
 * with each pull request.
 */
export function startOn(
  step: Pick<Step, "startFrom">,
  {
    branch,
    slack,
    source,
  }: {
    branch?: string;
    slack?: boolean;
    source?: Watched;
  },
  /** The repository's default branch, once GitHub named it. */
  main?: string | null,
) {
  if (step.startFrom && step.startFrom !== "@target") return step.startFrom;
  // A merge leaves the work on the branch that was merged into.
  if (branch) return branch;
  if (source?.on === "branch") return source.branch;
  if (slack || source) return main || "the default branch";
  return step.startFrom ? "the PR's target branch" : "the PR's own branch";
}

/** The branch an agent's copy of the code comes from. */
export type Code = { branch: string; later: boolean };
/**
 * The branch that an agent works on, for the trigger that starts at `entry`.
 * Steps after a coding step go on with the branch that it pushed. Undefined
 * where the trigger does not reach the step.
 */
export function worksOn(
  steps: Step[],
  entry: string | undefined,
  step: Step,
  trigger: { branch?: string; slack?: boolean; source?: Watched },
  main?: string | null,
): Code | undefined {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const drafts = (s: Step) => s.type === "write" && !s.pushToBranch;
  const routes = (s: Step) => [
    s.yes,
    s.no,
    s.join,
    s.retry?.target,
    ...(s.branches ?? []),
  ];
  // With `first`, the walk ends at each coding step that pushes a branch.
  function reach(from: (string | null | undefined)[], first = false) {
    const seen = new Set<string>();
    const next = [...from];
    while (next.length) {
      const s = byId.get(next.pop() ?? "");
      if (!s || seen.has(s.id)) continue;
      seen.add(s.id);
      if (!(first && drafts(s))) next.push(...routes(s));
    }
    return seen;
  }
  const all = reach([entry]);
  if (!all.has(step.id)) return;
  const coding = steps.filter((s) => all.has(s.id) && s.type === "write");
  if (!reach([entry], true).has(step.id))
    return { branch: "the draft PR's branch", later: false };
  // A Slack request starts where its coding steps start. Its definition
  // reads the default branch.
  const from =
    step.type === "write"
      ? step
      : (trigger.slack || trigger.source) && step.type !== "define"
        ? coding[0]
        : undefined;
  return {
    branch: startOn(from ?? {}, trigger, main),
    later: reach(coding.filter(drafts).flatMap(routes)).has(step.id),
  };
}
/** The same in words. */
export const codeText = ({ branch, later }: Code) =>
  branch +
  (later ? ", then the draft PR's branch once a coding step has pushed" : "");

/**
 * The part about GitHub in the instructions of a step's agent, in a run that
 * automation started. The server chooses it the same way for each run.
 */
export function github(
  step: Pick<Step, "type" | "publish" | "pushToBranch">,
  /** The branch that a draft pull request goes into, where the map tells it. */
  into?: string,
  /** The project has only a Git address, so there are no pull requests. */
  onlyGit = false,
): { label: string; into?: string; about: string; writes: boolean } | null {
  // A trial has read-only access, like a job without write access.
  const without =
    " A test of the step and a job without write access to the repository get a dry run instead.";
  if (step.type === "write" && onlyGit)
    return {
      label: "New branch",
      about:
        "The agent is told to commit and push to a new branch, for people to merge. It opens no pull request." +
        without,
      writes: true,
    };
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
          // With the branch, the shorter words fit the card.
          label: into ? "Draft PR" : "Opens draft PR",
          into: into?.replace(/^the /, ""),
          about:
            "The agent is told to commit, push to a new branch and open one draft pull request to " +
            (into
              ? into + ", where the work started"
              : "the branch that the work started from") +
            ". If an earlier step opened the pull request, it pushes to that branch instead." +
            without,
          writes: true,
        };
  if (step.type !== "read") return null;
  return step.publish && !onlyGit
    ? {
        label: "Posts review",
        about:
          "The agent is told to post its report as one review on the pull request, without approving and without requesting changes. A test of the step posts nothing.",
        writes: true,
      }
    : {
        label: "Posts nothing",
        about:
          "The agent is told to publish nothing. MergeYard keeps its result.",
        writes: false,
      };
}

/**
 * The steps whose result a message or a question includes: the chosen ones, or
 * else the last agent on each way to it. The server does the same for each run.
 */
export function quoted(steps: Step[], step: Step, thread = false): Step[] {
  if (step.type !== "notify" && step.type !== "approval") return [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  if (step.inputs?.length)
    return step.inputs.flatMap((id) => byId.get(id) ?? []);
  if (step.onlyText) return [];
  const agent = (s: Step) => s.type === "read" || s.type === "write";
  const routes = (s: Step) =>
    s.type === "parallel"
      ? (s.branches ?? [])
      : [s.yes, s.no, s.retry?.target].flatMap((id) => id ?? []);
  const reach = (from: string[], next: (s: Step) => string[]) => {
    const seen = new Set<string>();
    const pending = [...from];
    while (pending.length) {
      const s = byId.get(pending.pop()!);
      if (!s || seen.has(s.id)) continue;
      seen.add(s.id);
      pending.push(...next(s));
    }
    return seen;
  };
  // The end of a branch goes on at the join of the innermost fork.
  const forks = steps
    .filter((s) => s.type === "parallel" && s.join)
    .map((s) => ({
      join: s.join!,
      inside: reach(s.branches ?? [], (x) =>
        [...routes(x), ...(x.join ? [x.join] : [])].filter(
          (id) => id !== s.join,
        ),
      ),
    }))
    .sort((a, b) => a.inside.size - b.inside.size);
  const after = (s: Step) => {
    const ends =
      s.type !== "parallel" &&
      (!s.yes || (s.type !== "notify" && s.type !== "wait" && !s.no));
    const join = ends && forks.find((f) => f.inside.has(s.id))?.join;
    return join ? [...routes(s), join] : routes(s);
  };
  return steps.filter(
    (s) =>
      agent(s) &&
      // The thread of a request has a posted report already.
      !(thread && !step.recipient && s.publish) &&
      reach(after(s), (x) => (agent(x) ? [] : after(x))).has(step.id),
  );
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

const ruleFields = {
  base: "Target branch",
  head: "Source branch",
  author: "Author",
  title: "PR title",
  label: "Any label",
  path: "Any changed path",
};
const ruleOperators = {
  equals: "equals",
  contains: "contains",
  startsWith: "starts with",
  endsWith: "ends with",
  gt: "is greater than",
  gte: "is at least",
  lt: "is less than",
  lte: "is at most",
};
type Rule = NonNullable<Step["condition"]>["rules"][number];
/** One rule of a condition in words. */
export function ruleText(r: Rule, steps: Step[]) {
  const from = steps.find((s) => s.id === r.step);
  const source = from?.name ?? r.step;
  const clause =
    r.field === "outcome" && from
      ? "Result of " +
        source +
        " is “" +
        answers(from)[r.value === "yes" ? "yes" : "no"] +
        "”"
      : (r.field === "outcome"
          ? "Result of " + source
          : r.field === "output"
            ? source + " → " + r.key
            : ruleFields[r.field]) +
        " " +
        ruleOperators[r.op] +
        " " +
        JSON.stringify(r.value);
  return r.negate ? "Exclude if " + clause : clause;
}
/** A condition on its card: its only rule, or the rules about branches. */
export function conditionText(
  { mode, rules }: NonNullable<Step["condition"]>,
  steps: Step[],
) {
  if (rules.length === 1) return ruleText(rules[0], steps);
  return [
    (mode === "all" ? "All of " : "Any of ") + rules.length + " rules",
    ...rules
      .filter((r) => r.field === "base" || r.field === "head")
      .map((r) => ruleText(r, steps)),
  ].join(" · ");
}
