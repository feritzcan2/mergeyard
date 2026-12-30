import { useEffect, useState, type ReactNode } from "react";
import { Steps, type Entry } from "./Activity";
import { marks, requestText, stage, type Request } from "./RequestLane";
import {
  plain,
  RequestActions,
  requestWork,
  slackNames,
  type Intake,
} from "./Requests";
import { PageLink } from "./PageLink";
import { taskHash } from "./routes";
import { Clamp } from "./RunBrief";
import {
  Mark,
  RunChain,
  Worked,
  span,
  subject,
  type ChainRun,
} from "./RunChain";
import { Facts, OnGitHub, RunFrame, Started } from "./RunFrame";
import "./request-page.css";

type Conversation = {
  instructions: string;
  /** All that the agent is told besides the thread. */
  system: string;
  messages: { author: string; body: string; ts: string }[];
  replies: {
    revision: number;
    kind: "question" | "definition" | "final";
    body: string;
    ts: string | null;
    actor: string | null;
    decision: string | null;
  }[];
  steps: (Entry & { revision: number })[];
};
/** Follows the agent while it works. */
function useConversation(r: Request, working: boolean) {
  const [loaded, setLoaded] = useState<{ id: number; data: Conversation }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const res = await fetch("/api/v1/slack/requests/" + r.id, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) throw Error();
        setLoaded({ id: r.id, data: await res.json() });
        setFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setFailed(true);
      }
      if (working) timer = window.setTimeout(load, 2000);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [r.id, r.revision, r.state, working]);
  return { data: loaded?.id === r.id ? loaded.data : undefined, failed };
}
function took(steps: Entry[]) {
  const end = Math.max(...steps.map((s) => s.finished ?? s.created));
  return span(end - steps[0].created);
}

type Props = Pick<Intake, "links" | "names"> & {
  request: Request;
  problems: { repo: string; code: string; detail: string }[];
  runs: (ChainRun & { repo: string })[];
  /** The name of the step that the channel's agent does. */
  step: string;
  busy: boolean;
  from: string;
  back: () => void;
  alerts: ReactNode;
  openRun: (id: number) => void;
  openTask: (id: number) => void;
  retry: (id: number, revision: number, resend?: boolean) => void;
};
/** The work of a channel's agent on one Slack request, in the form of a run:
 *  the thread, what the agent did for each message and the steps after it. */
export function RequestPage({
  request: r,
  links = [],
  names,
  problems,
  runs,
  step,
  busy,
  from,
  back,
  alerts,
  openRun,
  openTask,
  retry,
}: Props) {
  const name = slackNames(names);
  const link = links.find((l) => l.team === r.team && l.channel === r.channel);
  const state = requestText(r, links, problems);
  const working = state === "Working";
  const { data, failed } = useConversation(r, working);
  const { last, held, problem } = requestWork(r, runs, problems);
  const mark = marks[stage(r, link)[2]];
  const title = plain(r.title, name);
  const decided = data?.replies.filter((p) => p.actor).at(-1);
  const facts: [string, ReactNode][] = [
    ["Project", r.repo],
    ["Channel", name.channel(r.channel)],
    ["Asked by", name.person(r.author)],
    ["Started", <Started created={Number(r.thread)} />],
  ];
  if (r.task)
    facts.push([
      "Task",
      <PageLink href={taskHash(r.task)} open={() => openTask(r.task!)}>
        {"#" + r.task}
      </PageLink>,
    ]);
  if (r.worked || (working && r.workingSince != null))
    facts.push([
      "Worked",
      <Worked worked={r.worked} since={working ? r.workingSince : null} />,
    ]);
  if (decided?.actor)
    facts.push([decided.decision ?? "Decision", name.person(decided.actor)]);
  if (r.pull)
    facts.push([
      "Draft PR",
      <OnGitHub repo={r.repo} to={"/pull/" + r.pull}>
        #{r.pull}
      </OnGitHub>,
    ]);
  return (
    <RunFrame
      id={r.id}
      title={subject(-r.id)}
      from={from}
      back={back}
      alerts={alerts}
    >
      <div className="runHero">
        <div className="runHead">
          <p className="runState">
            <Mark kind={mark} />
            {state}
          </p>
          <h1>{step}</h1>
          <p className="runSub">
            <span>
              {r.repo} {subject(-r.id)}
              {title && " · " + title}
            </span>
          </p>
        </div>
        <div className="runActions">
          <RequestActions request={r} held={held} busy={busy} retry={retry} />
        </div>
      </div>
      <div className="runMain">
        {data && (
          <section className="runBrief" aria-label="Input">
            <details>
              <summary>
                <h3>Input</h3>
              </summary>
              <dl>
                {data.instructions.trim() && (
                  <div>
                    <dt>Channel instructions</dt>
                    <dd>
                      <Clamp text={data.instructions} />
                    </dd>
                  </div>
                )}
                <div>
                  <dt>Full prompt</dt>
                  <dd>
                    <details open={!data.instructions.trim()}>
                      <summary>
                        Rules and instructions as sent to the model
                      </summary>
                      <pre tabIndex={0}>{data.system}</pre>
                    </details>
                  </dd>
                </div>
              </dl>
            </details>
          </section>
        )}
        <section className="rqThread" aria-label="Conversation">
          <h3>Conversation</h3>
          {!data && (
            <p className="runNote" role={failed ? "alert" : undefined}>
              {failed
                ? "Could not load the conversation."
                : "Loading the conversation…"}
            </p>
          )}
          {data?.messages.map((message, i) => {
            const turn = i + 1;
            const newest = turn === data.messages.length;
            const active = newest && working;
            const steps = data.steps.filter((s) => s.revision === turn);
            const reply = data.replies.find((p) => p.revision === turn);
            return (
              <div className="rqTurn" key={turn}>
                <div className="rqSaid">
                  <p className="rqWho">
                    <b>{name.person(message.author)}</b>
                    <Started created={Number(message.ts)} />
                  </p>
                  <p className="rqText">{plain(message.body, name)}</p>
                </div>
                {steps.length > 0 ? (
                  <details className="rqSteps" open={newest}>
                    <summary>
                      {steps.length === 1 ? "1 step" : steps.length + " steps"}
                      {!active && " · " + took(steps)}
                    </summary>
                    <Steps entries={steps} active={active} />
                  </details>
                ) : (
                  reply && (
                    <p className="rqNote">
                      The agent’s steps were not recorded for this reply.
                    </p>
                  )
                )}
                {active && (
                  <p className="rqNote" role="status">
                    <Mark kind="live" />
                    The agent is working…
                  </p>
                )}
                {reply && (
                  <div className="rqSaid agent">
                    <p className="rqWho">
                      <b>Channel agent</b>
                      <span>
                        {reply.kind === "question" ? "Question" : "Definition"}
                      </span>
                      {reply.ts && <Started created={Number(reply.ts)} />}
                    </p>
                    <p className="rqText">{reply.body}</p>
                    {reply.actor && (
                      <p className="rqNote">
                        {reply.decision} by {name.person(reply.actor)}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {problem && (
            <p className="rqProblem" role="alert">
              {problem.detail}
            </p>
          )}
        </section>
      </div>
      <div className="runRail">
        <div className="runRailIn">
          <RunChain
            runs={runs}
            current={last}
            select={openRun}
            first={{ label: step, state, mark, request: r.id }}
          />
          <Facts facts={facts} />
        </div>
      </div>
    </RunFrame>
  );
}
