// What Assistant says in the conversation about a job that it repairs.
import { useState } from "react";
import type { Run } from "./app";
import { Repair, splitRepair, useEntries } from "./Activity";
import { Markdown } from "./Markdown";
import { runHash } from "./routes";

export type Provide = (
  run: Run,
  given: {
    answer: string;
    values: Record<string, string>;
    decline?: boolean;
    outside?: boolean;
  },
  done: (result: {
    run: number | null;
    testing?: boolean;
    outside?: boolean;
  }) => void,
  failed: (reason: string) => void,
) => void;

const READ = "mergeyard-read-repairs";
/** The repairs that somebody took off the conversation in this browser. */
export function useReadRepairs() {
  const [read, set] = useState<number[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(READ) ?? "[]");
    } catch {
      return [];
    }
  });
  const add = (run: number) => {
    const next = [...read, run].slice(-100);
    localStorage.setItem(READ, JSON.stringify(next));
    set(next);
  };
  return [read, add] as const;
}

/** How long a finished repair stays in the conversation, in seconds. */
const RECENT = 24 * 60 * 60;
/** Assistant repaired it and needs nothing any more. */
export const repaired = (r: Run) => !r.repairing && !r.ask && !!r.repair;

/** The runs of a project that Assistant repairs now, has a question about or
 *  repaired lately, oldest first. A newer run of the same step makes a
 *  question and a finished repair obsolete. */
export function repairsOf(runs: Run[], repo?: string, read: number[] = []) {
  const since = Date.now() / 1000 - RECENT;
  const newest = new Map<string, number>();
  const key = (r: Run) => [r.repo, r.number, r.step].join("\n");
  for (const r of runs)
    if (r.step) newest.set(key(r), Math.max(r.id, newest.get(key(r)) ?? 0));
  return runs
    .filter(
      (r) =>
        (!repo || r.repo === repo) &&
        (r.repairing ||
          ((r.ask ||
            (repaired(r) && r.updated > since && !read.includes(r.id))) &&
            (!r.step || newest.get(key(r)) === r.id))),
    )
    .sort((a, b) => a.id - b.id);
}

const about = (run: Run) =>
  ["Run #" + run.id, run.label || run.title].filter(Boolean).join(" · ");

function Working({ run }: { run: Run }) {
  const { entries } = useEntries("/api/v1/runs/" + run.id + "/activity", true);
  const { repair } = splitRepair(entries);
  return repair ? (
    <Repair {...repair} active />
  ) : (
    <p className="paNote">Looking at the problem…</p>
  );
}

function Question({
  run,
  ask,
  busy,
  provide,
  done,
}: {
  run: Run;
  ask: NonNullable<Run["ask"]>;
  busy: boolean;
  provide: Provide;
  done: (text: string) => void;
}) {
  const [answer, setAnswer] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  const secret = ask.values.length > 0;
  const changes = ask.changes;
  // An approval needs no words.
  const plan = ask.outside;
  const words = !secret && !changes && !plan;
  const ready = !words
    ? ask.values.every((v) => values[v.name]?.trim())
    : !ask.question || answer.trim();
  return (
    <>
      <Markdown text={ask.question || ask.report} />
      {ask.question && (
        <details>
          <summary>What Assistant found</summary>
          <Markdown text={ask.report} />
        </details>
      )}
      <form
        className="paAsk"
        aria-label={"Answer for run #" + run.id}
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || busy) return;
          setProblem("");
          provide(
            run,
            { answer, values, ...(plan && { outside: true }) },
            ({ run: next, testing, outside }) => {
              // The secrets are not needed here any more.
              setValues({});
              // Its commands show here from now on.
              if (outside) return;
              if (testing)
                return done(
                  "MergeYard tests the new settings first." +
                    (ask.solved
                      ? ""
                      : " The step starts again once they pass."),
                );
              done(
                (secret ? "Saved. " : "") +
                  (next === null
                    ? "Start the step again from its page."
                    : next === run.id
                      ? "Run #" + run.id + " goes on."
                      : "Run #" + next + " does the step again."),
              );
            },
            setProblem,
          );
        }}
      >
        {ask.values.map((v) => (
          <label key={v.name}>
            <span>{v.label}</span>
            <input
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={values[v.name] ?? ""}
              onChange={(e) =>
                setValues({ ...values, [v.name]: e.target.value })
              }
            />
            <small>
              Saved as the variable <code>{v.name}</code> for the jobs of{" "}
              {run.repo}. No model is sent this field.
            </small>
          </label>
        ))}
        {changes && (
          <dl className="paChanges">
            {changes.map((c) => (
              <div key={c.name}>
                <dt>{c.name}</dt>
                <dd>
                  <del>{c.before}</del> → <b>{c.after}</b>
                  {c.about && <small>{c.about}</small>}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {changes && (
          <small>
            These apply to every job of {run.repo}, once they passed a test.
          </small>
        )}
        {plan && (
          <section className="paOutside" aria-label="Plan">
            <h4>Assistant asks to work outside of the job, once</h4>
            <Markdown text={plan} />
            {ask.place && (
              <small>
                It works directly on {ask.place.computer} until it is done, with
                the account of that computer's user. It can reach their files,
                keys and sign-ins there. Approve only what you understand.
              </small>
            )}
            {ask.tried && <p role="alert">Last time: {ask.tried}</p>}
          </section>
        )}
        {words && (
          <label>
            <span>
              {ask.question ? "Your answer" : "Your answer (optional)"}
            </span>
            <textarea
              rows={2}
              maxLength={4000}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            />
          </label>
        )}
        {problem && <p role="alert">{problem}</p>}
        <div className="paAnswer">
          <button className="primary" disabled={!ready || busy}>
            {plan
              ? "Allow once"
              : changes
                ? ask.solved
                  ? "Test and use"
                  : "Test and retry"
                : secret
                  ? "Save and retry"
                  : "Retry"}
          </button>
          {(changes || plan) && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                provide(
                  run,
                  { answer: "", values: {}, decline: true },
                  () =>
                    done(
                      plan
                        ? "Assistant does not work outside."
                        : "The present settings stay.",
                    ),
                  setProblem,
                )
              }
            >
              {plan ? "Do not allow" : "Keep present settings"}
            </button>
          )}
        </div>
      </form>
    </>
  );
}

/** What it did stays here, so nobody has to look for it on the run's page. */
function Repaired({ run, dismiss }: { run: Run; dismiss: () => void }) {
  // The first paragraph says what became of it.
  const [first, ...rest] = run.repair!.trim().split(/\n\s*\n/);
  return (
    <>
      <p>
        <b>Assistant repaired this, and the step went on.</b>
      </p>
      <Markdown text={first!} />
      {rest.length > 0 && (
        <details>
          <summary>What Assistant found and did</summary>
          <Markdown text={rest.join("\n\n")} />
        </details>
      )}
      <div className="paAnswer">
        <a className="linkButton" href={runHash(run.id, run.repo)}>
          Open run
        </a>
        <button
          type="button"
          title="Remove this from the conversation. It stays on the page of the run."
          onClick={dismiss}
        >
          Dismiss
        </button>
      </div>
    </>
  );
}

export function RepairTalk({
  runs,
  busy,
  provide,
  stop,
  dismiss,
  done,
}: {
  runs: Run[];
  /** Takes a finished repair off the conversation. */
  dismiss: (run: number) => void;
  /** Ends work outside of where the job runs. */
  stop: (run: Run) => void;
  busy: boolean;
  provide: Provide;
  done: (text: string) => void;
}) {
  return runs.map((run) => (
    <div
      key={run.id}
      className={
        "paLine paRepair" +
        (run.ask && !run.repairing
          ? " paAsking"
          : repaired(run)
            ? " paRepaired"
            : "")
      }
      role="group"
      aria-label={"Assistant on run #" + run.id}
    >
      <h3>Assistant · {about(run)}</h3>
      {run.repairing ? (
        <>
          <Working run={run} />
          {!!run.outside && (
            <button type="button" disabled={busy} onClick={() => stop(run)}>
              Stop Assistant
            </button>
          )}
        </>
      ) : run.ask ? (
        <Question
          run={run}
          ask={run.ask}
          busy={busy}
          provide={provide}
          done={done}
        />
      ) : (
        <Repaired run={run} dismiss={() => dismiss(run.id)} />
      )}
    </div>
  ));
}

/** The same in one line, while the conversation is closed. */
export function RepairState({ runs, show }: { runs: Run[]; show: () => void }) {
  const run =
    runs.find((r) => r.ask) ?? runs.find((r) => r.repairing) ?? runs.at(-1);
  if (!run) return null;
  return (
    <p className="paNote paRepairState" role="status">
      <span>
        {run.ask
          ? "Assistant needs you for run #" + run.id
          : repaired(run)
            ? "Assistant repaired a technical problem of run #" + run.id
            : "Assistant is solving a technical problem of run #" + run.id}
        {runs.length > 1 && " and " + (runs.length - 1) + " more"}
      </span>
      <button type="button" onClick={show}>
        {run.ask ? "Answer" : repaired(run) ? "Read" : "Watch"}
      </button>
    </p>
  );
}
