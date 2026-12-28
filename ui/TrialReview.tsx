import { useState } from "react";
import { NextStep, type Next } from "./NextStep";
import { subject } from "./RunChain";
import { answerOf, type Labels } from "./steps";

type Held = {
  source?: import("./RunChain").RunSource | null;
  id: number;
  repo: string;
  number: number;
  sha: string | null;
  stepType: string | null;
  labels?: Labels | null;
  state: string;
  trialAnswer: number | null;
  trialKey: string | null;
  canPublish: number | null;
};

export function TrialReview({
  current,
  runs,
  busy,
  next,
  accept,
  cancel,
  open,
}: {
  current: Held;
  runs: Held[];
  busy: boolean;
  next?: Next;
  accept: (
    runs: Held[],
    always: boolean,
    failed: (reason: string) => void,
  ) => void;
  cancel: (failed: (reason: string) => void) => void;
  open: (id: number) => void;
}) {
  const [include, setInclude] = useState<string>("");
  const [always, setAlways] = useState(false);
  // A long result can hide the top of the page, so it is said here.
  const [error, fail] = useState("");
  const message = current.stepType === "notify";
  const same =
    current.trialKey && !["notify", "write"].includes(current.stepType ?? "")
      ? runs.filter(
          (r) =>
            r.id !== current.id &&
            r.state === "Trial ready" &&
            r.trialKey === current.trialKey &&
            r.canPublish === current.canPublish,
        )
      : [];
  // A new result arriving while the checkbox is selected needs a new opt-in.
  const signature = same.map((r) => r.id).join(",");
  const grouped = !!signature && include === signature;
  const chosen = grouped ? [current, ...same] : [current];
  const condition = current.stepType === "condition";
  const action = condition
    ? "Approve and recheck"
    : message
      ? "Accept and send DM"
      : "Accept result";
  // A message goes on as after Yes. Every other result has its answer.
  const yes = message || !!current.trialAnswer;
  const onward =
    next && !(yes ? next.yes : next.no)
      ? "Accepting ends the workflow with this result."
      : "Accepting continues the workflow with this result.";
  return (
    <section className="trialReview" aria-label="Review first result">
      <h2>
        {current.stepType === "notify"
          ? "Review first notification"
          : "First result · " + answerOf(current, current.trialAnswer)}
      </h2>
      <p>
        {condition
          ? "Approving checks this rule again. The current pull request determines the next step."
          : message
            ? "Accepting sends this message to the person shown above."
            : current.canPublish || current.stepType === "write"
              ? onward + " What the agent published on GitHub is already there."
              : onward}
      </p>
      <NextStep
        next={next}
        ways={
          condition
            ? [
                [answerOf(current, 1), true],
                [answerOf(current, 0), false],
              ]
            : [["Next step", yes]]
        }
      />
      <p>
        Future runs of this step with the same settings will continue
        automatically.
      </p>
      {same.length > 0 && (
        <>
          <label>
            <input
              type="checkbox"
              checked={grouped}
              onChange={(e) => setInclude(e.target.checked ? signature : "")}
            />{" "}
            Also accept {same.length} matching{" "}
            {same.length === 1 ? "result" : "results"}
          </label>
          <ul>
            {same.map((r) => (
              <li key={r.id}>
                <button onClick={() => open(r.id)}>
                  {r.repo}{" "}
                  {r.number > 0 ? "#" + r.number : subject(r.number, r.source)}{" "}
                  · {r.sha?.slice(0, 8)} · {answerOf(r, r.trialAnswer)}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <label>
        <input
          type="checkbox"
          checked={always}
          onChange={(e) => setAlways(e.target.checked)}
        />{" "}
        Always accept first results
      </label>
      {always && (
        <p>
          Later first results of every step of {current.repo} are accepted
          without asking. Change it back in Settings.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <div>
        <button
          className="primary"
          disabled={busy}
          onClick={() => {
            fail("");
            accept(chosen, always, fail);
          }}
        >
          {action}
          {grouped ? " (" + (same.length + 1) + ")" : ""}
        </button>
        <button
          disabled={busy}
          onClick={() => {
            fail("");
            cancel(fail);
          }}
        >
          Stop this run
        </button>
      </div>
    </section>
  );
}
