import { describeAgentModel } from "./ModelChoice";
import { Empty } from "./Shell";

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
  /** A subscription that `owner`, a device, lent to this channel. */
  provider: "claude" | "codex" | null;
  model: string | null;
  owner: string | null;
};
/** Which model replies in a channel. Empty when none is connected. */
export const replier = (link: Link, server?: string) =>
  link.provider
    ? describeAgentModel({
        provider: link.provider,
        model: link.model ?? "default",
      })
    : server
      ? describeAgentModel({ model: server })
      : "";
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
    /** The draft pull request that this work opened. */
    pull: number | null;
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
type Props = Intake & {
  busy: boolean;
  /** Opens the channel settings. */
  settings: () => void;
  retry: (id: number, revision: number, resend?: boolean) => void;
  /** Newest first. A run of a request carries its ID as a negative number. */
  runs: {
    id: number;
    repo: string;
    number: number;
    label: string | null;
    state: string;
  }[];
  openRun: (id: number) => void;
};
const over = ["Superseded", "Cancelled", "Done", "Skipped"];
export function Requests({
  slack,
  links = [],
  requests = [],
  names,
  busy,
  settings,
  retry,
  runs,
  openRun,
}: Props) {
  const name = slackNames(names);
  const open = [
    ...new Set(
      links.filter((l) => l.enabled).map((l) => name.channel(l.channel)),
    ),
  ];
  return (
    <>
      {slack?.[0]?.state !== "Connected" && (
        <div className="bar" role="status">
          <small>
            Slack is not connected now. This list may miss recent messages.
          </small>
        </div>
      )}
      {!requests.length && (
        <Empty
          title="No requests yet"
          actions={
            !open.length && (
              <button className="primary" onClick={settings}>
                {links.length ? "Open channel settings" : "Link a channel"}
              </button>
            )
          }
        >
          {open.length
            ? "Mention the app in " + open.join(" or ") + " to start one."
            : links.length
              ? "The linked channels are paused."
              : "Requests start in a Slack channel that is linked to a project."}
        </Empty>
      )}
      {requests.map((r) => {
        const own = runs.filter((x) => x.repo === r.repo && x.number === -r.id);
        const last = own.at(0);
        const stopped =
          !!last &&
          !r.pull &&
          ["Superseded", "Cancelled"].includes(last.state) &&
          own.every((x) => over.includes(x.state));
        const held = r.work === "Blocked" || (r.work === "Started" && stopped);
        return (
          <article key={r.id}>
            <div>
              <small>
                {r.repo} · {name.channel(r.channel)} · {name.person(r.author)}
              </small>
              <h3>{r.title}</h3>
              {r.revision > 1 && <p>{r.latest}</p>}
              {r.reply && <p>{r.reply}</p>}
              {r.actor && <small>Decision by {name.person(r.actor)} · </small>}
              <small>
                {r.revision} messages · {r.thread}
              </small>
              {r.work && (
                <p>
                  {held
                    ? "Work has " + (last ? "stopped" : "not started")
                    : r.work === "Pending"
                      ? "Work starts soon"
                      : r.pull
                        ? "Draft PR #" + r.pull + " opened"
                        : "Work started"}
                  {last && (
                    <>
                      {" · "}
                      <button onClick={() => openRun(last.id)}>
                        Run #{last.id} · {last.label || "Step"} · {last.state}
                      </button>
                    </>
                  )}
                </p>
              )}
            </div>
            <span>{r.state}</span>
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
          </article>
        );
      })}
    </>
  );
}
