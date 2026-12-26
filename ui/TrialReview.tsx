import { useState } from "react";

type Held = {
  id: number;
  repo: string;
  number: number;
  sha: string | null;
  agent: string | null;
  state: string;
  trialAnswer: number | null;
  trialKey: string | null;
  canPublish: number | null;
};

export function TrialReview({
  current,
  runs,
  busy,
  publishing,
  accept,
  cancel,
  open,
}: {
  current: Held;
  runs: Held[];
  busy: boolean;
  publishing: boolean;
  accept: (runs: Held[]) => void;
  cancel: () => void;
  open: (id: number) => void;
}) {
  const [include, setInclude] = useState<string>("");
  const message = current.agent === "notify" && publishing;
  const comment = !!current.canPublish;
  const same =
    current.trialKey && !["notify", "write"].includes(current.agent ?? "")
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
  const command = current.agent === "command";
  const condition = current.agent === "condition";
  const action = condition
    ? "Approve and recheck"
    : command
      ? "Approve and run online"
      : message
        ? "Accept and send DM"
        : comment
          ? "Accept and publish"
          : "Accept result";
  return (
    <section className="trialReview" aria-label="Review first result">
      <h2>
        {command
          ? "Offline preview · " + (current.trialAnswer ? "Yes" : "No")
          : current.agent === "notify"
            ? "Review first notification"
            : "First result · " + (current.trialAnswer ? "Yes" : "No")}
      </h2>
      <p>
        {command
          ? "The script ran without network access. Approving runs it again with network access. Only the new result determines the next step."
          : condition
            ? "Approving checks this rule again. The current pull request determines the next step."
            : message
              ? "Accepting sends this message to the person shown above."
              : comment
                ? "Accepting posts this review to GitHub and follows the recorded outcome."
                : "Accepting continues the workflow with this result."}
      </p>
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
                  {r.repo} #{r.number} · {r.sha?.slice(0, 8)} ·{" "}
                  {r.trialAnswer ? "Yes" : "No"}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div>
        <button
          className="primary"
          disabled={busy}
          onClick={() => accept(grouped ? [current, ...same] : [current])}
        >
          {action}
          {grouped ? " (" + (same.length + 1) + ")" : ""}
        </button>
        <button disabled={busy} onClick={cancel}>
          Stop this run
        </button>
      </div>
    </section>
  );
}
