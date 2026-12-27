import { useEffect, useId } from "react";
import { count } from "./ServerConnections";
import type { Request } from "./RequestLane";
import { groups, requestStatus, type Group } from "./requestStatus";
import { Mark, stateText } from "./RunChain";
import { Empty } from "./Shell";
import type { Labels } from "./steps";
import "./requests.css";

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
    /** The steps that follow the definition. Null or ended when none do. */
    work: "Pending" | "Started" | "Blocked" | "Ended" | null;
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
/** What the reader chose in the list. It outlives a visit to another page. */
export type RequestsView = {
  filter: "All" | Group;
  /** The requests whose details are open. */
  open: number[];
  /** The request to show and focus next. */
  focus?: number;
};
export type Props = Intake & {
  /** Why a request or its work does not continue. */
  problems: { repo: string; code: string; detail: string }[];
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
    answer: number | null;
    stepType?: string | null;
    labels?: Labels | null;
  }[];
  view: RequestsView;
  setView: (change: (view: RequestsView) => RequestsView) => void;
  openRun: (id: number) => void;
  openRequest: (id: number) => void;
};
const over = ["Superseded", "Cancelled", "Done", "Skipped"];
/** The steps after the definition, and why they do not go on. */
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
/** One request. Closed, it says what it is, where it stands and what is next. */
function RequestCard({
  request: r,
  status,
  problems,
  runs,
  name,
  busy,
  open,
  toggle,
  retry,
  openRun,
  openRequest,
}: Pick<
  Props,
  "problems" | "runs" | "busy" | "retry" | "openRun" | "openRequest"
> & {
  request: Request;
  status: ReturnType<typeof requestStatus>;
  name: ReturnType<typeof slackNames>;
  open: boolean;
  toggle: () => void;
}) {
  const id = useId();
  const { last, held, problem } = requestWork(r, runs, problems);
  const title = plain(r.title, name) || "Slack request #" + r.id;
  const at = new Date(Number(r.thread) * 1000);
  const runButton = (run: Props["runs"][number]) => (
    <button onClick={() => openRun(run.id)}>
      Run #{run.id} · {run.label || "Step"} · {stateText(run.state)}
    </button>
  );
  return (
    <article
      id={"request-" + r.id}
      className={"rqCard" + (open ? " open" : "")}
      tabIndex={-1}
      aria-labelledby={id + "title"}
    >
      <div>
        <h4 id={id + "title"}>{title}</h4>
        <small>
          {r.repo} · {name.channel(r.channel)} · {name.person(r.author)} ·{" "}
          <time dateTime={at.toISOString()}>
            {at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
          </time>
        </small>
        <p className="rqStatus">
          <b className={status.mark}>
            <Mark kind={status.mark} />
            {status.label}
          </b>
          <span title={status.next}>{status.next}</span>
        </p>
        {problem && <p className="rqIssue">{problem.detail}</p>}
      </div>
      <div className="buttons">
        {status.run && runButton(status.run)}
        <RequestActions request={r} held={held} busy={busy} retry={retry} />
        <button
          aria-expanded={open}
          aria-controls={id}
          aria-describedby={id + "title"}
          onClick={toggle}
        >
          Details
        </button>
        <button
          aria-describedby={id + "title"}
          onClick={() => openRequest(r.id)}
        >
          Open
        </button>
      </div>
      <div className="rqDetails" id={id} hidden={!open}>
        {r.revision > 1 && (
          <>
            <h5>Latest message</h5>
            <p>{plain(r.latest, name)}</p>
          </>
        )}
        {r.reply && (
          <>
            <h5>Agent’s answer</h5>
            <p className="requestReply">{r.reply}</p>
          </>
        )}
        {r.actor && <p>Decision by {name.person(r.actor)}</p>}
        <p>{count(r.revision, "message")}</p>
        {r.pull && <p>Draft PR #{r.pull} opened</p>}
        {last && last.id !== status.run?.id && runButton(last)}
      </div>
    </article>
  );
}
const none = {
  "Needs action": "No requests need action.",
  "In progress": "No requests are in progress.",
  Finished: "No requests are finished.",
};
export function Requests({
  slack,
  links = [],
  requests = [],
  problems,
  names,
  busy,
  settings,
  retry,
  runs,
  view,
  setView,
  openRun,
  openRequest,
}: Props) {
  const name = slackNames(names);
  const id = useId();
  const open = [
    ...new Set(
      links.filter((l) => l.enabled).map((l) => name.channel(l.channel)),
    ),
  ];
  // Newest first, by the start of the thread that each card shows.
  const rows = requests
    .map((r) => ({ r, status: requestStatus(r, links, problems, runs) }))
    .sort((a, b) => Number(b.r.thread) - Number(a.r.thread));
  const of = (group: Group) => rows.filter((x) => x.status.group === group);
  // A request that someone comes to see is never hidden by the filter.
  useEffect(() => {
    if (view.focus === undefined) return;
    const card = document.getElementById("request-" + view.focus);
    if (!card && view.filter !== "All")
      return setView((v) => ({ ...v, filter: "All" }));
    card?.focus();
    setView((v) => ({ ...v, focus: undefined }));
  }, [view.focus, view.filter]);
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
      {rows.length > 0 && (
        <div className="rqFilter" role="group" aria-label="Filter requests">
          {(["All", ...groups] as const).map((filter) => (
            <button
              key={filter}
              aria-pressed={view.filter === filter}
              onClick={() => setView((v) => ({ ...v, filter }))}
            >
              {filter}{" "}
              <span>{filter === "All" ? rows.length : of(filter).length}</span>
            </button>
          ))}
        </div>
      )}
      {rows.length > 0 && view.filter !== "All" && !of(view.filter).length && (
        <p className="rqNone" role="status">
          {none[view.filter]}
        </p>
      )}
      {groups.map((group) => {
        const cards = of(group);
        if (!cards.length || ![group, "All"].includes(view.filter)) return null;
        return (
          <section
            className="rqGroup"
            key={group}
            aria-labelledby={id + groups.indexOf(group)}
          >
            <h3 id={id + groups.indexOf(group)}>
              {group} <span>{cards.length}</span>
            </h3>
            {cards.map(({ r, status }) => (
              <RequestCard
                key={r.id}
                request={r}
                status={status}
                problems={problems}
                runs={runs}
                name={name}
                busy={busy}
                open={view.open.includes(r.id)}
                toggle={() =>
                  setView((v) => ({
                    ...v,
                    open: v.open.includes(r.id)
                      ? v.open.filter((x) => x !== r.id)
                      : [...v.open, r.id],
                  }))
                }
                retry={retry}
                openRun={openRun}
                openRequest={openRequest}
              />
            ))}
          </section>
        );
      })}
    </>
  );
}
