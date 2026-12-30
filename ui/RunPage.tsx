import { canTry } from "./WorkflowTrial";
import { answerOf } from "./steps";
import { useMemo, useRef, useState, type ReactNode } from "react";
import type { Run, Snapshot } from "./app";
import type { Problem } from "./Problems";
import { Activity, Repair, splitRepair, useEntries } from "./Activity";
import { Dots } from "./Dots";
import { Look } from "./Look";
import { EarlierResults, prints } from "./EarlierResults";
import { Markdown } from "./Markdown";
import { NextStep, type Next } from "./NextStep";
import { Branch, RunBrief, useBrief } from "./RunBrief";
import {
  Mark,
  RunChain,
  Worked,
  mark,
  stateText,
  subject,
  type First,
  issueOf,
} from "./RunChain";
import { Facts, OnGitHub, RunFrame, Started } from "./RunFrame";
import { PageLink } from "./PageLink";
import { taskHash } from "./routes";
import { TrialReview } from "./TrialReview";
import type { Reply } from "./Workflow";

type Props = {
  run: Run;
  runs: Run[];
  projects: Snapshot["projects"];
  admin: boolean;
  busy: boolean;
  from: string;
  back: () => void;
  alerts: ReactNode;
  open: (id: number, repo?: string) => void;
  openTask: (id: number) => void;
  /** The step of the Slack request that this run follows. */
  first?: First;
  discuss?: () => void;
  /** Lets Assistant prepare what it suggested for this run. */
  prepare?: (run: number) => void;
  /** The runs whose suggestion is prepared. The plan below asks to decide. */
  prepared?: number[];
  /** What an earlier look at this step suggested, if nobody did it yet. */
  openAdvice?: Problem;
  send: (
    path: string,
    body: unknown,
    done: (value: any) => void,
    conflict?: (reason: string) => void,
    failed?: (reason: string) => void,
  ) => unknown;
  start: (repo: string, pr: string) => void;
  retryStep: (run: Run) => void;
  accept: (
    held: { id: number; sha: string | null }[],
    always?: boolean,
    failed?: (reason: string) => void,
  ) => void;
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

/** The answer to an approval step. */
function Approval({
  busy,
  next,
  reply,
  answer,
}: {
  busy: boolean;
  next?: Next;
  /** The step wants words or a choice, not only Yes. */
  reply?: Reply | null;
  answer: (
    yes: boolean,
    always: boolean,
    text: string | undefined,
    failed: (reason: string) => void,
  ) => void;
}) {
  const [always, setAlways] = useState(false);
  const [text, setText] = useState("");
  // A long result can hide the top of the page, so it is said here.
  const [error, fail] = useState("");
  const give = (yes: boolean) => {
    fail("");
    answer(yes, yes && always, yes && reply ? text.trim() : undefined, fail);
  };
  return (
    <section className="runDecide" aria-label="Approval">
      <h2>Your answer is needed</h2>
      {next === null && <p>The workflow continues with the answer you give.</p>}
      <NextStep
        next={next}
        ways={[
          [reply ? "Answer" : "Approve", true],
          ["Decline", false],
        ]}
      />
      {reply?.type === "text" && (
        <textarea
          aria-label="Your answer"
          rows={4}
          maxLength={1000}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      )}
      {reply?.type === "choice" &&
        reply.choices.map((choice) => (
          <label key={choice}>
            <input
              type="radio"
              name="choice"
              checked={text === choice}
              onChange={() => setText(choice)}
            />
            {choice}
          </label>
        ))}
      {!reply && (
        <label>
          <input
            type="checkbox"
            checked={always}
            onChange={(e) => setAlways(e.target.checked)}
          />
          Always approve this step
        </label>
      )}
      {always && (
        <p>
          Every later run goes on without asking anyone, until the question
          changes. Change it back in Settings.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <div>
        <button
          className="primary"
          disabled={busy || (!!reply && !text.trim())}
          onClick={() => give(true)}
        >
          {reply ? "Send answer" : "Approve"}
        </button>
        <button disabled={busy} onClick={() => give(false)}>
          Decline
        </button>
      </div>
    </section>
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
  openTask,
  first,
  discuss,
  prepare,
  prepared,
  openAdvice,
  send,
  start,
  retryStep,
  accept,
  fail,
}: Props) {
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

  const heading = run.label || run.title || "PR review";
  const target =
    run.number > 0 ? "#" + run.number : subject(run.number, run.source);
  const log = prints(run);
  const asked = run.stepType === "approval";
  // A model wrote these, usually as Markdown.
  const written =
    !log &&
    (!run.step ||
      !!run.assignment ||
      ["read", "write"].includes(run.stepType ?? ""));
  const lines = run.result ? run.result.split("\n").length : 0;
  const approval = admin && run.state === "Awaiting approval";
  const cancel = (failed?: (reason: string) => void) =>
    send("runs/" + run.id + "/cancel", {}, () => {}, undefined, failed);
  const active =
    ["Preparing", "Reviewing"].includes(run.state) ||
    (run.state === "Waiting" && run.stepType === "notify");
  const work = useEntries(
    admin ? "/api/v1/runs/" + run.id + "/activity" : undefined,
    active || !!run.repairing,
  );

  function rerun() {
    if (!admin || run.state === "Trial ready") return null;
    if (
      run.automatic &&
      run.stepType !== "parallel" &&
      ["Interrupted", "Blocked"].includes(run.state)
    )
      return (
        <button
          disabled={busy}
          title="Runs this step again. The workflow then goes on from here."
          onClick={() =>
            send(
              "runs/" + run.id + "/decision",
              { decision: "resume" },
              () => {},
            )
          }
        >
          Retry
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
      (run.stepType === "parallel" && run.state === "Blocked")
    )
      return (
        <button disabled={busy} onClick={() => cancel()}>
          {run.stepType === "write" && run.state === "Preparing"
            ? "Stop agent"
            : asked
              ? "Stop this run"
              : "Cancel"}
        </button>
      );
    if (issueOf(run.source) && run.canRestart)
      return (
        <button
          disabled={busy}
          title="Start the current workflow with the latest issue text."
          onClick={() => send("starts/" + -run.number + "/retry", {}, () => {})}
        >
          Start again
        </button>
      );
    if (run.assignment)
      return ["Blocked", "Interrupted"].includes(run.state) ? (
        <button
          disabled={busy}
          onClick={() => {
            send(
              "runs/" + run.id + "/decision",
              { decision: "retry-assignment" },
              () => {},
            );
          }}
        >
          Retry
        </button>
      ) : null;
    if (run.step)
      return canTry(run.stepType) ? (
        <button onClick={() => retryStep(run)}>Test this step</button>
      ) : null;
    if (run.number <= 0) return null;
    return (
      <button onClick={() => start(run.repo, String(run.number))}>
        Test again
      </button>
    );
  }
  const commands = [rerun()].filter(Boolean);

  const link = (to: string, text: ReactNode) => (
    <OnGitHub repo={run.repo} to={to}>
      {text}
    </OnGitHub>
  );
  const inJira = (url: string) => (
    <a href={url} target="_blank" rel="noreferrer">
      {target}
    </a>
  );
  const facts: [string, ReactNode][] = [["Project", run.repo]];
  if (run.number > 0)
    facts.push(["Pull request", link("/pull/" + run.number, target)]);
  else if (run.source?.kind === "issue")
    facts.push(["Trigger", link("/issues/" + run.source.number, target)]);
  else if (run.source?.kind === "jira")
    facts.push(["Trigger", inJira(run.source.url)]);
  else if (run.source) facts.push(["Trigger", target]);
  else if (run.number)
    facts.push([
      "Request",
      first?.open ? <button onClick={first.open}>{target}</button> : target,
    ]);
  if (run.task)
    facts.push([
      "Task",
      <PageLink href={taskHash(run.task)} open={() => openTask(run.task!)}>
        {run.taskTitle || "#" + run.task}
      </PageLink>,
    ]);
  if (brief && (brief.startedFrom || brief.branch))
    facts.push(["Branch", <Branch brief={brief} />]);
  if (run.sha)
    facts.push([
      "Commit",
      link("/commit/" + run.sha, <code>{run.sha.slice(0, 8)}</code>),
    ]);
  if (run.merged) facts.push(["Merged into", run.merged]);
  if (agent) facts.push(["Agent", agent]);
  if (run.place) facts.push(["Runs on", run.place]);
  facts.push(["Started", <Started created={run.created} />]);
  if (run.worked || run.workingSince != null)
    facts.push([
      "Worked",
      <Worked worked={run.worked} since={run.workingSince} />,
    ]);
  if (run.step && run.version !== null)
    facts.push(["Workflow", "v" + run.version]);
  else if (run.helper_version)
    facts.push(["Workflow", "v" + run.helper_version]);
  if (run.scope) facts.push(["Developer scope", "v" + run.scope]);
  if (run.pull)
    facts.push(["Draft PR", link("/pull/" + run.pull, "#" + run.pull)]);
  if (run.pushed)
    facts.push([
      "Pushed",
      <>
        {link("/commit/" + run.pushed, <code>{run.pushed.slice(0, 8)}</code>)}
        {run.branch && (
          <>
            {" to "}
            <code>{run.branch}</code>
          </>
        )}
      </>,
    ]);

  // Each part has a key, so it keeps its state where it moves on the page.
  const question = run.question && (
    <section key="question" className="runQuestion" aria-label="Question">
      <h3>Question</h3>
      <p>{run.question}</p>
    </section>
  );
  const { repair: repairing, others } = splitRepair(work.entries);
  const repair = repairing ? (
    <Repair
      key="repair"
      {...repairing}
      active={active || !!run.repairing}
      answer={run.ask && discuss ? discuss : undefined}
    />
  ) : (
    run.repair && (
      <section key="repair" className="runQuestion" aria-label="Repair">
        <h3>Repaired by Assistant</h3>
        <p>{run.repair}</p>
      </section>
    )
  );
  // The first line says what to change.
  const skipped = run.looked === "Skipped";
  const suggestion = skipped ? openAdvice?.detail : run.advice;
  const [change, ...reasons] = suggestion?.split("\n") ?? [];
  const about = skipped ? (openAdvice?.run ?? run.lookedAt) : run.id;
  const looking = run.looked === "Asked" || run.looked === "Looking";
  // Each step gets one look by itself, and another one if a run takes much
  // longer. Otherwise a person decides.
  const lookable =
    admin &&
    ["Done", "Trial ready", "Blocked"].includes(run.state) &&
    !!run.worked &&
    (run.worked >= 600 || !!run.looked);
  const advice = (change || looking || lookable) && (
    <section key="advice" className="runAdvice" aria-label="Suggestion">
      <h3>{change ? "Suggestion from Assistant" : "Assistant"}</h3>
      {skipped && about && (
        <p>
          Assistant already looked at this step in{" "}
          <button
            type="button"
            className="runLink"
            onClick={() => open(about, run.repo)}
          >
            Run #{about}
          </button>
          . It looks again by itself if a run takes at least twice as long.
          {change && " This suggestion from then is not done yet:"}
        </p>
      )}
      {change && (
        <>
          <p>{change}</p>
          <details>
            <summary>Details</summary>
            <Markdown text={reasons.join("\n")} />
          </details>
        </>
      )}
      {looking ? (
        <p role="status">
          {run.looked === "Asked"
            ? "Assistant looks at this run soon."
            : "Assistant is looking at this run"}
          {run.looked === "Looking" && <Dots />}
        </p>
      ) : run.looked === "Failed" ? (
        <p>Assistant could not look at this run.</p>
      ) : (
        run.looked === "Looked" &&
        !change && (
          <p>Assistant looked at this run and has nothing to suggest.</p>
        )
      )}
      <div>
        {change && about && prepare && !prepared?.includes(about) && (
          <button
            disabled={busy}
            title="Assistant prepares it for you to check. Nothing changes before you save it."
            onClick={() => prepare(about)}
          >
            Prepare this change
          </button>
        )}
        {lookable && !looking && (
          <button
            disabled={busy}
            title="Assistant finds out where the time went and what was missing. It changes nothing."
            onClick={() => send("runs/" + run.id + "/advice", {}, () => {})}
          >
            {(change && !skipped) || run.looked === "Looked"
              ? "Look again"
              : "Look at this run"}
          </button>
        )}
      </div>
    </section>
  );
  const input = brief && (
    <RunBrief
      key={"brief" + run.id}
      brief={brief}
      run={run}
      runs={runs}
      open={open}
    />
  );
  const result = (
    <section
      key="result"
      className={"runOutput" + (log ? " log" : "")}
      aria-label={asked ? "Question" : log ? "Output" : "Result"}
    >
      <div className="runTop">
        <h3>{asked ? "Question" : log ? "Output" : "Result"}</h3>
        {lines > 60 && (
          <button
            onClick={() => output.current?.scrollIntoView({ block: "end" })}
          >
            Jump to end
          </button>
        )}
      </div>
      {run.assignment === "Manual" && (
        <p className="runNote">Based on the PR diff only. No tests were run.</p>
      )}
      <div ref={output}>
        {!run.result ? (
          <p className="runNote">
            {!admin && ["approval", "notify"].includes(run.stepType ?? "")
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
  );
  const earlier = admin && asked && (
    <EarlierResults
      key={"earlier" + run.id}
      run={run}
      runs={runs}
      open={open}
    />
  );
  const outputs = run.step && run.version !== null && run.data && (
    <section key="outputs" className="runData" aria-label="Outputs">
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
  );
  const activity = admin && (
    <Activity
      key={"activity" + run.id}
      entries={others}
      error={work.error}
      active={active}
    />
  );
  const look = admin && (
    <Look key={"look" + run.id} id={run.id} active={active} />
  );

  return (
    <RunFrame
      id={run.id}
      title={"Run #" + run.id}
      from={from}
      back={back}
      alerts={alerts}
      tools={
        discuss && (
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
        )
      }
    >
      <div className="runHero">
        <div className="runHead">
          <p className="runState">
            <Mark kind={mark(run)} />
            {stateText(run.state, run)}
            {run.answer !== null && (
              <span className="runAnswer">
                Answer: {answerOf(run, run.answer)}
              </span>
            )}
          </p>
          <h1>{heading}</h1>
          <p className="runSub">
            <span>
              {run.repo}{" "}
              {run.number > 0
                ? link("/pull/" + run.number, target)
                : run.source?.kind === "issue"
                  ? link("/issues/" + run.source.number, target)
                  : run.source?.kind === "jira"
                    ? inJira(run.source.url)
                    : target}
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
        {/* Live work is what people come for. Later the result leads. */}
        {active
          ? [
              question,
              repair,
              advice,
              activity,
              look,
              input,
              result,
              earlier,
              outputs,
            ]
          : [
              question,
              repair,
              advice,
              input,
              result,
              earlier,
              outputs,
              activity,
              look,
            ]}
      </div>

      <div className="runRail">
        <div className="runRailIn">
          {admin && run.state === "Trial ready" && (
            <TrialReview
              key={run.id}
              current={run}
              busy={busy}
              runs={runs}
              next={brief?.next}
              accept={accept}
              open={open}
              cancel={cancel}
            />
          )}
          {approval && (
            <Approval
              key={"answer" + run.id}
              busy={busy}
              next={brief?.next}
              reply={run.wants}
              answer={(yes, always, text, failed) =>
                send(
                  "runs/" + run.id + "/answer",
                  { sha: run.sha, yes, always, text },
                  () => {},
                  undefined,
                  failed,
                )
              }
            />
          )}
          <RunChain
            runs={runs.includes(run) ? runs : [...runs, run]}
            current={run}
            select={open}
            first={first}
          />
          {run.parent !== null && !runs.some((r) => r.id === run.parent) && (
            <div className="runParent">
              <button onClick={() => open(run.parent!, run.repo)}>
                Open parent run #{run.parent}
              </button>
            </div>
          )}
          <Facts facts={facts} />
        </div>
      </div>
    </RunFrame>
  );
}
