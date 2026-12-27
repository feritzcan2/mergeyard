import { RunList } from "./RunList";
import { repositorySlug } from "./repository";
import { RunChain } from "./RunChain";
import { Subscriptions } from "./Subscriptions";
import { useModelChoice } from "./ModelChoice";
import { WorkflowDraft } from "./WorkflowDraft";
import {
  ProjectAssistant,
  WORKSPACE,
  type AssistantPlan,
  type Selection,
} from "./ProjectAssistant";
import { useLibrary, SavedSteps, workflowDraft } from "./Shared";
import { TrialReview } from "./TrialReview";
import { DraftPolicy } from "./DraftPolicy";
import { Agents, type AgentRow } from "./Agents";
import { Brand, Sidebar, Toolbar, Empty } from "./Shell";
import { Requests, type Intake } from "./Requests";
import { pages as names, route } from "./routes";
import { Workflow, type Profile, type Graph } from "./Workflow";
import { useWorkspace } from "./workspace";
import { missingLink, useSelectedRun } from "./selectedRun";
import { useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import "./projects.css";
declare global {
  interface Window {
    mergeyardReady?: Promise<void>;
  }
}
function Draft({ id, approve }: { id: number; approve?: () => void }) {
  const [changes, setChanges] = useState<
    { path: string; before: string; after: string }[]
  >([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/v1/runs/" + id + "/draft", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw Error();
        setChanges(await res.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [id]);
  if (error)
    return (
      <p role="alert">Could not load the draft. Reopen this run to retry.</p>
    );
  return changes.length ? (
    <section>
      <h2>Draft changes</h2>
      {changes.map((change, index) => (
        <div key={index}>
          <strong>{change.path}</strong>
          <p>Before</p>
          <pre>{change.before}</pre>
          <p>After</p>
          <pre>{change.after}</pre>
        </div>
      ))}
      {approve && (
        <button
          className="primary"
          onClick={() => {
            if (
              confirm(
                "Create a branch and open a draft PR? This may trigger repository CI with access to secrets.",
              )
            )
              approve();
          }}
        >
          Approve and open draft PR
        </button>
      )}
    </section>
  ) : null;
}
type BoundStep = {
  agent: string | null;
  label: string | null;
  step: string | null;
  version: number | null;
  repo: string;
  number: number;
};
export type Run = BoundStep & {
  manualChain?: number | null;
  manualOwner?: boolean;
  branchRoot?: string | null;
  joinedFork?: number | null;
  data?: Record<string, string | boolean | number> | null;
  provider?: "codex" | "claude" | null;
  personalModel?: string | null;
  assignment: string | null;
  question: string | null;
  helper_step: string | null;
  helper_version: number | null;
  merged?: string | null;
  answer: number | null;
  trialAnswer: number | null;
  trialKey: string | null;
  canPublish: number | null;
  parent: number | null;
  scope: number | null;
  cpu: number | null;
  memory: number | null;
  setup: number | null;
  automatic: number;
  delivery: string | null;
  id: number;
  repo: string;
  number: number;
  state: string;
  created: number;
  title: string | null;
  result: string | null;
  sha: string | null;
};
type Problem = BoundStep & {
  assignment: string | null;
  setup: number | null;
  automatic: number;
  delivery: string | null;
  repo: string;
  number: number;
  code: string;
  detail: string;
  hits: number;
  run: number;
};
type Device = {
  device: string;
  pending?: boolean;
  name: string;
  role: "admin" | "viewer";
  repo: string | null;
};
export type Snapshot = Intake & {
  me: Device;
  agents?: AgentRow[];
  profiles?: Profile[];
  server?: {
    sync: Record<string, number>;
    free: number | null;
    blocked: number;
    uncertain: number;
    os: string;
    personalModels: boolean;
    arch: string;
    version: string;
    ram: number;
    cores: number;
    runnerIssue: string | null;
    draining: boolean;
    degraded: boolean;
    capacity: number;
    pending: number;
    active: number;
    waiting: number;
    slots: number;
  };
  contacts?: { repo: string; login: string; team: string; member: string }[];
  connections?: {
    key: string;
    label: string;
    configured: boolean;
    managed: boolean;
    model: string | null;
  }[];
  devices?: Device[];
  retired?: { repo: string; vm: string; created: number }[];
  cursor: number;
  runs: Run[];
  projects: {
    repo: string;
    enabled: number;
    revision: number;
    workflow: number;
    graph: string | null;
    draftPaths: string | null;
    draftVersion: number;
    excluded?: string;
    publish: number;
    error: string | null;
    seeded: number;
    runner: string | null;
    slots: number;
    peak: number | null;
    docker: boolean;
  }[];
  problems: Problem[];
};
const paths = [
  "M4 5h16M4 12h16M4 19h16",
  "M12 3 2 20h20L12 3ZM12 10v4m0 3v.2",
  "M3 19V5h7l2 3h9v11z",
  "M12 5v14M5 12h14",
  "m9 6 6 6-6 6",
  "M5 6l14 12M5 18 19 6",
  "M4 6v5h5M4 11a8 8 0 1 1 1 6",
  "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M22 21v-2a4 4 0 0 0-3-4M16 3a4 4 0 0 1 0 8",
  "M3 3h7v6H3zM14 15h7v6h-7zM6 9v9h8M10 6h8v9",
  "M9 15l6-6M6 12l-2 2a4 4 0 0 0 6 6l3-3M18 12l2-2a4 4 0 0 0-6-6l-3 3",
  "M4 3h16v13H9l-5 5zM8 8h8M8 12h5",
  "M5 6h14v14H5zM12 2v4M9 10v3m6-3v3M2 9v8m20-8v8",
  "M2 12h5l3-8 4 16 3-8h5",
];
function Icon({ n }: { n: number }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[n]} />
    </svg>
  );
}
function App() {
  // Changing principals must also discard open dialogs, drafts and selections.
  const [session, setSession] = useState({ id: 0, expired: false });
  return (
    <Workspace
      key={session.id}
      expired={session.expired}
      restart={(expired) => setSession({ id: session.id + 1, expired })}
    />
  );
}
function Workspace({
  expired,
  restart,
}: {
  expired: boolean;
  restart: (expired: boolean) => void;
}) {
  const [invite, setInvite] = useState("");
  const [error, setError] = useState("");
  const session = useWorkspace(expired, restart, setError);
  const {
    snapshot,
    latest,
    signed,
    connected,
    online,
    refresh,
    signOut,
    signal,
  } = session;
  const { current, select } = useSelectedRun(session, setError);
  const [page, setPage] = useState(0);
  const [testStep, setTestStep] = useState<{
    step: string;
    version: number;
    approve: boolean;
    read: boolean;
    custom: boolean;
    write: boolean;
    name: string;
  }>();
  const [task, setTask] = useState<{
    step?: string;
    version?: number;
    name?: string;
  }>();
  const [show, open] = useState(false);
  const [repo, setRepo] = useState("");
  const [number, setNumber] = useState("");
  const [busy, wait] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [filter, setFilter] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");
  const [code, setCode] = useState("");
  const [discuss, setDiscuss] = useState(false);
  const [assistantTarget, setAssistantTarget] = useState(WORKSPACE);
  const [focus, setFocus] = useState<Selection>();
  const [proposal, setProposal] = useState<AssistantPlan>();
  const [compare, setCompare] = useState(false);
  const returnTo = useRef<HTMLElement | null>(null);
  const workflowProject =
    page === 4 && snapshot?.me.role === "admin"
      ? snapshot.projects.find((p) => p.repo === filter)
      : undefined;
  const assistantRepo = workflowProject?.repo ?? assistantTarget;
  const accountPanel =
    page === 5 ||
    (page === 0 && !snapshot?.projects.length && !snapshot?.runs.length);
  const source = useModelChoice(
    signed && snapshot?.me.role === "admin" ? snapshot.me.device : undefined,
    (discuss || show) && !accountPanel,
  );
  const chooseModel = !testStep || testStep.read;
  const targetStep = task?.step ? task : testStep;
  const stepConfig = () => {
    if (!targetStep?.step) return;
    const project = snapshot?.projects.find(
      (p) => p.repo === repo && p.workflow === targetStep.version,
    );
    if (!project?.graph) return;
    try {
      return (JSON.parse(project.graph) as Graph).steps.find(
        (s) => s.id === targetStep.step,
      )?.identity?.config;
    } catch {
      return;
    }
  };
  const trialSource = source.forAgent(stepConfig());
  useEffect(() => {
    if (!signed || snapshot?.me.role !== "admin") {
      setAssistantTarget(WORKSPACE);
      setFocus(undefined);
      setDiscuss(false);
      return;
    }
    if (workflowProject) {
      setAssistantTarget(workflowProject.repo);
      if (
        !workflowProject.workflow &&
        window.matchMedia("(min-width: 901px)").matches
      )
        setDiscuss(true);
    }
  }, [workflowProject?.repo, signed, snapshot?.me.device]);
  useEffect(() => {
    setFocus((last) => (last?.repo === assistantRepo ? last : undefined));
    returnTo.current = null;
    setProposal(undefined);
  }, [assistantRepo, snapshot?.me.device]);
  const draft =
    proposal?.repo === assistantRepo &&
    (page !== 4 || workflowProject || (!filter && assistantRepo === WORKSPACE))
      ? workflowDraft(proposal)
      : undefined;
  useEffect(() => {
    setCompare(false);
    if (draft)
      setFocus((previous) => {
        if (!previous || "run" in previous) return previous;
        const step = draft.flow.steps.find((s) => s.id === previous.step);
        return step
          ? {
              ...previous,
              version: draft.version,
              name: step.name,
              trigger: undefined,
            }
          : undefined;
      });
  }, [draft]);
  const { shared, modal, reviewAssistant } = useLibrary(
    send,
    busy,
    error,
    signed,
    snapshot?.agents ?? [],
    assistantRepo,
  );
  async function send(
    path: string,
    body: unknown,
    done: (value: any) => void,
    conflict?: (reason: string) => void,
  ) {
    if (busy) return;
    wait(true);
    setError("");
    let received = false;
    try {
      const res = await fetch("/api/v1/" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (signal.aborted) return;
      received = true;
      if (res.status === 401) {
        if (signed) return signOut();
        throw Error("Use a new pairing code to connect.");
      }
      if (
        !res.ok &&
        res.headers.get("content-type")?.includes("application/json")
      ) {
        const problem = await res.json();
        if (res.status === 409 && conflict) {
          conflict(
            problem.error || "Settings changed. Review the current workflow.",
          );
          return;
        }
        if (typeof problem.error === "string") throw Error(problem.error);
      }
      if (!res.ok)
        throw Error(
          path === "agents" && res.status === 502
            ? "Cannot verify the model. Check its ID and your Anthropic connection."
            : path.endsWith("/decision") && res.status === 502
              ? "Could not read the full Slack conversation. Check bot identity and history permissions."
              : path === "slack/contacts"
                ? "Check the GitHub username, Slack workspace and member IDs, bot access and existing links."
                : path === "slack/links"
                  ? "Check the connected workspace, bot channel membership, and Slack user IDs."
                  : res.status === 409
                    ? ["profiles", "agents"].includes(path)
                      ? "Check for name conflicts, linked steps, changed permissions or a newer version."
                      : path === "policy"
                        ? "Save a workflow before enabling automation."
                        : path.endsWith("/decision")
                          ? "Check that the runner is ready and the original automation policy is still active."
                          : "This request has changed. Check its current status."
                    : "Could not save this request. Check the details and try again.",
        );
      const value = res.status === 204 ? null : await res.json();
      if (signal.aborted) return;
      if (path === "logout" || path === "pair") session.changedSession();
      done(value);
      if (signal.aborted) return;
      await refresh();
    } catch (e) {
      if (signal.aborted) return;
      if (!received && path === "changes/apply" && conflict) {
        conflict(
          "Could not confirm the change. Check the current version before trying again.",
        );
        void refresh().catch(() => online(false));
      } else setError((e as Error).message);
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    if (!invite) return;
    const timeout = setTimeout(() => setInvite(""), 120000);
    return () => clearTimeout(timeout);
  }, [invite]);
  useEffect(() => {
    if (!signed || !snapshot) return;
    const apply = () => {
      const r = route(location.hash);
      const snapshot = latest.current;
      if (!snapshot) return;
      const allowed = snapshot.me.role === "admin" || r.page < 3;
      const project =
        r.repo && snapshot.projects.find((p) => p.repo === r.repo)?.repo;
      const workspace = r.page === 4 && r.repo === WORKSPACE;
      const missing = r.unresolved || (!!r.repo && !project && !workspace);
      setError(
        !allowed
          ? "Administrator access required."
          : missing
            ? missingLink
            : "",
      );
      setPage(allowed ? r.page : 0);
      select(!missing && allowed ? r.run : undefined, r.repo);
      setFilter(
        allowed && r.page === 4 && !workspace
          ? (r.repo ?? snapshot.projects[0]?.repo ?? "")
          : project || "",
      );
      if (allowed && workspace) {
        setAssistantTarget(WORKSPACE);
        setDiscuss(true);
      }
      setInvite("");
      open(false);
      if (
        r.newWork &&
        snapshot.me.role === "admin" &&
        snapshot.projects.length
      ) {
        start(project || snapshot.projects[0].repo);
        setTask({});
      }
    };
    apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, [signed, snapshot?.me.device]);
  const note = error && <p role="alert">{error}</p>;
  if (!signed || !snapshot)
    return (
      <section className="center">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send("pair", { code: code.trim() }, () => setCode(""));
          }}
        >
          <Brand />
          {signed === false ? (
            <>
              <h1>Connect to your server</h1>
              <p>
                Enter a one-time code from <code>mergeyard pair</code>.
              </p>
              <input
                aria-label="Pairing code"
                type="password"
                autoComplete="off"
                placeholder="Pairing code"
                value={code}
                required
                onChange={(e) => setCode(e.target.value)}
              />
              <button className="primary" disabled={busy}>
                Connect
              </button>
            </>
          ) : (
            <p>Connecting to the local service…</p>
          )}
          {note}
          <button type="button" onClick={() => location.reload()}>
            Reconnect
          </button>
        </form>
      </section>
    );
  const { runs, projects, problems } = snapshot;
  const admin = snapshot.me.role === "admin";
  function showFlow(project: string) {
    const workspace = project === WORKSPACE;
    setFilter(workspace ? "" : project);
    setError("");
    setInvite("");
    select(undefined);
    setPage(4);
    history.pushState(
      null,
      "",
      workspace
        ? "#/workflow?project=" + encodeURIComponent(WORKSPACE)
        : "#/projects/" + encodeURIComponent(project) + "/workflow",
    );
  }
  const go = (n: number) => {
    if (n === 4 && draft) return showFlow(assistantRepo);
    if (n === 4 && projects.length)
      return showFlow(
        projects.find((p) => p.repo === filter)?.repo || projects[0].repo,
      );
    setInvite("");
    history.pushState(null, "", "#/" + names[n].toLowerCase());
    setPage(n);
    select(undefined);
    setError("");
  };
  function chooseScope(target: string) {
    setError("");
    setAssistantTarget(target);
    select(undefined);
    if (page === 4) {
      if (target === WORKSPACE && projects.length) go(2);
      else if (target !== WORKSPACE) showFlow(target);
    }
    setDiscuss(true);
  }
  function toggleAssistant(button: HTMLButtonElement) {
    if (discuss && !current) {
      setDiscuss(false);
      return;
    }
    returnTo.current = button;
    if (current) {
      go(0);
      setAssistantTarget(current.repo);
    } else if (!workflowProject && filter && (page === 0 || page === 1)) {
      setAssistantTarget(filter);
    }
    setDiscuss(true);
  }
  function command(
    repo: string,
    number: number,
    setup: boolean,
    docker = false,
  ) {
    const rebuild =
      setup && projects.some((p) => p.repo === repo && p.runner === "Failed");
    if (
      !confirm(
        rebuild
          ? "Create a fresh VM and leave the quarantined disk untouched for inspection?"
          : setup
            ? "Create a dedicated Ubuntu VM with 4 CPUs, 8 GiB RAM and 64 GiB disk? This installs Git, Docker, Compose and .NET 10.0.302 as root inside the VM."
            : docker
              ? "Give this trusted test exclusive Docker access? Docker grants control of the entire project VM, including persistent tools. Malicious code could reach the host’s local network and loopback services. Only continue for trusted commits."
              : "Run this trusted PR’s .NET build and tests with network access in the project VM? Only use code you trust.",
      )
    )
      return;
    send(
      "commands",
      {
        repo,
        number,
        key: crypto.randomUUID(),
        setup,
        docker,
        rebuild,
        approve: true,
      },
      ({ id }) => {
        go(0);
        setFilter("");
        select(id, repo);
      },
    );
  }
  function start(project = "", pr = "", step?: typeof testStep) {
    setTestStep(step);
    setTask(undefined);
    setRepo(project);
    setNumber(pr);
    setKey(crypto.randomUUID());
    open(true);
    setError("");
  }
  function retryStep(row: BoundStep) {
    if (!row.step || !row.version) return;
    start(row.repo, String(row.number), {
      step: row.step,
      version: row.version,
      name: row.label || row.step,
      read: row.agent === "read",
      write: row.agent === "write",
      approve:
        row.agent === "write" ||
        row.agent === "command" ||
        row.agent === "dotnet",
      custom: row.agent === "command",
    });
  }
  const list = runs.filter((r) => !filter || r.repo === filter);
  const pending = admin ? list.filter((r) => r.state === "Trial ready") : [];
  function openRun(id: number, expectedRepo?: string) {
    const project = expectedRepo
      ? "?project=" + encodeURIComponent(expectedRepo)
      : "";
    history.pushState(null, "", "#/runs/local/" + id + project);
    if (expectedRepo) setFilter(expectedRepo);
    setPage(0);
    setError("");
    select(id, expectedRepo);
  }
  async function acceptResults(held: { id: number; sha: string | null }[]) {
    if (busy) return;
    wait(true);
    setError("");
    const failed: number[] = [];
    try {
      for (const run of held) {
        const res = await fetch("/api/v1/runs/" + run.id + "/accept-trial", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sha: run.sha }),
          signal,
        });
        if (res.status === 401) {
          signOut();
          return;
        }
        if (!res.ok) failed.push(run.id);
      }
      if (failed.length)
        setError(
          "Could not accept run " +
            failed.map((id) => "#" + id).join(", ") +
            ". Check the latest run details for changes to the PR, permissions or recipient.",
        );
    } catch {
      setError(
        "Connection lost during approval. Review the latest status of each run before trying again.",
      );
    } finally {
      wait(false);
      await refresh().catch(() => online(false));
    }
  }
  // One project picker, always beside the page title.
  const scoped =
    projects.length > 0 &&
    (page === 0 || (page === 4 && admin && (!discuss || !!current)));
  const scope = scoped && (
    <select
      className="projectChoice"
      aria-label={page === 4 ? "Workflow project" : "Project"}
      value={page === 4 ? (workflowProject?.repo ?? "") : filter}
      onChange={(e) => {
        const repo = e.target.value;
        if (repo === "+") {
          go(2);
          setAddError("");
          setAdding(true);
        } else if (page === 4) showFlow(repo);
        else {
          setFilter(repo);
          select(undefined);
        }
      }}
    >
      {page === 0 && <option value="">All projects</option>}
      {page === 4 && !workflowProject && (
        <option value="" disabled>
          Choose a project
        </option>
      )}
      {projects.map((p) => (
        <option key={p.repo} value={p.repo}>
          {p.repo}
        </option>
      ))}
      {admin && <option value="+">Add project…</option>}
    </select>
  );
  const launch = admin && (
    <button className="primary" onClick={() => start(filter)}>
      <Icon n={3} />
      Run trial
    </button>
  );
  return (
    <div className="layout">
      {admin && modal}
      <Sidebar
        pages={names}
        visible={admin ? names.length : 3}
        page={page}
        go={go}
        icon={(i) => <Icon n={i >= 3 ? i + 4 : i} />}
        counts={{
          0: admin ? runs.filter((r) => r.state === "Trial ready").length : 0,
          1: problems.length,
        }}
        draft={!!draft}
        connected={connected}
        signOut={() => send("logout", {}, signOut)}
      />
      <section className="body">
        <Toolbar title={names[page]} scope={scope}>
          {page === 2 && admin && (
            <button
              aria-expanded={adding || !projects.length}
              disabled={adding || !projects.length}
              onClick={() => {
                setAddError("");
                setAdding(true);
              }}
            >
              Add project
            </button>
          )}
          {page !== 4 && admin && projects.length > 0 && (
            <button
              onClick={() => {
                start(filter || projects[0].repo);
                setTask({});
              }}
            >
              Give an agent work
            </button>
          )}
          {page !== 4 && launch}
          {admin && (
            <button
              className="openAssistant"
              aria-label="Assistant"
              title="Assistant"
              aria-expanded={discuss && !current}
              onClick={(event) => toggleAssistant(event.currentTarget)}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 16 16"
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinejoin="round"
              >
                <path d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H7l-4 3v-3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5Z" />
                <path d="M4.6 6h6.8M4.6 8.3h4.2" />
              </svg>
              <span>Assistant</span>
            </button>
          )}
        </Toolbar>
        {admin && snapshot.server?.degraded && (
          <div className="bar" role="alert">
            Background work is interrupted.
            {page !== 1 && <button onClick={() => go(1)}>Open Problems</button>}
            {page !== 8 && <button onClick={() => go(8)}>Check health</button>}
          </div>
        )}
        {!show && note}
        {page === 0 && (
          <>
            {runs.length > 0 && (
              <div className="bar">
                {pending.length ? (
                  <button
                    className="reviewPending"
                    onClick={() => openRun(pending[pending.length - 1].id)}
                  >
                    Review {pending.length} first{" "}
                    {pending.length === 1 ? "result" : "results"}
                  </button>
                ) : (
                  <small>{list.length} recent runs</small>
                )}
              </div>
            )}
            {admin && !projects.length && !runs.length ? (
              <Subscriptions signedOut={signOut} loaded={source.loaded} />
            ) : null}
            {!list.length && (
              <Empty
                icon={<Icon n={0} />}
                title={filter ? "No runs for " + filter : "No runs yet"}
              >
                {admin
                  ? "Run a read-only trial to review a pull request without posting to GitHub."
                  : "Runs will appear here when the team starts work."}
              </Empty>
            )}
            <RunList
              runs={list}
              projects={projects}
              current={current?.id}
              open={openRun}
            />
          </>
        )}
        {page === 1 &&
          (problems.length ? (
            problems.map((p) => (
              <article key={p.repo + p.code}>
                <div>
                  <h3>
                    {p.repo} · {p.code}
                  </h3>
                  <p>{p.detail}</p>
                  {admin && p.code.startsWith("newrelic-") && (
                    <button onClick={() => go(5)}>Open Connections</button>
                  )}
                  <small>
                    {p.number ? "PR #" + p.number + " · " : ""}
                    {p.hits} occurrence
                    {p.hits === 1 ? "" : "s"}
                  </small>
                  {p.run > 0 && (
                    <button onClick={() => openRun(p.run, p.repo)}>
                      Run #{p.run}
                    </button>
                  )}
                </div>
                {admin && p.code.startsWith("recipient-") && (
                  <button onClick={() => go(2)}>Open Projects</button>
                )}
                {!admin || p.code.startsWith("worker-") ? null : p.code ===
                  "draft-access" ? (
                  <button
                    onClick={() => {
                      setFilter(p.repo);
                      go(4);
                    }}
                  >
                    Open workflow
                  </button>
                ) : p.assignment && p.code.startsWith("subscription-") ? (
                  <button onClick={() => openRun(p.run, p.repo)}>
                    Review personal task
                  </button>
                ) : p.assignment ? (
                  <button
                    disabled={busy}
                    onClick={() =>
                      send(
                        "runs/" + p.run + "/decision",
                        { decision: "retry-assignment" },
                        () => {
                          go(0);
                          select(p.run, p.repo);
                        },
                      )
                    }
                  >
                    Retry task
                  </button>
                ) : p.code.startsWith("unlinked-") ? (
                  <button onClick={() => go(2)}>Open Projects</button>
                ) : p.code.startsWith("notice-") ? (
                  <div className="buttons">
                    <button
                      disabled={busy}
                      onClick={() =>
                        send(
                          "runs/" + p.run + "/decision",
                          { decision: "notice-lookup" },
                          () => {},
                        )
                      }
                    >
                      Search Slack
                    </button>
                    {p.code.startsWith("notice-missing-") && (
                      <button
                        disabled={busy}
                        onClick={() => {
                          if (
                            confirm(
                              "Search again and resend if still missing? Slack history may omit deleted or delayed messages.",
                            )
                          )
                            send(
                              "runs/" + p.run + "/decision",
                              { decision: "notice-resend" },
                              () => {},
                            );
                        }}
                      >
                        Check and resend
                      </button>
                    )}
                    {["notice-confirm", "notice-dismiss"].map((decision) => (
                      <button
                        key={decision}
                        disabled={busy}
                        onClick={() => {
                          if (
                            confirm(
                              "Close this notification without sending another message?",
                            )
                          )
                            send(
                              "runs/" + p.run + "/decision",
                              { decision },
                              () => {},
                            );
                        }}
                      >
                        {decision === "notice-confirm"
                          ? "Confirm delivered"
                          : "Close without confirmation"}
                      </button>
                    ))}
                  </div>
                ) : p.code.startsWith("slack-") ? (
                  <button onClick={() => go(6)}>Open Requests</button>
                ) : p.code === "runner-quarantine" ||
                  p.code === "runner-docker" ? (
                  <button onClick={() => go(2)}>Open Projects</button>
                ) : p.step && !p.automatic ? (
                  <button onClick={() => retryStep(p)}>Retry step trial</button>
                ) : p.setup !== null && !p.automatic ? (
                  <button onClick={() => command(p.repo, p.number, !!p.setup)}>
                    Retry {p.setup ? "setup" : "tests"}
                  </button>
                ) : p.agent === "proposal" ? (
                  <div className="buttons">
                    <button
                      onClick={() => {
                        if (
                          confirm(
                            "Check GitHub first, then retry creating the approved draft if it is missing?",
                          )
                        )
                          send(
                            "runs/" + p.run + "/decision",
                            { decision: "retry-proposal" },
                            () => {},
                          );
                      }}
                    >
                      Retry approved draft
                    </button>
                    <button
                      onClick={() =>
                        send(
                          "runs/" + p.run + "/decision",
                          { decision: "lookup" },
                          () => {},
                        )
                      }
                    >
                      Check GitHub
                    </button>
                    <button
                      onClick={() => {
                        if (
                          confirm(
                            "Stop tracking this draft? Existing branches and PRs will stay on GitHub.",
                          )
                        )
                          send(
                            "runs/" + p.run + "/decision",
                            { decision: "abandon" },
                            () => {},
                          );
                      }}
                    >
                      Stop tracking
                    </button>
                  </div>
                ) : p.automatic ? (
                  <>
                    {p.delivery === "Uncertain" && (
                      <button
                        onClick={() =>
                          send(
                            "runs/" + p.run + "/decision",
                            { decision: "delivered" },
                            () => {},
                          )
                        }
                      >
                        Mark delivered
                      </button>
                    )}
                    <button
                      onClick={() => {
                        if (
                          confirm(
                            "Check the PR first. Retry this automatic run with its publishing permissions?",
                          )
                        )
                          send(
                            "runs/" + p.run + "/decision",
                            { decision: p.delivery ? "retry" : "resume" },
                            () => {},
                          );
                      }}
                    >
                      Retry automatic run
                    </button>
                  </>
                ) : (
                  <button onClick={() => start(p.repo, String(p.number))}>
                    <Icon n={6} />
                    Retry trial
                  </button>
                )}
              </article>
            ))
          ) : (
            <Empty icon={<Icon n={1} />} title="No open problems">
              Blocked runs will appear here with a reason and a next step.
            </Empty>
          ))}
        {page === 2 && admin && (
          <>
            {(adding || !projects.length) && (
              <form
                className="projectAdd"
                aria-label="Add project"
                onKeyDown={(e) => {
                  if (e.key === "Escape" && projects.length) setAdding(false);
                }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const repo = repositorySlug(
                    String(new FormData(e.currentTarget).get("repo")),
                  );
                  if (!repo)
                    return setAddError(
                      "Enter a GitHub URL or owner/repository, for example github.com/owner/repository.",
                    );
                  if (
                    projects.some(
                      (p) => p.repo.toLowerCase() === repo.toLowerCase(),
                    )
                  )
                    return setAddError(repo + " is already in Projects.");
                  setAddError("");
                  send("projects", { repo }, () => setAdding(false));
                }}
              >
                <h3>Add project</h3>
                <label>
                  GitHub repository
                  <input
                    name="repo"
                    required
                    autoFocus
                    aria-label="Add GitHub repository"
                    aria-invalid={!!addError}
                    aria-describedby="project-add-help"
                    placeholder="owner/repository"
                    maxLength={512}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    onChange={() => addError && setAddError("")}
                  />
                </label>
                {addError ? (
                  <p id="project-add-help" role="alert">
                    {addError}
                  </p>
                ) : (
                  <p id="project-add-help">
                    Paste a GitHub URL or type owner/repository. Runner and
                    workflow are set up on the project afterwards.
                  </p>
                )}
                <div className="buttons">
                  <button disabled={busy} className="primary">
                    Add project
                  </button>
                  {projects.length > 0 && (
                    <button type="button" onClick={() => setAdding(false)}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            )}
            {snapshot.retired?.map((v) => (
              <article key={v.vm}>
                <div>
                  <h3>{v.repo} · Retired VM</h3>
                  <small>
                    {v.vm} · Stopped{" "}
                    {new Date(v.created * 1000).toLocaleString()}. Disk retained
                    for inspection.
                  </small>
                </div>
              </article>
            ))}
          </>
        )}
        {page === 2 &&
          (projects.length ? (
            projects.map((p) => (
              <article className="projectSettings" key={p.repo}>
                <div className="projectLine projectHeading">
                  <div>
                    <h3>{p.repo}</h3>
                    <small>
                      {p.error ||
                        (p.enabled
                          ? p.seeded
                            ? "Watching new same-repository commits"
                            : "Recording existing pull requests…"
                          : "Manual trials only")}
                    </small>
                  </div>
                  <button
                    onClick={() => {
                      go(0);
                      setFilter(p.repo);
                    }}
                  >
                    View runs
                    <Icon n={4} />
                  </button>
                </div>
                {admin && (
                  <>
                    <div className="projectLine">
                      <div>
                        <strong>Runner</strong>
                        <small>
                          {p.runner
                            ? "Lima VM · " + p.runner
                            : "Create a dedicated Ubuntu VM to run commands."}
                        </small>
                      </div>
                      <div className="projectControls">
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
                              send(
                                "limit",
                                { repo: p.repo, max: Number(e.target.value) },
                                () => {},
                              )
                            }
                          >
                            <option value="3">Auto · up to 3</option>
                            <option value="2">Up to 2</option>
                            <option value="1">One at a time</option>
                          </select>
                        )}
                        <button
                          disabled={busy || p.runner === "Busy"}
                          onClick={() => command(p.repo, 0, true)}
                        >
                          {p.runner === "Failed"
                            ? "Rebuild runner"
                            : p.runner
                              ? p.runner === "Busy"
                                ? "Running"
                                : "Run setup again"
                              : "Create runner"}
                        </button>
                      </div>
                    </div>
                    <div className="projectLine">
                      <div>
                        <strong>Automation</strong>
                        <small>
                          {p.workflow
                            ? "Workflow v" + p.workflow
                            : "Save a workflow to enable automatic runs."}
                        </small>
                      </div>
                      <div className="projectControls">
                        <button onClick={() => showFlow(p.repo)}>
                          {p.workflow ? "Open workflow" : "Describe workflow"}
                        </button>
                        <select
                          disabled={!p.workflow && !p.enabled}
                          aria-label={"Automation for " + p.repo}
                          value={
                            p.publish ? "publish" : p.enabled ? "watch" : "off"
                          }
                          onChange={(event) => {
                            const mode = event.target.value;
                            if (
                              mode === "off" &&
                              !confirm(
                                "Stop automation? Pending work, including scheduled merge checks, will be cancelled.",
                              )
                            )
                              return;
                            if (
                              mode !== "off" &&
                              !confirm(
                                "Start your saved workflow on configured pull request and merge events? When monitoring starts or resumes, existing PRs wait for a new commit. " +
                                  (mode === "publish"
                                    ? "Configured steps may send Slack DMs, post PR comments or open approved draft PRs. Disable publication in other installations first to avoid duplicate comments."
                                    : "Results stay on this server."),
                              )
                            )
                              return;
                            send(
                              "policy",
                              {
                                repo: p.repo,
                                watch: mode !== "off",
                                publish: mode === "publish",
                              },
                              () => {},
                            );
                          }}
                        >
                          <option value="off">Manual</option>
                          <option value="watch">Run workflow</option>
                          <option value="publish">
                            Workflow + publication
                          </option>
                        </select>
                      </div>
                    </div>
                    <DraftPolicy
                      project={p}
                      key={p.draftVersion}
                      busy={busy}
                      send={send}
                    />
                    <details>
                      <summary>Developer scope · v{p.revision}</summary>
                      <form
                        key={p.revision}
                        className="scopeForm"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const excluded = String(
                            new FormData(e.currentTarget).get("excluded"),
                          )
                            .split(/[,\s]+/)
                            .filter(Boolean);
                          send(
                            "projects",
                            { repo: p.repo, revision: p.revision, excluded },
                            () => {},
                          );
                        }}
                      >
                        <label>
                          Skip automatic runs for these GitHub usernames
                          <input
                            name="excluded"
                            defaultValue={p.excluded}
                            placeholder="alex, sam"
                          />
                        </label>
                        <small>
                          Applies to future commits. Current runs keep their
                          original scope.
                        </small>
                        <button disabled={busy}>Save scope</button>
                      </form>
                    </details>
                    <details>
                      <summary>Slack recipients</summary>
                      {snapshot.contacts
                        ?.filter((c) => c.repo === p.repo)
                        .map((c) => (
                          <p key={c.login}>
                            {c.login} → {c.team} / {c.member}{" "}
                            <button
                              disabled={busy}
                              onClick={() =>
                                send(
                                  "slack/contacts",
                                  { ...c, remove: true },
                                  () => {},
                                )
                              }
                            >
                              Unlink
                            </button>
                          </p>
                        ))}
                      <form
                        className="scopeForm"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const form = e.currentTarget;
                          const f = new FormData(form);
                          const login = f.get("login"),
                            team = f.get("team"),
                            member = f.get("member");
                          if (
                            confirm(
                              "Send future notifications for " +
                                login +
                                " to " +
                                team +
                                " / " +
                                member +
                                "?",
                            )
                          )
                            send(
                              "slack/contacts",
                              { repo: p.repo, login, team, member },
                              () => form.reset(),
                            );
                        }}
                      >
                        <label>
                          GitHub username
                          <input name="login" required />
                        </label>
                        <label>
                          Slack workspace ID
                          <input name="team" required placeholder="T…" />
                        </label>
                        <label>
                          Slack member ID
                          <input name="member" required placeholder="U…" />
                        </label>
                        <small>
                          Verify both accounts belong to the same person. Each
                          account can be linked once per project.
                        </small>
                        <button disabled={busy}>Link accounts</button>
                      </form>
                    </details>
                  </>
                )}
              </article>
            ))
          ) : (
            <Empty icon={<Icon n={2} />} title="No projects yet">
              {admin
                ? "Add a GitHub repository above to set up its runner and workflow."
                : "Projects shared with you will appear here."}
            </Empty>
          ))}
        {page === 7 && admin && (
          <>
            <Agents
              local={snapshot.server?.personalModels}
              agents={snapshot.agents ?? []}
              busy={busy}
              model={
                snapshot.connections?.find((c) => c.model)?.model ?? undefined
              }
              send={shared}
            />
            <div className="bar">
              Saved steps<button onClick={() => go(4)}>Open workflow</button>
            </div>
            <article>
              Saved steps update every linked workflow. Routing and publication
              stay local to each project.
            </article>
            <SavedSteps
              profiles={snapshot.profiles ?? []}
              agents={snapshot.agents ?? []}
              busy={busy}
              send={shared}
            />
          </>
        )}
        {page === 8 && admin && snapshot.server && (
          <>
            <div className="bar">
              <button
                onClick={() =>
                  refresh().catch(() => setError("Refresh failed."))
                }
              >
                Refresh health
              </button>
              MergeYard {snapshot.server.version} · {snapshot.server.os} ·{" "}
              {snapshot.server.arch}
            </div>
            <article>
              <div>
                {snapshot.server.degraded && (
                  <p role="status">
                    Some workers or the database are unavailable. Check Problems
                    and the server logs before restarting MergeYard.
                  </p>
                )}
                <h3>Host capacity</h3>
                {snapshot.server.runnerIssue && (
                  <p role="status">{snapshot.server.runnerIssue}</p>
                )}
                <p>
                  {snapshot.server.ram} GiB RAM · {snapshot.server.cores}{" "}
                  logical CPUs ·{" "}
                  {snapshot.server.free === null
                    ? "Measuring disk space"
                    : (snapshot.server.free / 1024).toFixed(1) +
                      " GiB disk free"}
                </p>
                <small>
                  Up to {snapshot.server.capacity} project VMs at once ·{" "}
                  {snapshot.server.slots} reserved jobs. Lower runner limits if
                  other workloads share this host.
                </small>
              </div>
              <button onClick={() => go(2)}>View runners</button>
              <button
                disabled={busy || snapshot.server.draining}
                onClick={() => {
                  if (
                    confirm(
                      "Stop after active jobs finish? PR monitoring and Slack will pause until you restart the server. Queued work will resume then.",
                    )
                  )
                    send("drain", {}, () =>
                      setError(
                        "Finishing active jobs. Reopen MergeYard after shutdown.",
                      ),
                    );
                }}
              >
                {snapshot.server.draining
                  ? "Stopping after active jobs"
                  : "Stop after active jobs"}
              </button>
            </article>
            <article>
              <div>
                <h3>Runs</h3>
                <p>
                  {snapshot.server.active} active · {snapshot.server.pending}{" "}
                  queued · {snapshot.server.waiting} scheduled ·{" "}
                  {snapshot.server.blocked} blocked ·{" "}
                  {snapshot.server.uncertain} uncertain
                </p>
              </div>
              <button onClick={() => go(1)}>
                Problems ({problems.length})
              </button>
            </article>
            <article>
              <div>
                {projects.map((p) => (
                  <p key={p.repo}>
                    {p.repo} · Runner {p.runner || "not set up"} · Last GitHub
                    sync{" "}
                    {snapshot.server!.sync[p.repo]
                      ? new Date(
                          snapshot.server!.sync[p.repo] * 1000,
                        ).toLocaleString()
                      : "not recorded"}
                  </p>
                ))}
                <h3>Connections</h3>
                <p>Slack · {snapshot.slack?.[0]?.state || "Not connected"}</p>
                <small>
                  Configured credentials do not confirm service availability.
                </small>
              </div>
              <button onClick={() => go(5)}>View connections</button>
            </article>
          </>
        )}
        {page === 6 && admin && (
          <Requests
            {...snapshot}
            busy={busy}
            connections={() => go(5)}
            retry={(id, revision, resend = false) =>
              send(
                "slack/requests/" + id + "/retry",
                { revision, resend },
                () => {},
              )
            }
            save={(data, done) => send("slack/links", data, done)}
          />
        )}
        {page === 5 && admin && (
          <>
            <Subscriptions signedOut={signOut} loaded={source.loaded} />
            <div className="bar">Server connections</div>
            <article>
              <div>
                <h3>Access for this server</h3>
                <p>
                  Use a read-only GitHub token for reviews. Publication requires
                  a separate token and explicit permission in the project and
                  workflow. Saved credentials are stored in owner-only files on
                  this server. Each applies to all configured projects.
                </p>
                <p>
                  Use a dedicated Slack app. Sharing one with another
                  installation can send requests to the wrong server.
                </p>
              </div>
            </article>
            {snapshot.connections?.map((c) => (
              <article key={c.key}>
                <div>
                  <h3>{c.label}</h3>
                  <small>
                    {c.managed
                      ? "Managed by server environment"
                      : c.configured
                        ? "Saved"
                        : "Not configured"}{" "}
                    {c.model || ""}
                  </small>
                </div>
                {!c.managed && (
                  <form
                    className="projectForm"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const f = e.currentTarget;
                      send(
                        "connections",
                        {
                          key: c.key,
                          value: String(new FormData(f).get("value")).trim(),
                        },
                        () => f.reset(),
                      );
                    }}
                  >
                    <input
                      required
                      aria-label={c.label}
                      type={c.key === "MERGEYARD_MODEL" ? "text" : "password"}
                      autoComplete="off"
                      name="value"
                      placeholder={
                        c.configured ? "Replace value" : "Enter value"
                      }
                    />
                    <button disabled={busy}>Save</button>
                    {c.configured && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (confirm("Disconnect " + c.label + "?"))
                            send(
                              "connections",
                              { key: c.key, value: null },
                              () => {},
                            );
                        }}
                      >
                        Disconnect
                      </button>
                    )}
                  </form>
                )}
              </article>
            ))}
          </>
        )}
        {page === 4 && admin && (
          <div className="workflows">
            {!workflowProject && !draft && (
              <div className="empty">
                <h1>
                  {projects.length
                    ? "Choose a project"
                    : "Plan your first workflow"}
                </h1>
                <p>
                  Ask Assistant to draft a project and workflow, or open
                  Projects to get started.
                </p>
                {!discuss && (
                  <button onClick={() => setDiscuss(true)}>
                    Open assistant
                  </button>
                )}
                <button onClick={() => go(2)}>Open Projects</button>
              </div>
            )}
            {draft && (
              <>
                {(workflowProject || !discuss) && (
                  <div className="wfCompare">
                    {workflowProject && (
                      <div role="group" aria-label="Compare workflow">
                        <button
                          aria-pressed={!compare}
                          onClick={() => setCompare(false)}
                        >
                          Draft
                        </button>
                        <button
                          aria-pressed={compare}
                          onClick={() => setCompare(true)}
                        >
                          Saved{" "}
                          {workflowProject.workflow
                            ? "v" + workflowProject.workflow
                            : ""}
                        </button>
                      </div>
                    )}
                    {!discuss && (
                      <button onClick={() => setDiscuss(true)}>
                        Continue conversation
                      </button>
                    )}
                  </div>
                )}
                {(!workflowProject || !compare) && (
                  <WorkflowDraft
                    flow={draft.flow}
                    version={draft.version}
                    repo={proposal?.target ?? assistantRepo}
                    discuss={(step, name, trigger) => {
                      setFocus({
                        repo: assistantRepo,
                        step,
                        name,
                        version: draft.version,
                        trigger,
                      });
                      setDiscuss(true);
                    }}
                  />
                )}
              </>
            )}
            {workflowProject && (
              <div hidden={!!draft && !compare}>
                <Workflow
                  key={workflowProject.repo}
                  project={workflowProject}
                  agents={snapshot.agents ?? []}
                  runs={runs.filter((r) => r.repo === workflowProject.repo)}
                  select={(id) => select(id, workflowProject.repo)}
                  trialStarted={(id) => {
                    openRun(id);
                    void refresh().catch(() => online(false));
                  }}
                  settings={() => go(2)}
                  assistantOpen={discuss && !current}
                  onDiscuss={(step, trigger) => {
                    if (
                      draft &&
                      step &&
                      !draft.flow.steps.some((s) => s.id === step.id)
                    ) {
                      setError(
                        "This step was removed in the draft. Select another step or ask Assistant to restore it.",
                      );
                      return;
                    }
                    setCompare(false);
                    returnTo.current =
                      document.activeElement instanceof HTMLElement
                        ? document.activeElement
                        : null;
                    select(undefined);
                    setFocus(
                      step
                        ? {
                            repo: assistantRepo,
                            step: step.id,
                            version: workflowProject.workflow,
                            name: step.name,
                            trigger,
                          }
                        : undefined,
                    );
                    setDiscuss(true);
                    requestAnimationFrame(() =>
                      document
                        .querySelector<HTMLTextAreaElement>(".paForm textarea")
                        ?.focus(),
                    );
                  }}
                />
              </div>
            )}
          </div>
        )}
        {page === 3 && admin && (
          <>
            <article>
              <div>
                <h3>Invite a viewer</h3>
                <p>View runs and problems for one project for 30 days.</p>
              </div>
              {projects.length ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    send(
                      "devices/invite",
                      { name: data.get("name"), repo: data.get("repo") },
                      ({ code }) => setInvite(code),
                    );
                  }}
                >
                  <input
                    required
                    name="name"
                    aria-label="Viewer name"
                    maxLength={64}
                    placeholder="Viewer name"
                  />
                  <select name="repo" aria-label="Viewer project">
                    {projects.map((p) => (
                      <option key={p.repo}>{p.repo}</option>
                    ))}
                  </select>
                  <button className="primary" disabled={busy}>
                    Create code
                  </button>
                </form>
              ) : (
                <p>Add a project first.</p>
              )}
            </article>
            {invite && (
              <article>
                <div>
                  <h3>One-time pairing code</h3>
                  <p>
                    Share privately. Valid for 24 hours. Hidden here after two
                    minutes.
                  </p>
                  <code aria-label="Viewer code">{invite}</code>
                </div>
                <button onClick={() => setInvite("")}>Hide</button>
              </article>
            )}
            <div className="bar">
              Devices and invitations{" "}
              <button
                onClick={() =>
                  refresh().catch(() => setError("Could not load devices."))
                }
              >
                Refresh
              </button>
            </div>
            {snapshot.devices?.map((d) => (
              <article key={d.device}>
                <div>
                  <h3>{d.name}</h3>
                  <small>
                    {d.repo || "All projects"} · {d.role}
                    {d.pending ? " · Awaiting connection" : ""}
                  </small>
                </div>
                {d.device === snapshot.me.device ? (
                  <small>This device</small>
                ) : (
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (confirm("Disconnect " + d.name + "?"))
                        send("devices/" + d.device + "/revoke", {}, () => {});
                    }}
                  >
                    {d.pending ? "Revoke invitation" : "Revoke access"}
                  </button>
                )}
              </article>
            ))}
          </>
        )}
      </section>
      {admin && (workflowProject || discuss || proposal) && (
        <ProjectAssistant
          source={source}
          key={snapshot.me.device + "-" + assistantRepo}
          repo={assistantRepo}
          targets={projects.map((p) => p.repo)}
          choose={chooseScope}
          created={(name, notice) => {
            setAssistantTarget(name);
            showFlow(name);
            setDiscuss(true);
            setError(notice ?? "");
          }}
          changed={setProposal}
          onWorkflow={page === 4 && !!draft && !compare}
          showDraft={(openMap) => {
            if (page !== 4 || route(location.hash).repo !== assistantRepo)
              showFlow(assistantRepo);
            setCompare(false);
            if (openMap && window.matchMedia("(max-width: 900px)").matches)
              setDiscuss(false);
          }}
          hidden={!discuss || Boolean(current)}
          focus={focus?.repo === assistantRepo ? focus : undefined}
          clear={() => setFocus(undefined)}
          expired={signOut}
          close={() => {
            setDiscuss(false);
            requestAnimationFrame(() =>
              (
                returnTo.current ??
                document.querySelector<HTMLElement>(
                  ".wfHead button:last-child, .wfBlank button",
                )
              )?.focus({ preventScroll: true }),
            );
          }}
          preview={(preview, done, cancel, conflict) => {
            setError("");
            reviewAssistant(preview, done, cancel, conflict);
          }}
          applied={() => setFocus(undefined)}
        />
      )}
      {current && (
        <section className="drawer">
          <header>
            <h2>Run #{current.id}</h2>
            {admin && (
              <button
                onClick={() => {
                  go(0);
                  setAssistantTarget(current.repo);
                  setFocus({
                    repo: current.repo,
                    run: current.id,
                    name:
                      current.label ||
                      (current.number > 0
                        ? "PR #" + current.number
                        : current.state),
                  });
                  setDiscuss(true);
                }}
              >
                Discuss this run
              </button>
            )}
            <button
              aria-label="Close"
              onClick={() => {
                if (location.hash.startsWith("#/runs/"))
                  history.replaceState(null, "", "#/runs");
                select(undefined);
              }}
            >
              <Icon n={5} />
            </button>
          </header>
          <article>
            <div>
              <h3>{current.label || current.title || "PR review"}</h3>
              {current.merged && <p>Merged into {current.merged}</p>}
              <p>
                {current.repo} {current.number > 0 ? "#" + current.number : ""}{" "}
                {current.sha?.slice(0, 8)}
                {current.helper_version &&
                  " · Workflow v" + current.helper_version}
              </p>
              {current.manualChain && (
                <small>
                  Workflow trial #{current.manualChain} · v{current.version} ·
                  No publication
                  {!current.manualOwner && " · Started on another device"}
                </small>
              )}
              {current.provider && (
                <small>
                  Personal ·{" "}
                  {current.provider === "claude"
                    ? "Claude Code"
                    : "ChatGPT via Codex"}{" "}
                  · {current.personalModel}
                </small>
              )}
              {current.assignment === "Manual" && (
                <small>Based on the PR diff only. No tests were run.</small>
              )}
              {current.question && <p>{current.question}</p>}
              {current.scope && (
                <small>
                  Workflow v{current.version} · Developer scope v{current.scope}
                </small>
              )}
              {current.parent !== null &&
                !runs.some((r) => r.id === current.parent) && (
                  <button
                    onClick={() => openRun(current.parent!, current.repo)}
                  >
                    Open parent run #{current.parent}
                  </button>
                )}
              <RunChain
                runs={runs.includes(current) ? runs : [...runs, current]}
                current={current}
                select={openRun}
              />
              <span className={current.state + " runStatus"}>
                {current.state}
              </span>
              {admin &&
                !current.step &&
                current.number > 0 &&
                projects.some(
                  (p) =>
                    p.repo === current.repo &&
                    ["Stopped", "Ready", "Busy"].includes(p.runner || ""),
                ) && (
                  <button
                    disabled={busy}
                    onClick={() => command(current.repo, current.number, false)}
                  >
                    Run .NET tests
                  </button>
                )}
              {current.memory && (
                <p>
                  {current.cpu} vCPU · {current.memory} MiB reserved
                </p>
              )}
              {admin &&
                !current.step &&
                current.number > 0 &&
                projects.some(
                  (p) => p.repo === current.repo && p.docker && p.runner,
                ) && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      command(current.repo, current.number, false, true)
                    }
                  >
                    Run with Docker
                  </button>
                )}
              {!admin &&
              !current.result &&
              ["approval", "notify"].includes(current.agent ?? "") ? (
                <p>Details are visible to administrators.</p>
              ) : (
                <pre>{current.result || "Waiting for the step…"}</pre>
              )}
              {admin &&
                current.step &&
                (current.state === "Done" ||
                  current.state === "Trial ready" ||
                  current.state === "Awaiting approval") && (
                  <Draft
                    key={current.id}
                    id={current.id}
                    approve={
                      current.agent === "proposal" &&
                      current.state === "Awaiting approval"
                        ? () =>
                            send(
                              "runs/" + current.id + "/answer",
                              { sha: current.sha, yes: true, proposal: true },
                              () => {},
                            )
                        : undefined
                    }
                  />
                )}
              {admin && current.state === "Trial ready" && (
                <TrialReview
                  key={current.id}
                  current={current}
                  busy={busy}
                  runs={runs}
                  publishing={
                    !!projects.find((p) => p.repo === current.repo)?.publish
                  }
                  accept={acceptResults}
                  open={openRun}
                  cancel={() =>
                    send("runs/" + current.id + "/cancel", {}, () => {})
                  }
                />
              )}
              {admin &&
                (!current.manualChain || current.manualOwner) &&
                current.state === "Awaiting approval" && (
                  <div className="buttons">
                    {(current.agent === "proposal"
                      ? [false]
                      : [true, false]
                    ).map((yes) => (
                      <button
                        key={String(yes)}
                        disabled={busy}
                        onClick={() =>
                          send(
                            "runs/" + current.id + "/answer",
                            { sha: current.sha, yes },
                            () => {},
                          )
                        }
                      >
                        {current.agent === "proposal"
                          ? "Decline draft"
                          : yes
                            ? "Yes"
                            : "No"}
                      </button>
                    ))}
                  </div>
                )}
              {!admin ||
              current.agent === "proposal" ||
              current.state === "Trial ready" ? null : (current.automatic ||
                  current.manualOwner) &&
                current.agent !== "parallel" &&
                ["Interrupted", "Blocked"].includes(current.state) ? (
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      current.manualChain &&
                      !confirm(
                        "Resume this trial with the original workflow and accounts? The step will check the pull request again. Nothing will be published.",
                      )
                    )
                      return;
                    send(
                      "runs/" + current.id + "/decision",
                      { decision: "resume" },
                      () => {},
                      current.manualChain
                        ? () =>
                            setError(
                              "Resume from the original device with the same accounts connected.",
                            )
                        : undefined,
                    );
                  }}
                >
                  {current.manualChain ? "Resume trial" : "Resume workflow"}
                </button>
              ) : [
                  "Preparing",
                  "Waiting",
                  "Reviewing",
                  "Queued",
                  "Awaiting approval",
                ].includes(current.state) ||
                (current.agent === "parallel" &&
                  current.state === "Blocked") ? (
                <button
                  disabled={busy}
                  onClick={() =>
                    send("runs/" + current.id + "/cancel", {}, () => {})
                  }
                >
                  {current.manualChain ? "Cancel trial" : "Cancel"}
                </button>
              ) : current.assignment ? (
                ["Blocked", "Interrupted"].includes(current.state) && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (
                        current.provider &&
                        !confirm(
                          "Retry using the original personal account and model on this device? The task will be sent again.",
                        )
                      )
                        return;
                      send(
                        "runs/" + current.id + "/decision",
                        { decision: "retry-assignment" },
                        () => {},
                        current.provider
                          ? () =>
                              setError(
                                "Retry from the original device with its original account connected.",
                              )
                          : undefined,
                      );
                    }}
                  >
                    Retry task
                  </button>
                )
              ) : current.manualChain ? null : current.step ? (
                current.agent !== "approval" &&
                current.agent !== "wait" &&
                current.agent !== "parallel" && (
                  <button onClick={() => retryStep(current)}>
                    Try this step
                  </button>
                )
              ) : (
                <button
                  onClick={() =>
                    current.setup !== null
                      ? command(current.repo, current.number, !!current.setup)
                      : start(current.repo, String(current.number))
                  }
                >
                  {current.setup !== null ? "Run again" : "Run review trial"}
                </button>
              )}
            </div>
          </article>
        </section>
      )}
      {admin && show && (
        <div className="center modal">
          <form
            role="dialog"
            aria-label={task ? "Agent task" : "Run trial"}
            onSubmit={(e) => {
              e.preventDefault();
              if (chooseModel && !trialSource.ready) return;
              send(
                task ? "assignments" : testStep ? "step-trials" : "trials",
                task
                  ? {
                      repo,
                      number: task.step ? 0 : Number(number),
                      key,
                      step: task.step,
                      version: task.version,
                      personal: trialSource.personal,
                      question: new FormData(e.currentTarget).get("question"),
                    }
                  : {
                      repo: repo.trim(),
                      number: Number(number),
                      key,
                      personal: chooseModel ? trialSource.personal : undefined,
                      step: testStep?.step,
                      version: testStep?.version,
                      approve: testStep?.approve,
                    },
                ({ id }) => {
                  open(false);
                  setFilter("");
                  go(0);
                  select(id, repo.trim());
                },
              );
            }}
          >
            <h1>
              {task
                ? task.step
                  ? "Ask about " + task.name
                  : "Give an agent work"
                : testStep
                  ? "Try " + testStep.name
                  : "Run trial"}
            </h1>
            {task ? (
              <>
                <p>
                  {task.step
                    ? "The model receives the saved step settings, including any commands. Remove secrets before sharing. Only you can apply changes."
                    : "The model reads the PR diff. It cannot run commands or publish changes."}
                </p>
                <label>
                  Question
                  <textarea name="question" required maxLength={4000} />
                </label>
                <label>
                  Project
                  <select
                    value={repo}
                    disabled={!!task.step}
                    onChange={(e) => setRepo(e.target.value)}
                  >
                    {projects.map((p) => (
                      <option key={p.repo}>{p.repo}</option>
                    ))}
                  </select>
                </label>
              </>
            ) : testStep ? (
              <p>
                {testStep.write
                  ? "Send the selected source file to the model and apply its draft in a private VM workspace."
                  : testStep.custom
                    ? "Run the configured command in a private VM workspace without network access."
                    : testStep.approve
                      ? "Run trusted PR code in the project VM with network and configured private package access."
                      : testStep.read
                        ? "Send the PR diff and Agent instructions to the selected model. Previous step results are unavailable in a standalone trial."
                        : "Check the selected PR using the saved step settings."}{" "}
                This trial stops here and publishes nothing.
              </p>
            ) : (
              <p>
                Send the pull request diff to your configured model for a
                read-only review. No comments will be published.
              </p>
            )}
            {chooseModel && trialSource.field(busy)}
            {!task && (
              <label>
                GitHub repository
                <input
                  readOnly={!!testStep}
                  autoFocus
                  required
                  pattern="[a-zA-Z0-9._\-]+/[a-zA-Z0-9._\-]+"
                  placeholder="owner/repository"
                  value={repo}
                  onChange={(e) => setRepo(e.target.value)}
                />
              </label>
            )}
            {!task?.step && (
              <label>
                Pull request number
                <input
                  required
                  type="number"
                  min="1"
                  placeholder="808"
                  value={number}
                  onChange={(e) => setNumber(e.target.value)}
                />
              </label>
            )}
            {note}
            <div className="buttons">
              <button type="button" onClick={() => open(false)}>
                Cancel
              </button>
              <button
                disabled={busy || (chooseModel && !trialSource.ready)}
                className="primary"
              >
                {task
                  ? "Start task"
                  : testStep
                    ? "Start trial"
                    : "Start review"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
