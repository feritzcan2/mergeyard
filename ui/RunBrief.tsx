import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Run } from "./app";
import type { Next } from "./NextStep";
import { Mark } from "./RunChain";
import { answerOf, type Labels } from "./steps";

type Earlier = {
  step: string;
  name: string | null;
  stepType?: string | null;
  labels?: Labels | null;
  answer?: boolean;
  text?: string;
  truncated?: boolean;
  data?: Record<string, unknown>;
  unavailable?: string;
};
/** A step whose result the agent could open, but that its prompt only names. */
type Other = { run: number; name: string; answer: boolean; label?: string };
export type Brief = {
  /** The pull request's branch and the branch it goes into. */
  branch: string | null;
  target: string | null;
  /** The branch a step starts from when that is not the pull request. */
  startedFrom: string | null;
  task?: string;
  criteria?: string;
  system?: string;
  inputs?: Earlier[];
  others?: Other[];
  /** Where each answer leads, for a run that waits for one. */
  next?: Next;
};
const unknown = { branch: null, target: null, startedFrom: null };

/** What the run was given when it started. For administrators. The server
 *  asks GitHub for the branch of a run that never kept it. */
export function useBrief(run: Run, admin: boolean) {
  const [loaded, setLoaded] = useState<{
    id: number;
    state: string;
    brief: Brief;
  }>();
  useEffect(() => {
    if (!admin) return;
    const controller = new AbortController();
    fetch("/api/v1/runs/" + run.id + "/brief", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : Promise.reject()))
      .then((brief: Brief) =>
        setLoaded({ id: run.id, state: run.state, brief }),
      )
      .catch(() => {
        if (controller.signal.aborted) return;
        setLoaded((last) => ({
          id: run.id,
          state: run.state,
          brief: {
            ...(last?.id === run.id ? last.brief : unknown),
            next: null,
          },
        }));
      });
    return () => controller.abort();
  }, [admin, run.id, run.state]);
  if (!admin || loaded?.id !== run.id) return;
  // What the run was given stays. Where it goes on belongs to its state.
  const next =
    loaded.state === run.state ? (loaded.brief.next ?? null) : undefined;
  return { ...loaded.brief, next };
}

/** The two branches of a pull request, or the one a step starts from. */
export function Branch({ brief }: { brief: Brief }) {
  if (brief.startedFrom) return <code>{brief.startedFrom}</code>;
  if (!brief.branch) return null;
  return (
    <>
      <code>{brief.branch}</code>
      {brief.target && (
        <>
          <span className="rbInto"> into </span>
          <code>{brief.target}</code>
        </>
      )}
    </>
  );
}

/** Long text shows its first lines. The rest is one press away. */
export function Clamp({ text }: { text: string }) {
  const el = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const p = el.current;
    if (!p || open) return;
    const check = () => setLong(p.scrollHeight > p.clientHeight + 1);
    check();
    const watch = new ResizeObserver(check);
    watch.observe(p);
    return () => watch.disconnect();
  }, [text, open]);
  return (
    <>
      <p ref={el} className={"rbText" + (open ? "" : " clamp")}>
        {text}
      </p>
      {long && (
        <button
          className="rbMore"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </>
  );
}

/** The run of an earlier step, as far as this window knows the chain. */
function source(run: Run, runs: Run[], step: string) {
  const known = new Map(runs.map((r) => [r.id, r]));
  let at = run.parent;
  for (let n = 0; at !== null && n < 200; n++) {
    const earlier = known.get(at);
    if (!earlier) return;
    if (earlier.step === step && earlier.version === run.version)
      return earlier;
    at = earlier.parent;
  }
}

// A finished run shows its result first. A choice a person makes here stays
// for the runs they open next.
const working = ["Queued", "Preparing", "Reviewing", "Sending", "Waiting"];
let chosen: boolean | undefined;

/** What the agent of a step was given: where it works, what it was asked and
 *  what earlier steps told it. */
export function RunBrief({
  brief,
  run,
  runs,
  open,
}: {
  brief: Brief;
  run: Run;
  runs: Run[];
  open: (id: number, repo?: string) => void;
}) {
  const [shown, setShown] = useState(chosen ?? working.includes(run.state));
  if (!brief.system) return null;
  const pr = run.number > 0;
  const reads = run.stepType === "read";
  const inputs = brief.inputs ?? [];
  const others = brief.others ?? [];
  const given = pr
    ? reads
      ? "The diff of #" + run.number
      : "#" + run.number + " with its title, description and diff"
    : reads
      ? "Its title, its definition from Slack and the changes made for it so far"
      : "Its title and its definition from Slack";
  const parts = [
    brief.task && "task",
    inputs.length > 0 &&
      inputs.length + " earlier result" + (inputs.length > 1 ? "s" : ""),
    "full prompt",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <section className="runBrief" aria-label="Input">
      <details
        open={shown}
        onToggle={(e) => {
          const now = e.currentTarget.open;
          if (now === shown) return;
          chosen = now;
          setShown(now);
        }}
      >
        <summary>
          <h3>Input</h3>
          {!shown && (
            <span className="rbSum">
              {parts[0].toUpperCase() + parts.slice(1)}
            </span>
          )}
        </summary>
        <dl>
          {/* The title line names the branch. This is the unusual case. */}
          {brief.startedFrom && pr && (
            <div>
              <dt>Starts from</dt>
              <dd>
                <code>{brief.startedFrom}</code>
                <span className="rbInto">
                  {" "}
                  The pull request is context only.
                </span>
              </dd>
            </div>
          )}
          {brief.task && (
            <div>
              <dt>Task</dt>
              <dd>
                <Clamp text={brief.task} />
              </dd>
            </div>
          )}
          {brief.criteria && (
            <div>
              <dt>Success criteria</dt>
              <dd>
                <Clamp text={brief.criteria} />
              </dd>
            </div>
          )}
          <div>
            <dt>{pr ? "Pull request" : "Request"}</dt>
            <dd>{given}</dd>
          </div>
          {(inputs.length > 0 || run.parent !== null) && (
            <div>
              <dt>Earlier results</dt>
              <dd>
                {inputs.length === 0 ? (
                  others.length === 0 && (
                    <span className="rbInto">
                      No result of an earlier step was passed on.
                    </span>
                  )
                ) : (
                  <ul>
                    {inputs.map((input) => {
                      const from = source(run, runs, input.step);
                      return (
                        <li key={input.step}>
                          <p className="rbFrom">
                            {!input.unavailable && (
                              <Mark kind={input.answer ? "yes" : "no"} />
                            )}
                            <b>{input.name || input.step}</b>
                            {!input.unavailable && (
                              <span>
                                answered {answerOf(input, input.answer)}
                              </span>
                            )}
                            {from && (
                              <button onClick={() => open(from.id, from.repo)}>
                                Run #{from.id}
                              </button>
                            )}
                          </p>
                          {input.unavailable ? (
                            <p className="rbHint">
                              Not passed on in a test of one step.
                            </p>
                          ) : input.text ? (
                            <Clamp text={input.text} />
                          ) : (
                            <p className="rbHint">It gave no text.</p>
                          )}
                          {input.truncated && (
                            <p className="rbHint">
                              Shortened here. The agent can open the whole text.
                            </p>
                          )}
                          {input.data && (
                            <dl className="rbData">
                              {Object.entries(input.data).map(
                                ([name, value]) => (
                                  <div key={name}>
                                    <dt>{name}</dt>
                                    <dd>{JSON.stringify(value)}</dd>
                                  </div>
                                ),
                              )}
                            </dl>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {others.length > 0 && (
                  <p className="rbFrom rbOthers">
                    <span className="rbInto">
                      {inputs.length > 0 ? "It can also open" : "It can open"}
                    </span>
                    {others.map((other) => (
                      <span key={other.run}>
                        {other.name} ·{" "}
                        {other.label ?? (other.answer ? "Yes" : "No")}{" "}
                        <button onClick={() => open(other.run, run.repo)}>
                          Run #{other.run}
                        </button>
                      </span>
                    ))}
                  </p>
                )}
              </dd>
            </div>
          )}
          <div>
            <dt>Full prompt</dt>
            <dd>
              <details open={!brief.task}>
                <summary>Rules, task and criteria as sent to the model</summary>
                <pre tabIndex={0}>{brief.system}</pre>
              </details>
            </dd>
          </div>
        </dl>
      </details>
    </section>
  );
}
