import { useState } from "react";
type Link = {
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
type Props = Intake & {
  projects: { repo: string }[];
  busy: boolean;
  save: (data: unknown, done: () => void) => void;
  connections: () => void;
  retry: (id: number, revision: number, resend?: boolean) => void;
};
export function Requests({
  slack,
  links = [],
  requests = [],
  projects,
  busy,
  save,
  connections,
  retry,
}: Props) {
  const status = slack?.[0];
  const [editing, edit] = useState<Link | null>();
  return (
    <>
      <article>
        <div>
          <h3>Slack · {status?.state ?? "Connecting"}</h3>
          <small>
            {status?.team ? "Workspace " + status.team + " · " : ""}Start a
            thread by mentioning the app in a linked channel.
          </small>
        </div>
        <div className="buttons">
          <button onClick={connections}>Connections</button>
          <button
            className="primary"
            disabled={!projects.length}
            onClick={() => edit(null)}
          >
            Link channel
          </button>
        </div>
      </article>
      {!projects.length && (
        <article>Add a project before linking a channel.</article>
      )}
      {links.map((l) => (
        <article key={l.team + l.channel}>
          <div>
            <h3>
              {l.repo} · {l.channel}
            </h3>
            <small>
              {l.team} ·{" "}
              {l.enabled
                ? l.respond
                  ? "Agent replies on"
                  : "Intake only"
                : "Paused"}{" "}
              · Approvers {l.approvers}
            </small>
          </div>
          <button onClick={() => edit(l)}>Configure</button>
        </article>
      ))}
      {editing !== undefined && (
        <section className="center modal">
          <form
            className="slackForm"
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              save(
                {
                  ...Object.fromEntries(data),
                  enabled: data.has("enabled"),
                  respond: data.has("respond"),
                },
                () => edit(undefined),
              );
            }}
          >
            <h2>{editing ? "Channel settings" : "Link Slack channel"}</h2>
            <label>
              Project
              <select name="repo" defaultValue={editing?.repo}>
                {projects
                  .filter((p) => !editing || p.repo === editing.repo)
                  .map((p) => (
                    <option key={p.repo}>{p.repo}</option>
                  ))}
              </select>
            </label>
            <label>
              Workspace ID
              <input
                name="team"
                required
                pattern="T[A-Z0-9]+"
                readOnly={!!editing || status?.state === "Connected"}
                defaultValue={editing?.team ?? status?.team}
                placeholder="T012345"
              />
            </label>
            <label>
              Channel ID
              <input
                name="channel"
                required
                pattern="[CG][A-Z0-9]+"
                readOnly={!!editing}
                defaultValue={editing?.channel}
                placeholder="C012345"
              />
            </label>
            <label>
              Requester IDs
              <input
                required
                name="requesters"
                placeholder="U012345, U067890"
                defaultValue={editing?.requesters}
              />
            </label>
            <label>
              Approver IDs
              <input
                required
                name="approvers"
                placeholder="U012345"
                defaultValue={editing?.approvers}
              />
            </label>
            <label>
              Agent instructions
              <textarea
                name="prompt"
                required
                maxLength={4000}
                defaultValue={editing?.prompt}
                placeholder="Clarify scope and acceptance criteria."
              />
            </label>
            <label>
              <input
                name="enabled"
                type="checkbox"
                defaultChecked={editing ? !!editing.enabled : true}
              />{" "}
              Enable intake for this channel
            </label>
            <label>
              <input
                name="respond"
                type="checkbox"
                defaultChecked={!!editing?.respond}
              />{" "}
              Send new requests to the model and reply in Slack
            </label>
            <small>
              Authorized messages are stored on this server. Link only trusted
              channels. Only listed approvers may use the decision buttons.
            </small>
            <div className="buttons">
              <button type="button" onClick={() => edit(undefined)}>
                Cancel
              </button>
              <button disabled={busy} className="primary">
                Save channel
              </button>
            </div>
          </form>
        </section>
      )}
      <div className="bar">Requests · {requests.length}</div>
      {!requests.length && <article>No requests yet.</article>}
      {requests.map((r) => (
        <article key={r.id}>
          <div>
            <small>
              {r.repo} · {r.channel} · {r.author}
            </small>
            <h3>{r.title}</h3>
            {r.revision > 1 && <p>{r.latest}</p>}
            {r.reply && <p>{r.reply}</p>}
            {r.actor && <small>Decision by {r.actor} · </small>}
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
