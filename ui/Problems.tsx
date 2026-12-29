import type { ReactNode } from "react";
import type { BoundStep } from "./app";
import { ago } from "./Agents";
import { suggests } from "./attention";
import { PageLink } from "./PageLink";
import { requestHash, runHash } from "./routes";
import { issueOf, subject } from "./RunChain";
import { plain, RequestActions, slackNames, type Intake } from "./Requests";
import type { Request } from "./RequestLane";
import { Candidates, type Search } from "./Slack";
import { canTry } from "./WorkflowTrial";
import "./problems.css";

/** Something that does not go on until a person acts. */
export type Problem = BoundStep & {
  assignment: string | null;
  automatic: number;
  code: string;
  detail: string;
  hits: number;
  run: number | null;
  /** The Slack request that stopped before or between its runs. */
  request: number | null;
  /** The title of the pull request or task. */
  title: string | null;
  /** When it happened. A standing condition has no time. */
  since: number | null;
  /** Ends by itself once its cause is gone. */
  standing: number;
  /** Whether its automatic run can start again as it is. */
  resumable: number;
  dismissed: number;
  /** A person chose not to see this notice of its step again. */
  muted: number;
};
type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
) => unknown;
type Props = {
  problems: Problem[];
  projects: { repo: string; name?: string | null; computer?: string | null }[];
  requests?: Request[];
  names?: Intake["names"];
  /** Whom the agent looks for in Slack, and whom it could mean. */
  searches?: Search[];
  /** The connected Slack workspace. */
  team?: string;
  /** Whether a project has to choose between computers. */
  several: boolean;
  admin: boolean;
  busy: boolean;
  send: Send;
  openRun: (id: number, repo: string) => void;
  openRequest: (id: number) => void;
  retryRequest: (id: number, revision: number, resend?: boolean) => void;
  retryStep: (row: BoundStep) => void;
  start: (repo: string, pr: string) => void;
  runtime: (repo: string) => void;
  computers: () => void;
  slack: () => void;
  jira: () => void;
  developers: () => void;
  health: () => void;
  /** What the Assistant is asked about, and the way to choose it. */
  chosen?: Problem;
  choose?: (problem: Problem | undefined, name: string) => void;
};

/** The first line says what happened. The end of an output usually says why. */
export function reason(detail: string) {
  const lines = detail
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { what: lines[0] ?? "", why: lines.slice(1).slice(-2) };
}

export function Problems(props: Props) {
  return (
    <div className="problems">
      {props.problems.map((p) => (
        <Row key={p.repo + "\n" + p.code} {...props} problem={p} />
      ))}
    </div>
  );
}

/** Steps whose notices are hidden, and the way to see them again. */
export function MutedSteps({
  problems,
  busy,
  send,
}: Pick<Props, "problems" | "busy" | "send">) {
  const steps = new Map(
    problems
      .filter((p) => p.muted && p.step)
      .map((p) => [p.repo + "\n" + p.step, p]),
  );
  return [...steps].map(([key, p]) => (
    <div className="bar" key={key}>
      <small>Missing Slack accounts are hidden for {p.label || p.step}</small>
      <button
        disabled={busy}
        onClick={() =>
          send(
            "problems/mute",
            { repo: p.repo, step: p.step, muted: false },
            () => {},
          )
        }
      >
        Show again
      </button>
    </div>
  ));
}

function Row({
  problem: p,
  projects,
  requests = [],
  names,
  searches = [],
  team,
  several,
  admin,
  busy,
  send,
  openRun,
  openRequest,
  retryRequest,
  retryStep,
  start,
  runtime,
  computers,
  slack,
  jira,
  developers,
  health,
  chosen,
  choose,
}: Props & { problem: Problem }) {
  const name = slackNames(names);
  const id = p.request ?? (!p.source && p.number < 0 ? -p.number : undefined);
  const request = requests.find((r) => r.id === id);
  const project = projects.find((x) => x.repo === p.repo);
  const is = (code: string) => p.code.startsWith(code);
  const notice = is("notice-");
  const advice = suggests(p);
  const { what, why } = reason(p.detail);

  function heading() {
    if (p.code === "computer") return "Work waits for a computer";
    if (p.code === "slack-connection") return "Slack is not connected";
    if (p.code === "jira") return "Jira issues cannot start work";
    if (p.code === "jira-comments") return "MergeYard cannot comment in Jira";
    if (is("slack-history-"))
      return (
        "Slack messages may be missing in " +
        name.channel(p.code.slice("slack-history-".length))
      );
    if (is("worker-")) return "Background work is interrupted";
    if (is("unlinked-"))
      return "No Slack account for " + p.code.slice("unlinked-".length);
    const about = request ? plain(request.title, name) : p.title;
    return (
      [subject(id ? -id : p.number, p.source), about]
        .filter(Boolean)
        .join(" · ") ||
      project?.name ||
      p.repo
    );
  }
  const decide = (decision: string, question?: string) => {
    if (!question || confirm(question))
      send("runs/" + p.run + "/decision", { decision }, () => {});
  };
  const button = (text: string, act: () => void) => (
    <button disabled={busy} onClick={act}>
      {text}
    </button>
  );

  // The next step, and only one that can work now.
  function action(): ReactNode {
    if (advice)
      return button("Read the suggestion", () => openRun(p.run!, p.repo));
    if (is("trigger-start-"))
      return button("Retry", () =>
        send(
          "starts/" + p.code.slice("trigger-start-".length) + "/retry",
          {},
          () => {},
        ),
      );
    if (is("worker-")) return button("Check health", health);
    // A request can wait for a computer as well, before its first run.
    if (p.code === "computer" || (p.request && p.standing))
      return several && project && !project.computer
        ? button("Choose a computer", () => runtime(p.repo))
        : button("Open Computers", computers);
    if (is("unlinked-")) {
      const search = searches.find((s) => p.code === "unlinked-" + s.login);
      return (
        <>
          {search && (
            <Candidates
              search={search}
              person={name.person}
              busy={busy || !team}
              choose={(member) =>
                send(
                  "slack/contacts",
                  { login: search.login, team, member },
                  () => {},
                )
              }
            />
          )}
          {button("Open Developers", developers)}
        </>
      );
    }
    if (p.code === "jira" || p.code === "jira-comments")
      return button("Open Jira settings", jira);
    if (is("slack-") && !p.request) return button("Open Slack", slack);
    if (p.request)
      return (
        request && (
          <RequestActions
            request={request}
            held={!["Blocked", "Uncertain", "Missing"].includes(request.state)}
            busy={busy}
            retry={retryRequest}
          />
        )
      );
    if (is("notice-missing-"))
      return button("Check and resend", () =>
        decide(
          "notice-resend",
          "Search again and resend if still missing? Slack history may omit deleted or delayed messages.",
        ),
      );
    if (notice) return button("Check delivery", () => decide("notice-lookup"));
    if (p.assignment) return button("Retry", () => decide("retry-assignment"));
    if (p.automatic)
      return p.resumable ? button("Retry", () => decide("resume")) : null;
    if (p.step)
      return canTry(p.stepType)
        ? button("Test this step", () => retryStep(p))
        : null;
    return p.number > 0
      ? button("Test again", () => start(p.repo, String(p.number)))
      : null;
  }
  function dismiss() {
    if (notice)
      return decide(
        "notice-dismiss",
        "Close this notification without sending another message?",
      );
    send(
      "problems/dismiss",
      { repo: p.repo, code: p.code, since: p.since },
      () => {},
    );
  }

  const page =
    p.request && request
      ? {
          href: requestHash(request.id),
          open: () => openRequest(request.id),
        }
      : p.run
        ? {
            href: runHash(p.run, p.repo),
            open: () => openRun(p.run!, p.repo),
          }
        : undefined;
  const facts = [
    project ? project.name || p.repo : "Server",
    p.run ? "Run #" + p.run : "",
    p.hits > 1 ? p.hits + " times" : "",
  ].filter(Boolean);
  const selected = chosen === p;
  return (
    <article className={selected ? "chosen" : undefined}>
      <div>
        <h3>
          {issueOf(p.source) ? (
            <>
              <a href={issueOf(p.source)!.url} target="_blank" rel="noreferrer">
                {subject(p.number, p.source)}
              </a>
              {page && (
                <>
                  {" "}
                  · <PageLink {...page}>{p.title || "Run #" + p.run}</PageLink>
                </>
              )}
            </>
          ) : page ? (
            <PageLink
              {...page}
              open={() => {
                choose?.(p, heading());
                page.open();
              }}
            >
              {heading()}
            </PageLink>
          ) : choose ? (
            <button
              className="pick"
              aria-pressed={selected}
              title="Ask Assistant about this"
              onClick={() => choose(selected ? undefined : p, heading())}
            >
              {heading()}
            </button>
          ) : (
            heading()
          )}
        </h3>
        <p>
          {p.label && <b>{p.label}</b>}
          {p.label && what && " · "}
          {what}
        </p>
        {!advice && why.length > 0 && <pre>{why.join("\n")}</pre>}
        <small>
          {facts.join(" · ")}
          {p.since !== null && (
            <>
              {" · "}
              <time
                dateTime={new Date(p.since * 1000).toISOString()}
                title={new Date(p.since * 1000).toLocaleString()}
              >
                {ago(p.since)}
              </time>
            </>
          )}
        </small>
      </div>
      {admin && (
        <div className="buttons">
          {action()}
          {notice &&
            button("Confirm delivered", () =>
              decide(
                "notice-confirm",
                "Close this notification as delivered? The workflow goes on.",
              ),
            )}
          {!p.standing && (
            <button
              className="quiet"
              disabled={busy}
              title={
                advice
                  ? "Remove this from the list. It stays on the page of the run."
                  : "Remove this from the list until it happens again"
              }
              onClick={dismiss}
            >
              Dismiss
            </button>
          )}
          {is("unlinked-") && p.step && (
            <button
              className="quiet"
              disabled={busy}
              title="Hide missing Slack accounts for this workflow step from now on"
              onClick={() =>
                send(
                  "problems/mute",
                  { repo: p.repo, step: p.step, muted: true },
                  () => {},
                )
              }
            >
              Don't show again for this step
            </button>
          )}
        </div>
      )}
    </article>
  );
}
