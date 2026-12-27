import { useState } from "react";
import type { Snapshot } from "./app";
import { Automation, startsWithWorkflow } from "./Automation";
import { computerOf, isOnline } from "./Computers";
import { Field, Settings } from "./Field";
import { ProjectAccount, useProjectChecks } from "./ProjectAccount";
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
  if (startsWithWorkflow(p)) return "Starts with the first workflow";
  if (!p.enabled) return "Manual trials only";
  if (!p.seeded) return "Recording existing pull requests…";
  return "Runs on new commits";
}

/** The approval steps that go on without asking anyone. */
function alwaysApproved(p: Project): { id: string; name: string }[] {
  try {
    const ids: string[] = JSON.parse(p.alwaysApprove);
    return JSON.parse(p.graph ?? "{}").steps.filter((s: { id: string }) =>
      ids.includes(s.id),
    );
  } catch {
    return [];
  }
}

/** The computer of a project, and why its jobs cannot run there now. */
function place(snapshot: Snapshot, p?: Project) {
  const computer = computerOf(snapshot, p?.computer);
  if (!computer)
    return {
      text: snapshot.computers?.length ? "Not chosen" : "Not connected",
      bad: true,
    };
  const online = isOnline(snapshot, computer.id);
  return {
    computer,
    text: computer.name + (online ? "" : " · Offline"),
    bad: !online,
  };
}

/**
 * The computer of a project, and how and where that runs jobs. A project that
 * is only proposed has no chosen computer yet.
 */
export function runsOn(snapshot: Snapshot, repo: string) {
  const project = snapshot.projects.find((p) => p.repo === repo);
  const { computer, text } = place(snapshot, project);
  return [text, computer?.way, computer?.folder].filter(Boolean).join(" · ");
}

/** Every project on one line, for comparing them. */
export function ProjectList({
  snapshot,
  admin,
  open,
}: {
  snapshot: Snapshot;
  admin: boolean;
  open: (repo: string) => void;
}) {
  const { projects, problems } = snapshot;
  return (
    <div className="projectTable">
      <table>
        <thead>
          <tr>
            <th>Project</th>
            <th>Automation</th>
            {admin && <th>Computer</th>}
            <th>Needs attention</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => {
            const at = place(snapshot, p);
            const issues = problems.filter(
              (x) => x.repo === p.repo && !x.dismissed,
            ).length;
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
                  ) : p.enabled ? (
                    "Runs"
                  ) : startsWithWorkflow(p) ? (
                    "No workflow yet"
                  ) : (
                    "Manual"
                  )}
                </td>
                {admin && (
                  <td
                    data-label="Computer"
                    className={at.bad ? "bad" : undefined}
                  >
                    {at.text}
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
  snapshot,
  busy,
  send,
  back,
  showRuns,
  showProblems,
  showFlow,
  showComputers,
}: {
  project: Project;
  snapshot: Snapshot;
  busy: boolean;
  send: Send;
  back?: () => void;
  showRuns: () => void;
  showProblems: () => void;
  showFlow: (repo: string) => void;
  showComputers: () => void;
}) {
  const problems = snapshot.problems.filter(
    (x) => x.repo === p.repo && !x.dismissed,
  ).length;
  const computers = snapshot.computers ?? [];
  const at = place(snapshot, p);
  useProjectChecks(snapshot, [p.repo]);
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
            {problems + (problems === 1 ? " needs" : " need") + " attention"}
          </button>
        )}
        <button onClick={showRuns}>View runs</button>
      </div>
      <Automation
        key={[p.repo, p.workflow, p.enabled].join(":")}
        project={p}
        busy={busy}
        send={send}
        showFlow={showFlow}
      >
        <Field label="First results">
          <select
            aria-label={"First results for " + p.repo}
            title="Whether the workflow waits for you when a step with new settings has its first result"
            disabled={busy}
            value={p.alwaysAccept ? "always" : "review"}
            onChange={(e) =>
              void send(
                "projects/first-results",
                { repo: p.repo, always: e.target.value === "always" },
                () => {},
              )
            }
          >
            <option value="review">Wait for review</option>
            <option value="always">Always accept</option>
          </select>
        </Field>
        {alwaysApproved(p).map((step) => (
          <div className="field" key={step.id}>
            <span>Always approved</span>
            <div>
              <output>{step.name}</output>
              <button
                aria-label={"Ask again about " + step.name}
                disabled={busy}
                onClick={() =>
                  void send(
                    "projects/ask-again",
                    { repo: p.repo, step: step.id },
                    () => {},
                  )
                }
              >
                Ask again
              </button>
            </div>
          </div>
        ))}
        <SkippedAuthors key={p.revision} project={p} busy={busy} send={send} />
      </Automation>
      <Settings title="GitHub">
        <div className="field">
          <span>Works as</span>
          <div>
            <ProjectAccount
              repo={p.repo}
              snapshot={snapshot}
              busy={busy}
              send={send}
            />
          </div>
        </div>
      </Settings>
      <Settings title="Computer">
        {computers.length > 0 && (
          <Field label="Runs on">
            <select
              aria-label={"Computer for " + p.repo}
              disabled={busy}
              value={at.computer?.id ?? ""}
              onChange={(e) =>
                void send(
                  "projects/computer",
                  { repo: p.repo, computer: e.target.value },
                  () => {},
                )
              }
            >
              {!at.computer && <option value="">Choose a computer</option>}
              {computers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {isOnline(snapshot, c.id) ? "" : " · Offline"}
                </option>
              ))}
            </select>
          </Field>
        )}
        {at.bad && (
          <p className="bad" role="status">
            {!computers.length
              ? "No computer is connected. Work of this project waits until one is there."
              : !at.computer
                ? "Work of this project waits until you choose a computer."
                : "Work waits until MergeYard runs again on this computer."}
          </p>
        )}
        <button onClick={showComputers}>
          {computers.length ? "Open Computers" : "Connect computer"}
        </button>
      </Settings>
    </div>
  );
}
