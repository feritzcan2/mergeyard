import { useState } from "react";
import type { Run, Snapshot } from "./app";
import { Automation } from "./Automation";
import { DraftPolicy } from "./DraftPolicy";
import { Environment } from "./Environment";
import { Field, Settings } from "./Field";
import "./projects.css";

type Project = Snapshot["projects"][number];
type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
  conflict?: (reason: string) => void,
  failed?: (reason: string) => void,
) => Promise<void>;

function watching(p: Project) {
  if (!p.enabled) return "Manual trials only";
  if (!p.seeded) return "Recording existing pull requests…";
  return p.publish
    ? "Runs on new commits and publishes"
    : "Runs on new commits";
}

const runners: Record<string, string> = {
  New: "Starting",
  Stopped: "Idle",
  Failed: "Failed",
  Busy: "Running a job",
};
const runnerText = (p: Project) =>
  p.runner ? (runners[p.runner] ?? p.runner) : "Not created";

/** Every project on one line, for comparing them. */
export function ProjectList({
  projects,
  problems,
  admin,
  open,
}: {
  projects: Project[];
  problems: { repo: string }[];
  admin: boolean;
  open: (repo: string) => void;
}) {
  return (
    <div className="projectTable">
      <table>
        <thead>
          <tr>
            <th>Project</th>
            <th>Automation</th>
            {admin && <th>Runner</th>}
            <th>Problems</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => {
            const issues = problems.filter((x) => x.repo === p.repo).length;
            return (
              <tr key={p.repo}>
                <th scope="row">
                  <h3>
                    <button onClick={() => open(p.repo)} title={p.repo}>
                      {p.name || p.repo}
                    </button>
                  </h3>
                </th>
                <td data-label="Automation" title={p.error ?? undefined}>
                  {p.error ? (
                    <span className="bad">{p.error}</span>
                  ) : !p.enabled ? (
                    "Manual"
                  ) : p.publish ? (
                    "Runs, publishes"
                  ) : (
                    "Runs"
                  )}
                </td>
                {admin && (
                  <td
                    data-label="Runner"
                    className={p.runner === "Failed" ? "bad" : undefined}
                  >
                    {runnerText(p)}
                  </td>
                )}
                <td className={issues ? "bad" : undefined}>{issues || ""}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SkippedAuthors({
  project: p,
  busy,
  send,
}: {
  project: Project;
  busy: boolean;
  send: Send;
}) {
  const [changed, change] = useState(false);
  return (
    <form
      onChange={() => change(true)}
      onSubmit={(e) => {
        e.preventDefault();
        const excluded = String(new FormData(e.currentTarget).get("excluded"))
          .split(/[,\s]+/)
          .filter(Boolean);
        void send(
          "projects",
          { repo: p.repo, revision: p.revision, excluded },
          () => {},
        );
      }}
    >
      <Field label="Skip authors">
        <input
          name="excluded"
          title="GitHub usernames whose commits start no automatic run"
          defaultValue={p.excluded?.split(/[,\s]+/).join(", ")}
          placeholder="GitHub usernames"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      {changed && (
        <>
          <p>
            Their future commits start no automatic run. Current runs continue.
          </p>
          <button className="primary" disabled={busy}>
            Save skipped authors
          </button>
        </>
      )}
    </form>
  );
}

/** The settings of one project. */
export function ProjectDetail({
  project: p,
  problems,
  runs,
  openRun,
  busy,
  send,
  back,
  showRuns,
  showProblems,
  showFlow,
  setup,
  resume,
}: {
  project: Project;
  problems: number;
  runs: Run[];
  openRun: (id: number) => void;
  busy: boolean;
  send: Send;
  back?: () => void;
  showRuns: () => void;
  showProblems: () => void;
  showFlow: (repo: string) => void;
  setup: () => void;
  /** Returns to the setup wizard while its VM has never been ready. */
  resume?: () => void;
}) {
  return (
    <div className="projectSettings">
      <div className="projectBar">
        {back && (
          <>
            <button onClick={back}>All projects</button>
            <span aria-hidden="true">/</span>
          </>
        )}
        <h3>{p.name || p.repo}</h3>
        {p.name && <span>{p.repo}</span>}
        <span className={p.error ? "bad" : undefined}>
          {p.error || watching(p)}
        </span>
        {problems > 0 && (
          <button className="bad" onClick={showProblems}>
            {problems === 1 ? "1 open problem" : problems + " open problems"}
          </button>
        )}
        <button onClick={showRuns}>View runs</button>
        {resume && (
          <button className="primary" onClick={resume}>
            Continue setup
          </button>
        )}
      </div>
      <Automation
        key={[p.repo, p.workflow, p.enabled, p.publish].join(":")}
        project={p}
        busy={busy}
        send={send}
        showFlow={showFlow}
      >
        <SkippedAuthors key={p.revision} project={p} busy={busy} send={send} />
      </Automation>
      <Settings title="Runner">
        <div className="field">
          <span>Status</span>
          <output className={p.runner === "Failed" ? "bad" : undefined}>
            {runnerText(p)}
          </output>
        </div>
        <Field label="Environment">
          <select
            aria-label={"Execution environment for " + p.repo}
            defaultValue="lima"
          >
            <option value="lima">Lima VM</option>
            <optgroup label="Coming next" disabled>
              {["Docker", "Kubernetes", "Remote Runner", "Local Process"].map(
                (method) => (
                  <option key={method} disabled>
                    {method}
                  </option>
                ),
              )}
            </optgroup>
          </select>
        </Field>
        {p.runner && (
          <Field label="Parallel jobs">
            <select
              aria-label={"Parallel jobs for " + p.repo}
              value={p.slots}
              onChange={(e) =>
                void send(
                  "limit",
                  { repo: p.repo, max: Number(e.target.value) },
                  () => {},
                )
              }
            >
              <option value="3">Auto, up to 3</option>
              <option value="2">Up to 2</option>
              <option value="1">One at a time</option>
            </select>
          </Field>
        )}
        {!p.runner && (
          <p>Needed for commands, tests and code changes. Not for reviews.</p>
        )}
        <button disabled={busy || p.runner === "Busy"} onClick={setup}>
          {p.runner === "Failed"
            ? "Rebuild runner"
            : p.runner
              ? "Run setup again"
              : "Create runner"}
        </button>
      </Settings>
      {p.runner && (
        <Environment
          runs={runs}
          openRun={openRun}
          project={p}
          busy={busy}
          send={send}
        />
      )}
      <DraftPolicy
        project={p}
        key={"drafts:" + p.draftVersion}
        busy={busy}
        send={send}
      />
    </div>
  );
}

/** Disks kept from replaced runners. Rarely needed, so they stay folded. */
export function RetiredRunners({
  retired,
}: {
  retired: NonNullable<Snapshot["retired"]>;
}) {
  if (!retired.length) return null;
  return (
    <details className="retired">
      <summary>
        {retired.length === 1
          ? "1 retired VM"
          : retired.length + " retired VMs"}
      </summary>
      <p>Stopped, with their disks kept for inspection.</p>
      <ul>
        {retired.map((v) => (
          <li key={v.vm}>
            <span>{v.repo}</span>
            <code>{v.vm}</code>
            <time>{new Date(v.created * 1000).toLocaleString()}</time>
          </li>
        ))}
      </ul>
    </details>
  );
}
