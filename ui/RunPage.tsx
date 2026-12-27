import { useEffect, useMemo, useRef, type ReactNode } from "react";
import type { Run, Snapshot } from "./app";
import { Activity, Changes } from "./Changes";
import { Markdown } from "./Markdown";
import { Branch, RunBrief, useBrief } from "./RunBrief";
import { Mark, RunChain, mark, subject } from "./RunChain";
import { TrialReview } from "./TrialReview";
import "./run-page.css";

type Props = {
  run: Run;
  runs: Run[];
  projects: Snapshot["projects"];
  admin: boolean;
  busy: boolean;
  /** The page this run was opened from. The back button names it. */
  from: string;
  back: () => void;
  /** Server-wide notices and the last error, shown under the toolbar. */
  alerts: ReactNode;
  open: (id: number, repo?: string) => void;
  discuss?: () => void;
  send: (
    path: string,
    body: unknown,
    done: (value: any) => void,
    conflict?: (reason: string) => void,
  ) => unknown;
  command: (
    repo: string,
    number: number,
    setup: boolean,
    docker?: boolean,
  ) => void;
  prepare: (repo: string) => void;
  start: (repo: string, pr: string) => void;
  retryStep: (run: Run) => void;
  accept: (held: { id: number; sha: string | null }[]) => void;
  fail: (message: string) => void;
};

const unfinished = [
  "Queued",
  "Preparing",
  "Reviewing",
  "Sending",
  "Waiting",
  "Awaiting approval",
];
const two = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) =>
  d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());
/** The same day names and 24-hour clock as the run list. */
function Started({ created }: { created: number }) {
  const at = new Date(created * 1000);
  const now = new Date();
  const key = dayKey(at);
  const day =
    key === dayKey(now)
      ? "Today"
      : key ===
          dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
        ? "Yesterday"
        : key;
  return (
    <time dateTime={at.toISOString()} title={at.toLocaleString()}>
      {day} {two(at.getHours())}:{two(at.getMinutes())}
    </time>
  );
}

/** One run on a page of its own: status and commands first, then what the
 *  agent was given and what it produced, wide. The decision, the workflow
 *  chain and the facts stay in a rail beside them. */
export function RunPage({
  run,
  runs,
  projects,
  admin,
  busy,
  from,
  back,
  alerts,
  open,
  discuss,
  send,
  command,
  prepare,
  start,
  retryStep,
  accept,
  fail,
}: Props) {
  const page = useRef<HTMLElement>(null);
  const leave = useRef<HTMLButtonElement>(null);
  const output = useRef<HTMLDivElement>(null);
  const project = projects.find((p) => p.repo === run.repo);
  const brief = useBrief(run, admin);
  // The agent of a step is known only for the workflow version still saved.
  const agent = useMemo(() => {
    if (!project?.graph || !run.step || project.workflow !== run.version)
      return;
    try {
      const step = JSON.parse(project.graph).steps?.find(
        (s: { id?: string }) => s?.id === run.step,
      );
      return typeof step?.identity?.name === "string"
        ? (step.identity.name as string)
        : undefined;
    } catch {}
  }, [project?.graph, project?.workflow, run.step, run.version]);

  // Each run starts at its top, also when the chain moves to a sibling.
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
    window.scrollTo(0, 0);
  }, [run.id]);
  // The row that opened this page is hidden now. Continue from the top.
  useEffect(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active.offsetParent === null)
      leave.current?.focus({ preventScroll: true });
  }, []);

  const heading =
    run.label ||
    run.title ||
    (run.agent === "prepare"
      ? "Prepare environment"
      : run.setup === null
        ? "PR review"
        : run.setup
          ? "Setup"
          : "Unit tests");
  const target = run.number > 0 ? "#" + run.number : subject(run.number);
  const log =
    run.setup !== null || run.agent === "command" || run.agent === "dotnet";
  // A model wrote these, usually as Markdown.
  const written =
    !log &&
    (!run.step ||
      !!run.assignment ||
      ["read", "write", "prepare"].includes(run.agent ?? ""));
  const lines = run.result ? run.result.split("\n").length : 0;
  const owner = !run.manualChain || !!run.manualOwner;
  const approval = admin && owner && run.state === "Awaiting approval";
  const cancel = () => send("runs/" + run.id + "/cancel", {}, () => {});
  const answer = (yes: boolean) =>
    send("runs/" + run.id + "/answer", { sha: run.sha, yes }, () => {});

  function rerun() {
    if (!admin || run.agent === "proposal" || run.state === "Trial ready")
      return null;
    if (
      (run.automatic || run.manualOwner) &&
      run.agent !== "parallel" &&
      ["Interrupted", "Blocked"].includes(run.state)
    )
      return (
        <button
          disabled={busy}
          onClick={() => {
            if (
              run.manualChain &&
              !confirm(
                "Resume this trial with the original workflow and accounts? The step will check the pull request again. Nothing will be published.",
              )
            )
              return;
            send(
              "runs/" + run.id + "/decision",
              { decision: "resume" },
              () => {},
              run.manualChain
                ? () =>
                    fail(
                      "Resume from the original device with the same accounts connected.",
                    )
                : undefined,
            );
          }}
        >
          {run.manualChain ? "Resume trial" : "Resume workflow"}
        </button>
      );
    if (
      [
        "Preparing",
        "Waiting",
        "Reviewing",
        "Queued",
        "Awaiting approval",
      ].includes(run.state) ||
      (run.agent === "parallel" && run.state === "Blocked")
    )
      return (
        <button disabled={busy} onClick={cancel}>
          {run.manualChain
            ? "Cancel trial"
            : run.agent === "write" && run.state === "Preparing"
              ? "Stop agent"
              : "Cancel"}
        </button>
      );
    if (run.assignment)
      return ["Blocked", "Interrupted"].includes(run.state) ? (
        <button
          disabled={busy}
          onClick={() => {
            if (
              run.provider &&
              !confirm(
                "Retry using the original personal account and model on this device? The task will be sent again.",
              )
            )
              return;
            send(
              "runs/" + run.id + "/decision",
              { decision: "retry-assignment" },
              () => {},
              run.provider
                ? () =>
                    fail(
                      "Retry from the original device with its original account connected.",
                    )
                : undefined,
            );
          }}
        >
          Retry task
        </button>
      ) : null;
    if (run.manualChain) return null;
    if (run.step)
      return run.agent !== "approval" &&
        run.agent !== "wait" &&
        run.agent !== "parallel" ? (
        <button onClick={() => retryStep(run)}>Try this step</button>
      ) : null;
    return (
      <button
        onClick={() =>
          run.agent === "prepare"
            ? prepare(run.repo)
            : run.setup !== null
              ? command(run.repo, run.number, !!run.setup)
              : start(run.repo, String(run.number))
        }
      >
        {run.setup !== null ? "Run again" : "Run review trial"}
      </button>
    );
  }
  const trusted = admin && !run.step && run.number > 0;
  const commands = [
    trusted && ["Stopped", "Ready", "Busy"].includes(project?.runner || "") && (
      <button
        key="tests"
        disabled={busy}
        onClick={() => command(run.repo, run.number, false)}
      >
        Run .NET tests
      </button>
    ),
    trusted && project?.docker && project.runner && (
      <button
        key="docker"
        disabled={busy}
        onClick={() => command(run.repo, run.number, false, true)}
      >
        Run with Docker
      </button>
    ),
    rerun(),
  ].filter(Boolean);

  const decline = approval && run.agent === "proposal" && (
    <button disabled={busy} onClick={() => answer(false)}>
      {run.push ? "Decline change" : "Decline draft"}
    </button>
  );
  const facts: [string, ReactNode][] = [["Project", run.repo]];
  if (run.number)
    facts.push([run.number > 0 ? "Pull request" : "Request", target]);
  if (brief && (brief.startedFrom || brief.branch))
    facts.push(["Branch", <Branch brief={brief} />]);
  if (run.sha) facts.push(["Commit", <code>{run.sha.slice(0, 8)}</code>]);
  if (run.merged) facts.push(["Merged into", run.merged]);
  if (agent) facts.push(["Agent", agent]);
  facts.push(["Started", <Started created={run.created} />]);
  if (run.step && run.version !== null)
    facts.push(["Workflow", "v" + run.version]);
  else if (run.helper_version)
    facts.push(["Workflow", "v" + run.helper_version]);
  if (run.scope) facts.push(["Developer scope", "v" + run.scope]);
  if (run.manualChain)
    facts.push([
      "Trial",
      "#" +
        run.manualChain +
        " · No publication" +
        (run.manualOwner ? "" : " · Started on another device"),
    ]);
  if (run.provider)
    facts.push([
      "Account",
      "Personal · " +
        (run.provider === "claude" ? "Claude Code" : "ChatGPT via Codex"),
    ]);
  if (run.provider && run.personalModel)
    facts.push(["Model", run.personalModel]);
  if (run.memory)
    facts.push(["Reserved", run.cpu + " vCPU · " + run.memory + " MiB"]);
  if (run.delivery) facts.push(["Delivery", run.delivery]);

  return (
    <section className="body runPage" ref={page}>
      <header>
        <button
          ref={leave}
          className="runBack"
          aria-label={"Back to " + from}
          onClick={back}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m15 6-6 6 6 6" />
          </svg>
          {from}
        </button>
        <h2>Run #{run.id}</h2>
        {discuss && (
          <button onClick={discuss}>
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinejoin="round"
            >
              <path d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H7l-4 3v-3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5Z" />
              <path d="M4.6 6h6.8M4.6 8.3h4.2" />
            </svg>
            Discuss this run
          </button>
        )}
      </header>
      {alerts}
      <div className="runGrid">
        <div className="runHero">
          <div className="runHead">
            <p className="runState">
              <Mark kind={mark(run)} />
              {run.state}
              {run.answer !== null && (
                <span className="runAnswer">
                  Answer: {run.answer ? "Yes" : "No"}
                </span>
              )}
            </p>
            <h1>{heading}</h1>
            <p className="runSub">
              <span>
                {run.repo} {target}
                {run.title && run.title !== heading && " · " + run.title}
              </span>
              {brief && (brief.startedFrom || brief.branch) && (
                <span className="runBranch" title="Branch">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinecap="round"
                  >
                    <circle cx="4.5" cy="3.5" r="1.75" />
                    <circle cx="4.5" cy="12.5" r="1.75" />
                    <circle cx="11.5" cy="5.5" r="1.75" />
                    <path d="M4.5 5.25v5.5M11.5 7.25c0 2-1.5 2.5-3.5 2.5-1.6 0-2.9.3-3.4 1.1" />
                  </svg>
                  <Branch brief={brief} />
                </span>
              )}
            </p>
          </div>
          {commands.length > 0 && <div className="runActions">{commands}</div>}
        </div>

        <div className="runMain">
          {run.question && (
            <section className="runQuestion" aria-label="Question">
              <h3>Question</h3>
              <p>{run.question}</p>
            </section>
          )}
          {brief && (
            <RunBrief
              key={"brief" + run.id}
              brief={brief}
              run={run}
              runs={runs}
              open={open}
            />
          )}
          <section
            className={"runOutput" + (log ? " log" : "")}
            aria-label={log ? "Output" : "Result"}
          >
            <div className="runTop">
              <h3>{log ? "Output" : "Result"}</h3>
              {lines > 60 && (
                <button
                  onClick={() =>
                    output.current?.scrollIntoView({ block: "end" })
                  }
                >
                  Jump to end
                </button>
              )}
            </div>
            {run.assignment === "Manual" && (
              <p className="runNote">
                Based on the PR diff only. No tests were run.
              </p>
            )}
            <div ref={output}>
              {!run.result ? (
                <p className="runNote">
                  {!admin && ["approval", "notify"].includes(run.agent ?? "")
                    ? "Details are visible to administrators."
                    : unfinished.includes(run.state)
                      ? "Waiting for the step…"
                      : "No result was recorded."}
                </p>
              ) : written ? (
                <Markdown text={run.result} />
              ) : (
                <pre>{run.result}</pre>
              )}
            </div>
          </section>
          {run.step && run.version !== null && run.data && (
            <section className="runData" aria-label="Outputs">
              <h3>Outputs</h3>
              <dl>
                {Object.entries(run.data).map(([name, value]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{JSON.stringify(value)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {admin && ["write", "prepare"].includes(run.agent ?? "") && (
            <Activity
              key={"activity" + run.id}
              id={run.id}
              active={run.state === "Preparing"}
            />
          )}
          {admin &&
          run.step &&
          ["Done", "Trial ready", "Awaiting approval"].includes(run.state) ? (
            <Changes
              key={run.id}
              id={run.id}
              push={!!run.push}
              approve={
                run.agent === "proposal" && run.state === "Awaiting approval"
                  ? () =>
                      send(
                        "runs/" + run.id + "/answer",
                        { sha: run.sha, yes: true, proposal: true },
                        () => {},
                      )
                  : undefined
              }
              decline={decline}
            />
          ) : (
            decline && <div className="chDecide">{decline}</div>
          )}
        </div>

        <div className="runRail">
          <div className="runRailIn">
            {admin && run.state === "Trial ready" && (
              <TrialReview
                key={run.id}
                current={run}
                busy={busy}
                runs={runs}
                publishing={!!project?.publish}
                accept={accept}
                open={open}
                cancel={cancel}
              />
            )}
            {approval && run.agent !== "proposal" && (
              <section className="runDecide" aria-label="Approval">
                <h2>Your answer is needed</h2>
                <p>The workflow continues with the answer you give.</p>
                <div>
                  <button disabled={busy} onClick={() => answer(true)}>
                    Yes
                  </button>
                  <button disabled={busy} onClick={() => answer(false)}>
                    No
                  </button>
                </div>
              </section>
            )}
            <RunChain
              runs={runs.includes(run) ? runs : [...runs, run]}
              current={run}
              select={open}
            />
            {run.parent !== null && !runs.some((r) => r.id === run.parent) && (
              <div className="runParent">
                <button onClick={() => open(run.parent!, run.repo)}>
                  Open parent run #{run.parent}
                </button>
              </div>
            )}
            <div className="runFacts">
              <h3>Details</h3>
              <dl>
                {facts.map(([name, value]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
