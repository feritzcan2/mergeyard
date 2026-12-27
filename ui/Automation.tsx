import { useEffect, useState } from "react";
import type { PersonalAccount } from "./ModelChoice";
import type { Graph } from "./Workflow";
import { trialPlan } from "./WorkflowTrial";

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

function localPlan(raw: string | null) {
  if (!raw) return;
  try {
    const graph = JSON.parse(raw) as Graph;
    const steps = graph.steps.filter(
      (s) =>
        s.identity?.config.provider && s.identity.config.provider !== "server",
    );
    if (!steps.length) return;
    if (steps.some((s) => s.identity?.config.provider === "codex"))
      return "ChatGPT via Codex supports manual trials here. Choose a Server API agent for automatic runs.";
    const plan = trialPlan(graph);
    if (
      (Array.isArray(graph.merged) ? graph.merged.length : graph.merged) ||
      plan.providers.size !== 1 ||
      !plan.providers.has("claude") ||
      plan.problems.length
    )
      return "Local automation needs a read-only Claude Code workflow triggered by pull requests. Conditions, parallel branches and approvals are supported.";
    return {
      models: [...new Set(steps.map((s) => s.identity!.config.model))].join(
        ", ",
      ),
      count: steps.length,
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
  const local = localPlan(p.graph);
  const [daily, limit] = useState(0);
  const needsAccount = mode === "watch" && typeof local === "object";
  const problem = mode === "watch" && typeof local === "string" ? local : "";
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
        const claude = accounts.find(
          (a) =>
            a.provider === "claude" && a.state === "connected" && a.identity,
        );
        if (!claude)
          throw Error(
            "Connect and confirm Claude Code under Connections on this Mac.",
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
    <div className="projectLine automation">
      <div>
        <strong>Automation</strong>
        <small>
          {p.workflow
            ? "Workflow v" + p.workflow
            : "Save a workflow to enable automatic runs."}
          {!!p.localWatch && " · Claude Code on this Mac · Read only"}
          {!!p.daily && " · Up to " + p.daily + " workflows/day"}
        </small>
      </div>
      <div className="projectControls">
        <button onClick={() => showFlow(p.repo)}>
          {p.workflow ? "Open workflow" : "Describe workflow"}
        </button>
        <select
          disabled={busy || (!p.workflow && !p.enabled)}
          aria-label={"Automation for " + p.repo}
          value={mode ?? saved}
          onChange={(e) => select(e.target.value)}
        >
          <option value="off">Manual</option>
          <option value="watch">Run workflow</option>
          <option value="publish" disabled={!!local}>
            Workflow + publication
          </option>
        </select>
      </div>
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
                      this account and use your plan. Nothing will be published.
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
                    {local.count} review {local.count === 1 ? "step" : "steps"}{" "}
                    · {local.models}. Each review can use several calls. If the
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
                    : mode === "publish"
                      ? "Enable publication"
                      : needsAccount
                        ? "Start with Claude Code"
                        : "Start monitoring"}
                </button>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
