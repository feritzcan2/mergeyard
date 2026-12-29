import type { ReactNode } from "react";
import { slackNames, type Intake, type Link } from "./Requests";
import type { Graph, Watched } from "./Workflow";
import "./request-lane.css";

export type Request = NonNullable<Intake["requests"]>[number];
/** The two steps that Slack settles before any run starts. */
export type Settled = "define" | "gate";
type Tone = "ok" | "live" | "waiting" | "bad" | "";
type Props = Pick<Intake, "links" | "requests" | "names"> & {
  repo: string;
  /** How and where the project’s jobs run. */
  place: string;
  connected: boolean;
  /** Whether the project’s computer can take work now. */
  ready: boolean;
  open: () => void;
  settings: () => void;
};
/** What the linked channels add to the Slack path of the workflow map. */
export type Lane = {
  channels: string;
  notes: ReactNode;
  requests: number;
  live: number;
  step: (at: Settled) => {
    who: string;
    problem: string;
    counts: [string, number, Tone][];
  };
  facts: (at: Settled) => [string, ReactNode][];
  open: () => void;
  settings: () => void;
};

/** The define step where requests from a linked channel begin. */
export const requestEntry = (graph: Graph) =>
  graph.triggers?.find((t) => t.on === "slack")?.entry;
/** The schedules and issues that start work without a conversation. */
export const watched = (graph: Graph) =>
  (graph.triggers ?? []).filter((t): t is Watched => t.on !== "slack");
/** Which of the two steps this is. Undefined for a step that runs. */
export function settledAt(graph: Graph, id: string): Settled | undefined {
  const entry = requestEntry(graph);
  if (!entry) return;
  if (entry === id) return "define";
  const next = graph.steps.find((s) => s.id === entry)?.yes;
  const step = next === id && graph.steps.find((s) => s.id === id);
  return step && step.type === "approval" ? "gate" : undefined;
}

/** The step a request stands at, and what it waits for there. */
export function stage(r: Request, link?: Link): [Settled, string, Tone] {
  switch (r.state) {
    case "Awaiting approval":
      return ["gate", "waiting for approval", "waiting"];
    case "Approved":
      return ["gate", "approved", "ok"];
    case "Declined":
      return ["gate", "declined", ""];
    case "Defined":
      return ["define", "defined", "ok"];
    case "Waiting for reply":
    case "Changes requested":
      return ["define", "waiting for a reply", "waiting"];
    case "Blocked":
    case "Uncertain":
    case "Missing":
      return ["define", "blocked", "bad"];
    default:
      return link?.enabled && link.respond
        ? ["define", "with the agent", "live"]
        : ["define", "recorded", ""];
  }
}
export const marks = {
  ok: "yes",
  live: "live",
  waiting: "held",
  bad: "bad",
  "": "idle",
} as const;
/** The state in words. A received request is with the agent, or it waits. */
export function requestText(
  r: Request,
  links: Link[],
  problems: { repo: string; code: string }[],
) {
  if (r.state !== "Received") return r.state;
  if (
    problems.some(
      (p) => p.repo === r.repo && p.code === "slack-request-" + r.id,
    )
  )
    return "Waiting";
  const link = links.find((l) => l.team === r.team && l.channel === r.channel);
  return stage(r, link)[2] === "live" ? "Working" : r.state;
}
const few = (names: string[]) =>
  names.slice(0, 3).join(", ") +
  (names.length > 3 ? " +" + (names.length - 3) : "");
const people = (list: string) => list.split(",").map((id) => id.trim());

export function requestLane({
  repo,
  place,
  links = [],
  requests = [],
  names,
  connected,
  ready,
  open,
  settings,
}: Props): Lane | undefined {
  const linked = links.filter((l) => l.repo === repo);
  if (!linked.length) return;
  const name = slackNames(names);
  const active = linked.filter((l) => l.enabled);
  const shown = active.length ? active : linked;
  const replies = active.some((l) => l.respond);
  const placed = requests.flatMap((r) => {
    const link =
      r.repo === repo &&
      linked.find((l) => l.team === r.team && l.channel === r.channel);
    return link ? [stage(r, link)] : [];
  });
  const approvers = [...new Set(shown.flatMap((l) => people(l.approvers)))].map(
    name.person,
  );
  const each = (text: (link: Link) => string) =>
    linked.map((l) => (
      <p key={l.team + l.channel}>
        {linked.length > 1 && <b>{name.channel(l.channel)} · </b>}
        {text(l)}
      </p>
    ));
  return {
    channels: few(shown.map((l) => name.channel(l.channel))),
    notes: !active.length ? (
      <p>Paused</p>
    ) : connected ? (
      <p>App mentioned</p>
    ) : (
      <p className="line-issue">Slack is not connected</p>
    ),
    requests: placed.length,
    live: placed.filter(([, , tone]) => tone === "live").length,
    step(at) {
      const counts = new Map<string, [string, number, Tone]>();
      for (const [where, word, tone] of placed)
        if (where === at)
          counts.set(word, [word, (counts.get(word)?.[1] ?? 0) + 1, tone]);
      return {
        who:
          at === "gate"
            ? few(approvers)
            : replies
              ? "Channel agent"
              : "Replies are off",
        problem:
          at === "define" && replies && !ready ? "No computer connected" : "",
        counts: [...counts.values()],
      };
    },
    facts: (at) =>
      at === "gate"
        ? [
            [
              "Can approve",
              each((l) => people(l.approvers).map(name.person).join(", ")),
            ],
            [
              "Change",
              "Returns the request to the first step. The agent continues once someone writes what to change in the thread.",
            ],
          ]
        : [
            [
              "Channel",
              linked.map((l) => (
                <p key={l.team + l.channel}>
                  {name.channel(l.channel)} ·{" "}
                  {!l.enabled
                    ? "Paused"
                    : l.respond
                      ? "Agent replies in Slack"
                      : "Records requests, no replies"}
                </p>
              )),
            ],
            [
              "Can ask",
              each((l) => people(l.requesters).map(name.person).join(", ")),
            ],
            ["Task", each((l) => l.prompt)],
            [
              "Agent",
              each((l) =>
                l.respond && l.code
                  ? "The default agent on the project’s computer, with its Slack thread and a copy of the default branch."
                  : l.respond
                    ? "The default agent on the project’s computer, with its Slack thread. Slack settings can also give it this project’s code."
                    : "Replies are off.",
              ),
            ],
            ["Runs on", replies && place],
          ],
    open,
    settings,
  };
}
