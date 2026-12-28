// What Assistant says in the conversation about a step that took long.
import { useEffect, useRef } from "react";
import type { Run } from "./app";
import type { Problem } from "./Problems";
import { suggests } from "./attention";
import { Steps, useEntries } from "./Activity";
import { Dots } from "./Dots";
import { Markdown } from "./Markdown";

/** A run that Assistant looks at now, or that it has a suggestion about. */
export type Look = {
  repo: string;
  run: number;
  name: string;
  minutes: number;
  /** Without it, Assistant is still looking. */
  suggestion?: Problem;
};

/** What the operator's press asks Assistant for. */
export const preparing = (run: number) =>
  "Prepare the change that you suggested for run #" + run + ".";
/** The run that such a message is about. */
export function preparedRun(message: string) {
  const run = Number(/ for run #(\d+)\.$/.exec(message)?.[1]);
  return run && message === preparing(run) ? run : undefined;
}

/** Oldest first. A new look at a run stands for its earlier suggestion. */
export function looksOf(runs: Run[], open: Problem[], repo?: string): Look[] {
  const looking = runs.filter(
    (r) => r.looked === "Asked" || r.looked === "Looking",
  );
  const again = new Set(looking.map((r) => r.id));
  return [
    ...looking.map((r) => ({
      repo: r.repo,
      run: r.id,
      name: r.label || r.title || "",
      minutes: Math.floor((r.worked ?? 0) / 60),
    })),
    ...open
      .filter((p) => suggests(p) && p.run !== null && !again.has(p.run))
      .map((p) => ({
        repo: p.repo,
        run: p.run!,
        name: p.label || p.title || "",
        minutes: 0,
        suggestion: p,
      })),
  ]
    .filter((look) => !repo || look.repo === repo)
    .sort((a, b) => a.run - b.run);
}

function Looking({ look }: { look: Look }) {
  const { entries } = useEntries("/api/v1/runs/" + look.run + "/advice", true);
  return (
    <>
      <p role="status" className="paWorking">
        {look.minutes >= 10
          ? "This took " +
            look.minutes +
            " minutes. Assistant looks for the reason"
          : "Assistant is looking at this run"}
        <Dots />
      </p>
      {entries.length > 0 && <Steps entries={entries} active />}
    </>
  );
}

export function LookTalk({
  looks,
  runs,
  busy,
  prepare,
  prepared,
  dismiss,
  proceed,
  done,
}: {
  looks: Look[];
  runs: Run[];
  busy: boolean;
  /** Asks for the suggested change in this conversation. */
  prepare: (look: Look) => void;
  /** The plan that waits for a decision, and what accepting it is called. */
  prepared?: { runs: number[]; label: string; accept: () => void };
  dismiss: (problem: Problem) => void;
  /** Opens the conversation about the project, if this is not the one. */
  proceed?: (repo: string) => void;
  done: (text: string) => void;
}) {
  // A look that found nothing says so once, to whoever saw it begin.
  const seen = useRef<Look[]>([]);
  const ids = looks.map((l) => (l.suggestion ? "" : l.run)).join(" ");
  useEffect(() => {
    const now = looks.filter((l) => !l.suggestion);
    const over = seen.current.filter((l) => !now.some((n) => n.run === l.run));
    seen.current = now;
    for (const { run } of over) {
      const state = runs.find((r) => r.id === run);
      if (state?.looked === "Failed")
        done("Assistant could not look at run #" + run + ".");
      else if (state?.looked === "Looked" && !state.advice)
        done(
          "Assistant looked at run #" + run + " and has nothing to suggest.",
        );
    }
  }, [ids]);
  return looks.map((look) => {
    const { suggestion } = look;
    // The first line says what to change.
    const [change, ...reasons] = suggestion?.detail.split("\n") ?? [];
    return (
      <div
        key={look.run}
        className={"paLine paLook" + (suggestion ? " paAsking" : "")}
        role="group"
        aria-label={"Assistant on the time of run #" + look.run}
      >
        <h3>
          Assistant · Run #{look.run}
          {look.name && " · " + look.name}
        </h3>
        {suggestion ? (
          <>
            <p>
              <b>{change}</b>
            </p>
            <Markdown text={reasons.join("\n").trim()} />
            <div className="paAnswer">
              {proceed ? (
                <button
                  type="button"
                  className="primary"
                  onClick={() => proceed(look.repo)}
                >
                  Continue in {look.repo}
                </button>
              ) : prepared?.runs.includes(look.run) ? (
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  // It takes the place of the button that asked for the change.
                  onClick={(e) => {
                    if (e.detail < 2) prepared.accept();
                  }}
                >
                  {prepared.label}
                </button>
              ) : (
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  title="Assistant prepares it for you to check. Nothing changes before you save it."
                  onClick={() => prepare(look)}
                >
                  Prepare this change
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                title="Remove this from the conversation. It stays on the page of the run."
                onClick={() => dismiss(suggestion)}
              >
                Dismiss
              </button>
            </div>
          </>
        ) : (
          <Looking look={look} />
        )}
      </div>
    );
  });
}

/** The same in one line, while the conversation is closed. */
export function LookState({
  looks,
  show,
}: {
  looks: Look[];
  show: () => void;
}) {
  const look = looks.find((l) => l.suggestion) ?? looks[0];
  if (!look) return null;
  return (
    <p className="paNote paRepairState" role="status">
      <span>
        {look.suggestion
          ? "Assistant has a suggestion for run #" + look.run
          : "Assistant looks at why run #" + look.run + " took long"}
        {looks.length > 1 && " and " + (looks.length - 1) + " more"}
      </span>
      <button type="button" onClick={show}>
        {look.suggestion ? "Read" : "Watch"}
      </button>
    </p>
  );
}
