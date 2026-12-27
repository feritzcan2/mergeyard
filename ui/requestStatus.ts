import { requestText, type Request } from "./RequestLane";
import { requestWork, type Link, type Props } from "./Requests";
import { outcome, stateText } from "./RunChain";

/** In the order of the list: what needs a person comes first. */
export const groups = ["Needs action", "In progress", "Finished"] as const;
export type Group = (typeof groups)[number];
export type Status = {
  group: Group;
  mark: "yes" | "live" | "held" | "no" | "idle";
  label: string;
  /** Who or what the request waits for, in one line. */
  next: string;
  /** The run that needs a person. */
  run?: Props["runs"][number];
};
const stuck = ["Blocked", "Interrupted", "Uncertain", "Failed"];
const asking = ["Awaiting approval", "Trial ready"];
const ended = ["Done", "Skipped", "Superseded", "Cancelled"];
const step = (run: Props["runs"][number]) => "“" + (run.label || "Step") + "”";

/** Where the steps after the definition stand. Undefined when none follow. */
function workStatus(
  r: Request,
  own: Props["runs"],
  {
    last,
    held,
    problem,
  }: ReturnType<typeof requestWork<Props["runs"][number]>>,
): Status | undefined {
  if (!r.work || r.work === "Ended") return;
  if (held)
    return {
      group: "Needs action",
      mark: "no",
      label: last ? "Work stopped" : "Work not started",
      next: problem
        ? "Solve the problem, then start the work"
        : "Start the work again to continue",
    };
  if (r.work === "Pending")
    return {
      group: "In progress",
      mark: "live",
      label: "Starting",
      next: "Work starts soon",
    };
  const run =
    own.find((x) => stuck.includes(x.state)) ??
    own.find((x) => asking.includes(x.state));
  if (run) {
    const blocked = stuck.includes(run.state);
    return {
      group: "Needs action",
      mark: blocked ? "no" : "held",
      label: blocked ? "Work blocked" : stateText(run.state),
      next: blocked
        ? step(run) + " needs attention"
        : run.state === "Trial ready"
          ? "Review the first result of " + step(run)
          : step(run) + " waits for an approver",
      run,
    };
  }
  const live = own.find((x) => !ended.includes(x.state));
  const now =
    live &&
    step(live) +
      (live.state === "Queued"
        ? " is queued"
        : live.state === "Waiting"
          ? " is waiting"
          : " is running");
  if (r.pull)
    return {
      group: "Finished",
      mark: "yes",
      label: "Draft PR opened",
      next: "Review draft PR #" + r.pull + (now ? " · " + now : ""),
    };
  if (now)
    return {
      group: "In progress",
      mark: "live",
      label: stateText(live.state, live.stepType),
      next: now,
    };
  if (last)
    return {
      group: "Finished",
      mark: last.answer === 0 ? "no" : "yes",
      label: "Work finished",
      next: "Last step: " + step(last) + " · " + outcome(last),
    };
  // The snapshot holds only the newest runs.
  return {
    group: "In progress",
    mark: "idle",
    label: "Work started",
    next: "Its runs are no longer listed here",
  };
}

/** The group of a request, its state and what comes next. The work decides
 *  once there is any, because it goes on after the approval. */
export function requestStatus(
  r: Request,
  links: Link[],
  problems: Props["problems"],
  runs: Props["runs"],
): Status {
  const work = requestWork(r, runs, problems);
  const own = runs.filter((x) => x.repo === r.repo && x.number === -r.id);
  const found = workStatus(r, own, work);
  if (found) return found;
  const link = links.find((l) => l.team === r.team && l.channel === r.channel);
  // Slack messages and buttons of such a channel have no effect.
  const paused = link?.enabled
    ? ""
    : link
      ? "The channel is paused"
      : "The channel is not linked to this project";
  const label = requestText(r, links, work.problem ? [work.problem] : []);
  const needs = (mark: Status["mark"], next: string): Status => ({
    group: "Needs action",
    mark,
    label,
    next,
  });
  switch (r.state) {
    case "Awaiting approval":
      return needs("held", paused || "Waiting for an approver in Slack");
    case "Waiting for reply":
      return needs("held", paused || "Waiting for an answer in Slack");
    case "Changes requested":
      return needs("held", paused || "Waiting for the changes in Slack");
    case "Blocked":
      return needs("no", paused || "Solve the problem, then retry the agent");
    case "Uncertain":
      return needs("no", paused || "Check if the reply reached Slack");
    case "Missing":
      return needs(
        "no",
        paused || "The reply is not in Slack. Check or resend",
      );
    case "Approved":
    case "Defined":
      return {
        group: "Finished",
        mark: "yes",
        label,
        next: "No further steps",
      };
    case "Declined":
      return {
        group: "Finished",
        mark: "idle",
        label,
        next: "No further steps",
      };
  }
  if (work.problem)
    return needs("held", paused || "Continues once the problem is solved");
  const idle = paused || (link?.respond ? "" : "Agent replies are turned off");
  return {
    group: "In progress",
    mark: idle ? "idle" : "live",
    label,
    next:
      idle ||
      (r.state === "Received"
        ? "The agent is preparing an answer"
        : "The answer is being sent to Slack"),
  };
}
