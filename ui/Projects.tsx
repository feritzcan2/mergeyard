import type { Run, Snapshot } from "./app";
import { Automation } from "./Automation";
import { DraftPolicy } from "./DraftPolicy";
import { FoldedStop, Stop, type Tone } from "./Stop";
import "./projects.css";

type Project = Snapshot["projects"][number];
type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
  conflict?: (reason: string) => void,
  failed?: (reason: string) => void,
) => Promise<void>;

function Name({ repo }: { repo: string }) {
  const cut = repo.indexOf("/") + 1;
  return (
    <>
      <span className="owner">{repo.slice(0, cut)}</span>
      {repo.slice(cut)}
    </>
  );
}

function watching(p: Project) {
  if (!p.enabled) return "Manual trials only";
  return p.seeded
    ? "Watching new same-repository commits"
    : "Recording existing pull requests…";
}

function runnerState(p: Project): { tone: Tone; label: string; text: string } {
  switch (p.runner) {
    case null:
      return {
        tone: "off",
        label: "No runner",
        text: "Reviews work without one. Commands, tests and code changes need a dedicated Ubuntu VM.",
      };
    case "Failed":
      return {
        tone: "warn",
        label: "Runner failed",
        text: "The VM stopped unexpectedly. Rebuild it to run commands again.",
      };
    case "Busy":
      return { tone: "live", label: "Runner busy", text: "Running a job now." };
    case "Stopped":
      return {
        tone: "on",
        label: "Runner idle",
        text: "Idle. The VM starts when a job needs it.",
      };
    case "New":
      return {
        tone: "live",
        label: "Runner starting",
        text: "The VM was created and has not finished its first start.",
      };
    default:
      return {
        tone: "on",
        label: "Runner " + p.runner.toLowerCase(),
        text: "Ubuntu VM is " + p.runner.toLowerCase() + ".",
      };
  }
}

function State({ tone, children }: { tone: Tone; children: string }) {
  return (
    <span className="projectState">
      <span className={"node " + tone} aria-hidden="true" />
      {children}
    </span>
  );
}

/** Every project on one line each, to compare and choose from. */
export function ProjectList({
  projects,
  runs,
  problems,
  admin,
  open,
}: {
  projects: Project[];
  runs: Run[];
  problems: { repo: string }[];
  admin: boolean;
  open: (repo: string) => void;
}) {
  return (
    <div className={"projectList" + (admin ? "" : " readOnly")}>
      {projects.map((p) => {
        const issues = problems.filter((x) => x.repo === p.repo).length;
        const last = runs.reduce<Run | undefined>(
          (a, r) => (r.repo === p.repo && (!a || r.id > a.id) ? r : a),
          undefined,
        );
        const runner = runnerState(p);
        return (
          <div className="projectRow" key={p.repo}>
            <div className="projectName">
              <h3>
                <button onClick={() => open(p.repo)}>
                  <Name repo={p.repo} />
                </button>
              </h3>
              {(p.error || issues > 0) && (
                <p className="projectIssue">
                  {p.error ||
                    issues +
                      (issues === 1 ? " open problem" : " open problems")}
                </p>
              )}
            </div>
            <State tone={p.enabled ? "on" : "off"}>
              {!p.enabled
                ? "Manual"
                : p.publish
                  ? "Automatic, publishes"
                  : "Automatic"}
            </State>
            {admin && (
              <>
                <State tone={p.workflow ? "on" : "off"}>
                  {p.workflow ? "Workflow v" + p.workflow : "No workflow"}
                </State>
                <State tone={runner.tone}>{runner.label}</State>
              </>
            )}
            <span className="projectLast">
              {last ? (
                <>
                  {last.state}{" "}
                  <time
                    dateTime={new Date(last.created * 1000).toISOString()}
                    title={new Date(last.created * 1000).toLocaleString()}
                  >
                    {new Date(last.created * 1000).toLocaleDateString(
                      undefined,
                      { day: "numeric", month: "short" },
                    )}
                  </time>
                </>
              ) : (
                "No recent runs"
              )}
            </span>
            <svg className="projectGo" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m9 6 6 6-6 6" />
            </svg>
          </div>
        );
      })}
    </div>
  );
}

/** One project: its settings in the order a new commit meets them. */
export function ProjectDetail({
  project: p,
  problems,
  busy,
  send,
  back,
  showRuns,
  showProblems,
  showFlow,
  setup,
}: {
  project: Project;
  problems: number;
  busy: boolean;
  send: Send;
  back?: () => void;
  showRuns: () => void;
  showProblems: () => void;
  showFlow: (repo: string) => void;
  setup: () => void;
}) {
  const runner = runnerState(p);
  const skipped = (p.excluded ?? "").split(/[,\s]+/).filter(Boolean);
  return (
    <div className="projectSettings">
      {back && (
        <button className="projectBack" onClick={back}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m15 6-6 6 6 6" />
          </svg>
          All projects
        </button>
      )}
      <div className="projectHeading">
        <div>
          <h3>
            <Name repo={p.repo} />
          </h3>
          <p className={p.error ? "projectIssue" : undefined}>
            {p.error || watching(p)}
          </p>
        </div>
        <div className="stopControls">
          {problems > 0 && (
            <button className="projectIssue" onClick={showProblems}>
              {problems === 1 ? "1 open problem" : problems + " open problems"}
            </button>
          )}
          <button onClick={showRuns}>View runs</button>
        </div>
      </div>
      <div className="line">
        <Automation
          key={[p.repo, p.workflow, p.enabled, p.publish].join(":")}
          project={p}
          busy={busy}
          showFlow={showFlow}
          send={send}
        />
        <FoldedStop
          key={"scope:" + p.revision}
          title="Skipped authors"
          tone={skipped.length ? "on" : "off"}
          detail={
            skipped.length
              ? skipped.join(", ")
              : "Commits from every author can start a run."
          }
        >
          <form
            className="stopForm"
            onSubmit={(e) => {
              e.preventDefault();
              const excluded = String(
                new FormData(e.currentTarget).get("excluded"),
              )
                .split(/[,\s]+/)
                .filter(Boolean);
              void send(
                "projects",
                { repo: p.repo, revision: p.revision, excluded },
                () => {},
              );
            }}
          >
            <label className="wide">
              Skip automatic runs for these GitHub usernames
              <input
                name="excluded"
                defaultValue={p.excluded}
                placeholder="alex, sam"
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p>
              Applies to future commits. Current runs keep their original scope.
            </p>
            <button className="primary" disabled={busy}>
              Save skipped authors
            </button>
          </form>
        </FoldedStop>
        <Stop
          title="Runner"
          tone={runner.tone}
          detail={runner.text}
          controls={
            <>
              <select
                aria-label={"Execution environment for " + p.repo}
                defaultValue="lima"
              >
                <option value="lima">Lima VM</option>
                <optgroup label="Coming next" disabled>
                  {[
                    "Docker",
                    "Kubernetes",
                    "Remote Runner",
                    "Local Process",
                  ].map((method) => (
                    <option key={method} disabled>
                      {method}
                    </option>
                  ))}
                </optgroup>
              </select>
              {p.runner && (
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
                  <option value="3">Up to 3 jobs (auto)</option>
                  <option value="2">Up to 2 jobs</option>
                  <option value="1">1 job at a time</option>
                </select>
              )}
              <button disabled={busy || p.runner === "Busy"} onClick={setup}>
                {p.runner === "Failed"
                  ? "Rebuild runner"
                  : p.runner
                    ? "Run setup again"
                    : "Create runner"}
              </button>
            </>
          }
        />
        <DraftPolicy
          project={p}
          key={"drafts:" + p.draftVersion}
          busy={busy}
          send={send}
        />
      </div>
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
