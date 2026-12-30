import type { Request } from "./RequestLane";

export type Link = {
  repo: string;
  team: string;
  channel: string;
  requesters: string;
  approvers: string;
  prompt: string;
  enabled: number;
  respond: number;
  /** The agent may read the project's code before it answers. */
  code: number;
};
export type Intake = {
  names?: { id: string; name: string }[];
  slack?: { team: string; state: string }[];
  links?: Link[];
  requests?: {
    id: number;
    team: string;
    channel: string;
    repo: string;
    thread: string;
    author: string;
    state: string;
    revision: number;
    title: string;
    latest: string;
    reply: string | null;
    actor: string | null;
    /** The steps that follow the definition. Null when none do. */
    work: "Pending" | "Started" | "Blocked" | null;
    task?: number | null;
    /** The draft pull request that this work opened. */
    pull: number | null;
    /** Seconds the channel's agent worked on the answers it finished. */
    worked?: number | null;
    /** When the message arrived that the agent answers now. */
    workingSince?: number | null;
  }[];
};
/** Names from the last check with Slack. An unknown ID stays an ID. */
export function slackNames(names: Intake["names"] = []) {
  const known = new Map(names.map((n) => [n.id, n.name]));
  return {
    channel: (id: string) => (known.has(id) ? "#" + known.get(id) : id),
    person: (id: string) => known.get(id) ?? id,
  };
}
/** A Slack message without its markup. The app's own mention has no name. */
export function plain(text: string, name: ReturnType<typeof slackNames>) {
  return text
    .replace(/<([@#!]?)([^<>|]*)(?:\|([^<>]*))?>/g, (_, mark, id, label) => {
      if (!mark) return label || id;
      if (mark === "!") return label || "";
      const known = mark === "@" ? name.person(id) : name.channel(id);
      if (known !== id) return mark === "@" ? "@" + known : known;
      return label ? mark + label : mark === "@" ? "" : id;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}
type Props = {
  /** Why a request or its work does not continue. */
  problems: { repo: string; code: string; detail: string }[];
  busy: boolean;
  retry: (id: number, revision: number, resend?: boolean) => void;
};
const over = ["Superseded", "Cancelled", "Done", "Skipped"];
/** The steps after the definition, and why they do not go on. The runs come
 *  newest first and carry the ID of their request as a negative number. */
export function requestWork<
  T extends { repo: string; number: number; state: string },
>(r: Request, runs: T[], problems: Props["problems"]) {
  const own = runs.filter((x) => x.repo === r.repo && x.number === -r.id);
  const last = own.at(0);
  const stopped =
    !!last &&
    !r.pull &&
    ["Superseded", "Cancelled"].includes(last.state) &&
    own.every((x) => over.includes(x.state));
  return {
    last,
    problem: problems.find(
      (p) => p.repo === r.repo && p.code === "slack-request-" + r.id,
    ),
    held: r.work === "Blocked" || (r.work === "Started" && stopped),
  };
}
/** What an administrator can do about a request that does not go on. */
export function RequestActions({
  request: r,
  held,
  busy,
  retry,
}: Pick<Props, "busy" | "retry"> & { request: Request; held: boolean }) {
  return (
    <>
      {r.state === "Missing" && (
        <button
          disabled={busy}
          onClick={() => {
            if (
              confirm(
                "Check Slack before resending. Even a complete history search can miss a deleted or delayed reply. Send again if still missing?",
              )
            )
              retry(r.id, r.revision, true);
          }}
        >
          Authorize resend
        </button>
      )}
      {["Blocked", "Uncertain", "Missing"].includes(r.state) && (
        <button disabled={busy} onClick={() => retry(r.id, r.revision)}>
          {r.state === "Blocked" ? "Retry agent" : "Check delivery"}
        </button>
      )}
      {held && (
        <button disabled={busy} onClick={() => retry(r.id, r.revision)}>
          Start work
        </button>
      )}
    </>
  );
}
