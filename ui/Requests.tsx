export type Link = {
  repo: string;
  team: string;
  channel: string;
  requesters: string;
  approvers: string;
  prompt: string;
  enabled: number;
  respond: number;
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
  settings: () => void;
  retry: (id: number, revision: number, resend?: boolean) => void;
};
export function Requests({
  slack,
  links = [],
  requests = [],
  names,
  busy,
  settings,
  retry,
}: Props) {
  const status = slack?.[0];
  const name = slackNames(names);
  return (
    <>
      <article>
        <div>
          <h3>Slack · {status?.state ?? "Connecting"}</h3>
          <small>
            {links.some((l) => l.enabled)
              ? "Start a thread by mentioning the app in a linked channel."
              : "Link a channel to start requests from Slack."}
          </small>
        </div>
        <button onClick={settings}>Slack settings</button>
      </article>
      <div className="bar">Requests · {requests.length}</div>
      {!requests.length && <article>No requests yet.</article>}
      {requests.map((r) => (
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
        </article>
      ))}
    </>
  );
}
