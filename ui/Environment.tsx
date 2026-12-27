import type { Run, Snapshot } from "./app";
import { Field, Settings } from "./Field";

type Saved = { setup: string; test: string; docker: number; updated: number };

/** The project's own tools and check, which Claude Code found out. */
export function Environment({
  project: p,
  busy,
  send,
  runs,
  openRun,
}: {
  project: Snapshot["projects"][number];
  busy: boolean;
  runs: Run[];
  openRun: (id: number) => void;
  send: (path: string, body: unknown, done: () => void) => Promise<void>;
}) {
  const saved: Saved | null = p.environment ? JSON.parse(p.environment) : null;
  const active = runs.find(
    (r) =>
      r.repo === p.repo &&
      r.agent === "prepare" &&
      ["Queued", "Preparing"].includes(r.state),
  );
  return (
    <Settings title="Tools and tests">
      <div className="field">
        <span>Status</span>
        <output>
          {active
            ? active.state === "Queued"
              ? "Waiting for the runner"
              : "Claude Code is preparing it now"
            : saved?.test
              ? "Prepared " +
                new Date(saved.updated * 1000).toLocaleDateString()
              : "Not prepared"}
        </output>
      </div>
      <p>
        Claude Code installs what the project needs in its VM, runs the build
        and tests, and saves the scripts that worked.
      </p>
      {saved && (
        <details>
          <summary>Setup script</summary>
          <pre>{saved.setup || "Nothing to install."}</pre>
        </details>
      )}
      {saved?.test && (
        <details>
          <summary>
            {saved.docker ? "Test script, uses Docker" : "Test script"}
          </summary>
          <pre>{saved.test}</pre>
        </details>
      )}
      {active ? (
        <button onClick={() => openRun(active.id)}>Open run</button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const note = String(new FormData(e.currentTarget).get("note"));
            void send("projects/environment", { repo: p.repo, note }, () => {});
          }}
        >
          <Field label="Hint">
            <input
              name="note"
              maxLength={4000}
              placeholder="Optional"
              autoComplete="off"
            />
          </Field>
          <button disabled={busy}>
            {saved?.test ? "Prepare again" : "Prepare environment"}
          </button>
        </form>
      )}
    </Settings>
  );
}
