import { useEffect, useState } from "react";
import type { PersonalAccount } from "./ModelChoice";
import type { Graph, Step } from "./Workflow";
import { Stop } from "./Stop";

type Project = {
  repo: string;
  workflow: number;
  enabled: number;
  publish: number;
  graph: string | null;
  localWatch?: number;
  daily?: number;
};

type Props = {
  project: Project;
  busy: boolean;
  showFlow: (project: string) => void;
  send: (
    path: string,
    body: unknown,
    done: () => void,
    conflict?: (why: string) => void,
    failed?: (why: string) => void,
  ) => Promise<void>;
};

// The same steps that the server accepts for this Mac's account.
const local = new Set<Step["agent"]>([
  "read",
  "write",
  "command",
  "dotnet",
  "condition",
  "parallel",
  "approval",
  "proposal",
  "define",
]);
function localPlan(raw: string | null) {
  if (!raw) return;
  try {
    const graph = JSON.parse(raw) as Graph;
    const provider = (s: Step) => s.identity?.config.provider ?? "server";
    const reviews = graph.steps.filter((s) => s.agent === "read");
    const coders = graph.steps.filter(
      (s) => s.agent === "write" && provider(s) === "claude",
    );
    if (reviews.every((s) => provider(s) === "server")) return;
    if (reviews.some((s) => provider(s) === "codex"))
      return "ChatGPT via Codex supports manual trials here. Choose a Claude Code or Server API agent for automatic runs.";
    if (
      !(graph.entry || graph.slack) ||
      (Array.isArray(graph.merged) ? graph.merged.length : graph.merged) ||
      reviews.some((s) => provider(s) !== "claude") ||
      graph.steps.some((s) => s.publish || !local.has(s.agent))
    )
      return "Automation with your account needs a workflow of pull requests or Slack requests in which every review uses Claude Code. It can also change code, run commands, ask for approval and push. Published reviews, Slack messages, timers and external checks are not supported.";
    const proposals = graph.steps.filter((s) => s.agent === "proposal");
    return {
      models: [
        ...new Set(
          [...reviews, ...coders].map((s) => s.identity!.config.model),
        ),
      ].join(", "),
      count: reviews.length,
      coders: coders.length,
      publishes: proposals.length > 0,
      pushes: proposals.some((s) => s.pushToBranch),
    };
  } catch {
    return "Open the saved workflow to check its steps first.";
  }
}

export function Automation({ project: p, busy, showFlow, send }: Props) {
  const saved = p.publish ? "publish" : p.enabled ? "watch" : "off";
  const [mode, choose] = useState<string>();
  const [error, fail] = useState("");
  const [account, setAccount] = useState<PersonalAccount>();
  const [attempt, retry] = useState(0);
  const plan = localPlan(p.graph);
  const [daily, limit] = useState(0);
  const starting = mode === "watch" || mode === "publish";
  const needsAccount = starting && typeof plan === "object";
  const problem = starting && typeof plan === "string" ? plan : "";
  useEffect(() => {
    if (!needsAccount) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      setAccount(undefined);
      fail("");
      try {
        const response = await fetch("/api/v1/subscriptions", {
          signal,
          cache: "no-store",
        });
        if (!response.ok)
          throw Error(
            "Open this project in the Mac app to use your Claude Code account.",
          );
        const { accounts }: { accounts: PersonalAccount[] } =
          await response.json();
        const claude = accounts.find((a) => a.provider === "claude");
        if (claude?.state === "busy")
          throw Error("Claude Code is in use. Check again shortly.");
        // A failed check is not the same as a missing sign-in.
        if (claude?.state === "unavailable")
          throw Error(
            "Cannot check Claude Code. " + (claude.problem ?? "Try again."),
          );
        if (claude?.state !== "connected" || !claude.identity)
          throw Error(
            "Connect and confirm Claude Code under Accounts on this Mac.",
          );
        if (!signal.aborted) setAccount(claude);
      } catch (e) {
        if (!signal.aborted) fail((e as Error).message);
      }
    }
    void read();
    return () => controller.abort();
  }, [needsAccount, attempt]);

  function select(next?: string) {
    fail("");
    setAccount(undefined);
    choose(next === saved ? undefined : next);
  }
  function apply() {
    if (!mode || busy || problem || (needsAccount && !account)) return;
    fail("");
    const payload = needsAccount
      ? {
          repo: p.repo,
          version: p.workflow,
          identity: account!.identity,
          daily,
          publish: mode === "publish",
        }
      : { repo: p.repo, watch: mode !== "off", publish: mode === "publish" };
    void send(
      needsAccount ? "local-watch" : "policy",
      payload,
      () => {},
      fail,
      fail,
    );
  }
  return (
    <Stop
      title="Automation"
      tone={p.enabled ? "on" : "off"}
      detail={
        <>
          {p.workflow
            ? "Workflow v" + p.workflow
            : "Save a workflow to enable automatic runs."}
          {!!p.localWatch && " · Claude Code on this Mac"}
          {!!p.daily && " · Up to " + p.daily + " workflows/day"}
        </>
      }
      controls={
        <>
          {(!!p.workflow || !!p.enabled) && (
            <select
              disabled={busy}
              aria-label={"Automation for " + p.repo}
              value={mode ?? saved}
              onChange={(e) => select(e.target.value)}
            >
              <option value="off">Manual</option>
              <option value="watch">Run workflow</option>
              <option
                value="publish"
                disabled={
                  typeof plan === "string" ||
                  (typeof plan === "object" && !plan.publishes)
                }
              >
                Workflow + publication
              </option>
            </select>
          )}
          <button onClick={() => showFlow(p.repo)}>
            {p.workflow ? "Open workflow" : "Describe workflow"}
          </button>
        </>
      }
    >
      {mode && (
        <div className="autoReview" role="group" aria-label="Review automation">
          {mode === "off" ? (
            <p>
              Stop automation for {p.repo}? Pending automatic runs and scheduled
              merge checks will stop.
            </p>
          ) : problem ? (
            <p role="alert">{problem}</p>
          ) : (
            <>
              {needsAccount ? (
                <p>
                  {account ? (
                    <>
                      Run v{p.workflow} automatically on this Mac using Claude
                      Code{" "}
                      <b>
                        {[account.email, account.plan]
                          .filter(Boolean)
                          .join(" · ")}
                      </b>
                      . Reviews can send pull requests and repository files to
                      this account and use your plan.{" "}
                      {plan.coders > 0 &&
                        "Claude Code also changes code and runs commands in the project VM with your plan. "}
                      {mode !== "publish"
                        ? "Nothing will be published."
                        : plan.pushes
                          ? "Tested changes can be pushed to the pull request’s branch, as set in the project’s draft access."
                          : "Tested changes can open draft PRs, as set in the project’s draft access."}
                    </>
                  ) : (
                    !error && "Checking Claude Code on this Mac…"
                  )}
                </p>
              ) : (
                <p>
                  Start v{p.workflow} on its configured triggers.{" "}
                  {mode === "publish"
                    ? "Configured steps can send Slack messages, comment on pull requests or open approved draft PRs. Turn off publication in other installations first."
                    : "Publication stays off."}
                </p>
              )}
              {needsAccount && account && (
                <>
                  <p>
                    {plan.count} review {plan.count === 1 ? "step" : "steps"}
                    {plan.coders > 0 &&
                      " · " +
                        plan.coders +
                        " coding " +
                        (plan.coders === 1 ? "step" : "steps")}{" "}
                    · {plan.models}. Each step can use several calls. If the
                    account becomes unavailable, monitoring resumes with new
                    commits only.
                  </p>
                  <label className="dailyStarts">
                    Workflow starts per day (UTC)
                    <select
                      disabled={busy}
                      value={daily}
                      onChange={(e) => limit(Number(e.target.value))}
                    >
                      <option value="0">No limit</option>
                      {[1, 5, 10, 25, 50, 100].map((n) => (
                        <option value={n} key={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <p>
                New pull requests and new commits start runs. For an already
                open PR, use <b>Try workflow</b> or push a new commit.
              </p>
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="autoActions">
            <button disabled={busy} onClick={() => select()}>
              Cancel
            </button>
            {needsAccount && !account && error ? (
              <button onClick={() => retry(attempt + 1)}>Check again</button>
            ) : (
              !problem && (
                <button
                  className="primary"
                  disabled={busy || (needsAccount && !account)}
                  onClick={apply}
                >
                  {mode === "off"
                    ? "Stop automation"
                    : needsAccount
                      ? "Start with Claude Code"
                      : mode === "publish"
                        ? "Enable publication"
                        : "Start monitoring"}
                </button>
              )
            )}
          </div>
        </div>
      )}
    </Stop>
  );
}
