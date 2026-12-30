import {
  CompanyButton,
  CompanySignIn,
  type Person,
  type Sso,
} from "./CompanySignIn";
import { repairsOf, useReadRepairs } from "./RepairTalk";
import { looksOf, preparing } from "./LookTalk";
import type { Labels } from "./steps";
import {
  glance,
  ProjectDetail,
  ProjectRuntime,
  runsOn,
  signOf,
} from "./Projects";
import { MutedSteps, Problems, type Problem } from "./Problems";
import { NotifyButton, suggests, useAttention, waitsFor } from "./attention";
import { RunList, type Skipped } from "./RunList";
import { live, subject } from "./RunChain";
import { requestEntry } from "./RequestLane";
import "./alone.css";
import { RequestPage } from "./RequestPage";
import { triedOf } from "./RunsIn";
import { RunPage } from "./RunPage";
import { OnlyGit } from "./GitSource";
import { SetupWizard } from "./SetupWizard";
import { computerOf, Computers, isOnline, type Computer } from "./Computers";
import { type Connection, type ConnectionChecks } from "./ServerConnections";
import { Developers, type Developer } from "./Developers";
import { GitHub } from "./GitHub";
import type { GitHubAccount } from "./GitHubAccounts";
import type { GitHubAccess } from "./ProjectAccount";
import type { GitHubAppInfo } from "./GitHubApp";
import { WorkflowDraft } from "./WorkflowDraft";
import {
  ProjectAssistant,
  WORKSPACE,
  setsRuntime,
  type AssistantPlan,
  type Selection,
} from "./ProjectAssistant";
import { useLibrary, SavedSteps, workflowDraft, workflowItem } from "./Shared";
import { Agents, type AgentRow } from "./Agents";
import {
  AssistantAgent,
  DefaultAgentBar,
  type DefaultAgent,
} from "./DefaultAgent";
import {
  lastProject,
  ProjectSwitcher,
  rememberProject,
} from "./ProjectSwitcher";
import { Brand, Sidebar, Toolbar, Empty, type Update } from "./Shell";
import { OutsideHelp, testPlan } from "./OutsideHelp";
import { feedsNeeding } from "./Feeds";
import { followDefault, providerOf } from "./model";
import { AgentAccount, agentLacks } from "./AgentAccount";
import type { Intake } from "./Requests";
import {
  finderOf,
  SlackSettings,
  type Contact,
  type Helper,
  type Search,
} from "./Slack";
import { JiraSettings } from "./Jira";
import type { Known } from "./TaskPeople";
import { TaskPage, Tasks } from "./Tasks";
import { marks, requestLane, requestText, stage } from "./RequestLane";
import {
  pages as names,
  pageHash,
  requestHash,
  route,
  runHash,
  taskHash,
  TASKS,
  titles,
  watching,
} from "./routes";
import { Workflow, type Profile, type Reply, type Step } from "./Workflow";
import { OpenPulls } from "./WorkflowTrial";
import { ownLinux, signIn } from "./signIn";
import { useWorkspace } from "./workspace";
import { missingLink, useSelectedRun } from "./selectedRun";
import { Fragment, useEffect, useState, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { hints } from "./hints";
import "./app.css";
declare global {
  interface Window {
    mergeyardReady?: Promise<void>;
  }
}
export type BoundStep = {
  source?: import("./RunChain").RunSource | null;
  stepType: string | null;
  labels?: Labels | null;
  push?: number | null;
  label: string | null;
  step: string | null;
  version: number | null;
  repo: string;
  number: number;
};
export type Run = BoundStep & {
  task?: number | null;
  /** The name of the work, however its pull requests are called. */
  taskTitle?: string | null;
  /** What its approval asks for besides Yes or No. */
  wants?: Reply | null;
  canRestart?: number | null;
  branchRoot?: string | null;
  joinedFork?: number | null;
  data?: Record<string, string | boolean | number> | null;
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
  automatic: number;
  /** What a coding step published: its draft PR, its branch and its commit. */
  pull: number | null;
  branch: string | null;
  pushed: string | null;
  id: number;
  repo: string;
  number: number;
  state: string;
  created: number;
  updated: number;
  /** Seconds in a working state, over every attempt that ended. */
  worked?: number | null;
  /** When the work that still goes on began. */
  workingSince?: number | null;
  /** The computer and how it runs the job there. */
  place?: string | null;
  title: string | null;
  result: string | null;
  /** What Assistant repaired on the computer before the step went on. */
  repair?: string | null;
  /** Assistant solves a technical problem of this run now. */
  repairing?: number;
  /** It does that outside of where the job runs. */
  outside?: number;
  /** What Assistant needs from an administrator to solve it. */
  ask?: {
    question: string;
    report: string;
    values: { name: string; label: string }[];
    /** Other settings for how the jobs of the project run. */
    changes?:
      | {
          name: string;
          before: string;
          after: string;
          about?: string | null;
        }[]
      | null;
    /** What Assistant would do outside of where the job runs. */
    outside?: string | null;
    place?: { computer: string; about: string } | null;
    /** What became of it the last time. */
    tried?: string | null;
    /** The step went on, so this is only for the next ones. */
    solved: number;
  } | null;
  /** What Assistant suggests after a long run. Only for administrators. */
  advice?: string | null;
  /** How far that look is. Without one nobody looked. */
  looked?: "Asked" | "Looking" | "Looked" | "Failed" | "Skipped" | null;
  /** The run of the same step that was looked at instead of a skipped one. */
  lookedAt?: number | null;
  sha: string | null;
};
type Device = {
  device: string;
  pending?: boolean;
  name: string;
  role: "admin" | "viewer";
  repo: string | null;
  /** Someone who signed in with a company account. */
  person?: boolean;
};
export type Snapshot = Intake & {
  me: Pick<Device, "device" | "name" | "role"> & {
    /** What a viewer may see. */
    repos: string[];
  };
  /** Company sign-in, if it is set up. */
  sso?: Sso | null;
  people?: Person[];
  agents?: AgentRow[];
  /** Empty until someone has chosen one. */
  defaultAgent?: DefaultAgent[];
  assistantAgent?: DefaultAgent[];
  profiles?: Profile[];
  server?: {
    sync: Record<string, number>;
    free: number | null;
    blocked: number;
    uncertain: number;
    os: string;
    arch: string;
    version: string;
    build: string;
    /** A newer version: it waits for a moment without work, needs the
     *  installer, or did not work here. */
    update: Update | null;
    /** Why the server cannot open its own address, which its jobs use. */
    unreachable: string | null;
    draining: boolean;
    degraded: boolean;
    /** The connected computers. */
    online: string[];
    pending: number;
    active: number;
    waiting: number;
    slots: number;
  };
  contacts?: Contact[];
  developers?: Developer[];
  skipped?: Skipped[];
  /** Has a row while automation starts only for chosen developers. */
  chosenDevelopers?: { id: number }[];
  searches?: Search[];
  helpers?: Helper[];
  connections?: Connection[];
  connectionChecks?: ConnectionChecks;
  githubApp?: GitHubAppInfo | null;
  /** Null when the saved file is damaged. */
  githubAccounts?: GitHubAccount[] | null;
  githubAccess?: GitHubAccess;
  devices?: Device[];
  computers?: Computer[];
  cursor: number;
  runs: Run[];
  projects: {
    repo: string;
    name?: string | null;
    /** Missing while nobody chose. The first workflow then starts it. */
    enabled: number | null;
    revision: number;
    workflow: number;
    graph: string | null;
    triggerInfo?: import("./Workflow").TriggerInfo[];
    excluded?: string;
    error: string | null;
    seeded: number;
    /** The agent sets up its first workflow with a person. */
    introducing?: number;
    /** Whether first results go on without a review. */
    alwaysAccept: number;
    /** The IDs of the approval steps that nobody is asked about, as JSON. */
    alwaysApprove: string;
    /** The chosen computer, only for administrators. */
    computer?: string | null;
    /** The chosen way to run jobs with its settings, as JSON. */
    choice?: string | null;
    /** What came of the last test of that way, as JSON. */
    tried?: string | null;
    /** The names of its secret variables, as JSON. */
    vars?: string;
    /** Assistant may ask to work outside of where the jobs run. */
    outside?: number;
    /** The last time it did so because no job could start, as JSON. */
    helped?: string | null;
    /** Its private package feeds, as JSON. */
    feeds?: string;
    /** The repository's default branch, once GitHub named it. */
    branch?: string | null;
    /** Missing for a repository on GitHub. */
    source?: import("./GitSource").Source | null;
  }[];
  problems: Problem[];
};
const paths = [
  "M4 5h16M4 12h16M4 19h16",
  "M12 3 2 20h20L12 3ZM12 10v4m0 3v.2",
  "M12 5v14M5 12h14",
  "m9 6 6 6-6 6",
  "M5 6l14 12M5 18 19 6",
  "M4 6v5h5M4 11a8 8 0 1 1 1 6",
  "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M22 21v-2a4 4 0 0 0-3-4M16 3a4 4 0 0 1 0 8",
  "M3 3h7v6H3zM14 15h7v6h-7zM6 9v9h8M10 6h8v9",
  "M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22",
  "M4 7h9M17 7h3M4 17h3M11 17h9M13 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M7 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  "M5 6h14v14H5zM12 2v4M9 10v3m6-3v3M2 9v8m20-8v8",
  "M2 12h5l3-8 4 16 3-8h5",
  "M10 3 8 21M16 3l-2 18M4 8.5h17M3 15.5h17",
  "M3 4h18v12H3zM8 20h8M12 16v4",
  "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v2",
  "m12 3 8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9",
  "M5 4h14v16H5zM9 9l1.5 1.5L13 8M9 15l1.5 1.5L13 14M15.5 10h1M15.5 16h1",
  "M4 6h2M4 12h2M4 18h2M10 6h10M10 12h10M10 18h10",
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
/** The agent of Assistant can be missing or signed out where the project runs. */
function assistantHelp(
  snapshot: Snapshot,
  project: Snapshot["projects"][number] | undefined,
) {
  const computer = computerOf(snapshot, project);
  const provider = providerOf(
    snapshot.assistantAgent?.[0] ?? snapshot.defaultAgent?.[0],
  );
  return (
    computer &&
    isOnline(snapshot, computer.id) &&
    agentLacks(computer, provider, project) && (
      <AgentAccount provider={provider} computer={computer} project={project} />
    )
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
/** The page a run was opened from, and how many steps back in the browser's
 *  history it is. That history keeps it, so it also holds after a reload. */
type Origin = { page: number; back: number };
function savedOrigin(): Origin | undefined {
  const at = history.state?.origin;
  return names[at?.page] && at.back > 0 ? at : undefined;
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
  // Good news and progress. It stays until it is closed.
  const [told, tell] = useState("");
  const session = useWorkspace(expired, restart, setError);
  const {
    snapshot,
    latest,
    signed,
    connected,
    online,
    refresh,
    listed,
    older,
    signOut,
    signal,
  } = session;
  useAttention(snapshot);
  const { current, select: selectRun } = useSelectedRun(session, setError);
  const [requestId, setRequestId] = useState<number>();
  const request = snapshot?.requests?.find((r) => r.id === requestId);
  // One of the two is open at a time.
  const select = (id?: number, repo?: string) => {
    setRequestId(undefined);
    selectRun(id, repo);
  };
  const [page, setPage] = useState(0);
  const [taskId, setTaskId] = useState<number>();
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
  const [slackOnly, setSlackOnly] = useState(false);
  const startKeys = useRef<Record<string, string>>({});
  const [code, setCode] = useState("");
  const [discuss, setDiscuss] = useState(false);
  // What a button of the page says to Assistant for the person.
  const [asking, setAsking] = useState<string>();
  // Whoever starts a test from here follows it on the workflow map.
  const [stay, setStay] = useState(false);
  // Someone went on into the whole app. Its menu does not go away again.
  const [entered, enter] = useState(false);
  const [keepAssistant, setKeepAssistant] = useState(false);
  const [assistantTarget, setAssistantTarget] = useState(WORKSPACE);
  const [chosen, setFocus] = useState<Selection>();
  // The run whose page is open is what a question there is about, until
  // someone takes it off the line.
  const [cleared, setCleared] = useState<number>();
  useEffect(() => setCleared(undefined), [current?.id]);
  const followed = useRef(WORKSPACE);
  const [proposal, setProposal] = useState<AssistantPlan>();
  const [assistantWorks, setAssistantWorks] = useState<"answer" | "repair">();
  const [halting, setHalting] = useState(false);
  const [readRepairs, readRepair] = useReadRepairs();
  const [runtimePlace, setRuntimePlace] = useState<HTMLElement | null>(null);
  const [compare, setCompare] = useState(false);
  const [origin, setOrigin] = useState<Origin>();
  // The place on that page, to continue there afterwards.
  const opener = useRef<{ page: number; el: Element | null; y: number }>(
    undefined,
  );
  const leaving = useRef(false);
  // While an answer is handled that came after the person went on. It may
  // change what is known, but it does not take them to another page.
  const late = useRef(false);
  const slackReady =
    ["MERGEYARD_SLACK_APP_TOKEN", "MERGEYARD_SLACK_BOT_TOKEN"].every((key) =>
      snapshot?.connections?.some((c) => c.key === key && c.configured),
    ) &&
    (snapshot?.slack?.[0]?.state === "Connected" || !!snapshot?.links?.length);
  const workflowProject =
    page === 4 && snapshot?.me.role === "admin"
      ? snapshot.projects.find((p) => p.repo === filter)
      : undefined;
  const assistantRepo = workflowProject?.repo ?? assistantTarget;
  // Someone may delete the project that is open here, or the one that Assistant
  // is about. One that was just added can still be missing in the list.
  const known = useRef<string[]>([]);
  useEffect(() => {
    if (!snapshot) return;
    const now = snapshot.projects.map((p) => p.repo);
    const gone = known.current.filter((repo) => !now.includes(repo));
    known.current = now;
    if (gone.includes(assistantTarget)) setAssistantTarget(WORKSPACE);
    if (!gone.includes(current?.repo ?? filter)) return;
    // A page of the server only loses its choice.
    if ([0, 1, 2, 4, 6, 12, TASKS].includes(page))
      location.replace(pageHash(0));
    else setFilter("");
  }, [snapshot?.projects]);
  useEffect(() => {
    if (!signed || snapshot?.me.role !== "admin") {
      setAssistantTarget(WORKSPACE);
      setFocus(undefined);
      followed.current = WORKSPACE;
      setDiscuss(false);
      return;
    }
    if (workflowProject) {
      setAssistantTarget(workflowProject.repo);
      if (workflowProject.introducing) setDiscuss(true);
    }
  }, [workflowProject?.repo, signed, snapshot?.me.device]);
  useEffect(() => {
    setFocus((last) => (last?.repo === assistantRepo ? last : undefined));
    setProposal(undefined);
  }, [assistantRepo, snapshot?.me.device]);
  // The line follows the project of the page. A choice of someone stays until
  // they go to another project, and so does everything that is not finished:
  // another scope ends the conversation of this one.
  const here = current?.repo ?? request?.repo ?? (filter || WORKSPACE);
  useEffect(() => {
    if (snapshot?.me.role !== "admin" || followed.current === here) return;
    if (discuss || proposal || keepAssistant) return;
    followed.current = here;
    setAssistantTarget(here);
  }, [snapshot?.me.role, here, discuss, proposal, keepAssistant]);
  /** Problems of the server itself belong to no project. */
  const ownerOf = (repo: string) =>
    snapshot?.projects.some((p) => p.repo === repo) ? repo : WORKSPACE;
  const viewed = useMemo<Selection | undefined>(
    () =>
      current && !proposal && cleared !== current.id
        ? {
            repo: current.repo,
            run: current.id,
            name:
              current.label ||
              subject(current.number, current.source) ||
              current.state,
            seen: true,
          }
        : undefined,
    [
      current?.repo,
      current?.id,
      current?.label,
      current?.number,
      current?.state,
      proposal,
      cleared,
    ],
  );
  // A choice counts where it was made and on the page that it opened.
  const picked = !chosen
    ? undefined
    : "problem" in chosen
      ? snapshot?.problems.find(
          (p) =>
            p.code === chosen.problem &&
            !p.dismissed &&
            ownerOf(p.repo) === chosen.repo,
        )
      : undefined;
  const holds =
    !!chosen &&
    (current
      ? ("run" in chosen && chosen.run === current.id) ||
        (!!picked && picked.run === current.id)
      : "problem" in chosen
        ? !!picked && (request ? picked.request === request.id : page === 1)
        : !("agent" in chosen) ||
          (page === 7 &&
            !!snapshot?.agents?.some((a) => a.name === chosen.agent)));
  const focus = holds ? chosen : current ? viewed : undefined;
  useEffect(() => {
    if (page !== 4)
      setFocus((last) => (last?.seen && "step" in last ? undefined : last));
  }, [page]);
  function pickStep(version: number, step?: Step, trigger?: string) {
    // The conversation would cover the details below the map on a narrow screen.
    if (step && matchMedia("(max-width: 900px)").matches) setDiscuss(false);
    setFocus((last) =>
      step
        ? {
            repo: assistantRepo,
            step: step.id,
            version,
            name: step.name,
            trigger,
            seen: true,
          }
        : last?.seen && "step" in last
          ? undefined
          : last,
    );
  }
  function pickProblem(problem: Problem | undefined, name: string) {
    if (!problem) return setFocus(undefined);
    const repo = ownerOf(problem.repo);
    // What is not finished in another scope would end with a change of scope.
    if (repo !== assistantRepo && keepAssistant) return;
    setAssistantTarget(repo);
    setCleared(undefined);
    setFocus({
      repo,
      problem: problem.code,
      of: problem.run,
      request: problem.request,
      name,
      seen: true,
    });
  }
  const draft =
    proposal?.repo === assistantRepo &&
    (page !== 4 || workflowProject || (!filter && assistantRepo === WORKSPACE))
      ? workflowDraft(proposal)
      : undefined;
  useEffect(() => {
    setCompare(false);
    if (draft)
      setFocus((previous) => {
        if (!previous || !("step" in previous)) return previous;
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
  const { shared, modal, content, applyAssistant } = useLibrary(
    send,
    busy,
    error,
    signed,
    snapshot?.agents ?? [],
    (repo) => (snapshot ? runsOn(snapshot, repo) : ""),
    assistantRepo,
  );
  async function send(
    path: string,
    body: unknown,
    done: (value: any) => void,
    conflict?: (reason: string) => void,
    failed?: (reason: string) => void,
  ) {
    if (busy) return;
    wait(true);
    setError("");
    const from = location.hash;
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
          path.endsWith("/decision") && res.status === 502
            ? "Could not read the full Slack conversation. Check bot identity and history permissions."
            : path === "slack/contacts"
              ? "Check the GitHub username, the Slack account and existing links. Each GitHub account can be linked once."
              : res.status === 409
                ? ["profiles", "agents"].includes(path)
                  ? "Check for name conflicts, linked steps, changed permissions or a newer version."
                  : path === "policy"
                    ? "Save a workflow before enabling automation."
                    : path.endsWith("/decision")
                      ? "Check that the automation of the project is still active."
                      : "This request has changed. Check its current status."
                : "Could not save this request. Check the details and try again.",
        );
      const value = res.status === 204 ? null : await res.json();
      if (signal.aborted) return;
      if (path === "logout" || path === "pair") session.changedSession();
      late.current = location.hash !== from;
      try {
        done(value);
      } finally {
        late.current = false;
      }
      if (signal.aborted) return;
      await refresh();
    } catch (e) {
      if (signal.aborted) return;
      if (!received && path === "changes/apply" && conflict) {
        conflict(
          "Could not confirm the change. Check the current version before trying again.",
        );
        void refresh().catch(() => online(false));
      } else (failed ?? setError)((e as Error).message);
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
      const snapshot = latest.current;
      if (!snapshot) return;
      // MergeYard opens with the workflow of the project that was chosen last.
      // Whoever only watches has no such page and starts with its runs.
      const last = lastProject(snapshot.projects);
      const admin = snapshot.me.role === "admin";
      // The setup of the first project goes on where it was left.
      const unfinished =
        admin &&
        snapshot.projects.length === 1 &&
        snapshot.projects[0].introducing;
      if (last && !location.hash.replace(/^#\/?/, ""))
        history.replaceState(
          history.state,
          "",
          pageHash(unfinished ? 2 : admin ? 4 : 0, last),
        );
      const r = route(location.hash);
      const allowed = admin || watching.includes(r.page);
      const project =
        r.repo && snapshot.projects.find((p) => p.repo === r.repo)?.repo;
      const workspace = r.page === 4 && r.repo === WORKSPACE;
      const missing =
        r.unresolved ||
        (!!r.repo && !project && !workspace) ||
        (!!r.request && !snapshot.requests?.some((q) => q.id === r.request));
      setError(
        !allowed
          ? "Administrator access required."
          : missing
            ? missingLink
            : "",
      );
      tell("");
      // Setup, Settings and Runtime show nothing without their project.
      const shown =
        allowed && !(missing && [2, 6, 12].includes(r.page)) ? r.page : 0;
      setPage(shown);
      setTaskId(missing || !allowed ? undefined : r.task);
      setSlackOnly(!!r.slack);
      setOrigin(savedOrigin());
      leaving.current = false;
      const place = opener.current;
      if (place && !r.run && !r.request) {
        opener.current = undefined;
        if (place.page === r.page)
          requestAnimationFrame(() => {
            if (place.y) window.scrollTo(0, place.y);
            // The page may have been drawn again, with the same links.
            const href = place.el?.getAttribute("href");
            const el = place.el?.isConnected
              ? place.el
              : href &&
                document.querySelector(`.body a[href="${CSS.escape(href)}"]`);
            if (el instanceof HTMLElement) el.focus({ preventScroll: true });
          });
      }
      select(!missing && allowed ? r.run : undefined, r.repo);
      setRequestId(missing ? undefined : r.request);
      setFilter(
        [4, 6, 12].includes(shown) && !workspace
          ? (r.repo ?? last)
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
  useEffect(() => {
    // A run opened from the list of all projects does not choose its project.
    const at = route(location.hash);
    if (filter && !at.run && !at.request) rememberProject(filter);
  }, [filter, page, current?.id, requestId]);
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
                Enter a one-time code from <code>mergeyard pair</code>
                {ownLinux ? ", or run " : "."}
                {ownLinux && (
                  <>
                    <code>mergeyard open</code> to sign in without one.
                  </>
                )}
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
              <CompanyButton
                busy={busy}
                start={() =>
                  send("sso/start", {}, ({ url }) => location.assign(url))
                }
              />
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
  const laneFor = (repo: string) =>
    requestLane({
      repo,
      place: runsOn(snapshot, repo),
      links: snapshot.links,
      requests: snapshot.requests,
      names: snapshot.names,
      connected: snapshot.slack?.[0]?.state === "Connected",
      ready: isOnline(
        snapshot,
        computerOf(
          snapshot,
          projects.find((p) => p.repo === repo),
        )?.id ?? "",
      ),
      open: () => go(0, repo, { slack: true }),
      settings: () => go(9),
    });
  // Those whose pull requests an agent can look at.
  const reviewed = projects.filter((p) =>
    filter ? p.repo === filter && !p.source : !p.source,
  );
  const admin = snapshot.me.role === "admin";
  const everybody: Known = {
    developers: snapshot.developers,
    contacts: snapshot.contacts,
    names: snapshot.names,
    team: snapshot.slack?.[0]?.team,
  };
  function showFlow(project: string, replace = false) {
    if (late.current) return;
    const workspace = project === WORKSPACE;
    opener.current = undefined;
    setFilter(workspace ? "" : project);
    setError("");
    setInvite("");
    select(undefined);
    setPage(4);
    history[replace ? "replaceState" : "pushState"](
      null,
      "",
      workspace
        ? "#/workflow?project=" + encodeURIComponent(WORKSPACE)
        : "#/projects/" + encodeURIComponent(project) + "/workflow",
    );
  }
  const last = lastProject(projects);
  const go = (
    n: number,
    // The wizard for another project has none itself.
    project = filter || (page === 2 ? last : ""),
    { replace = false, slack = false } = {},
  ) => {
    if (late.current) return;
    if (n === 4 && draft) return showFlow(assistantRepo);
    if (n === 4 && projects.length)
      return showFlow(projects.find((p) => p.repo === project)?.repo ?? last);
    const scope = projects.some((p) => p.repo === project)
      ? project
      : n === 6 || n === 12
        ? last
        : "";
    setInvite("");
    setFilter(scope);
    opener.current = undefined;
    history[replace ? "replaceState" : "pushState"](
      null,
      "",
      pageHash(n, scope, slack),
    );
    setPage(n);
    setTaskId(undefined);
    setSlackOnly(slack);
    select(undefined);
    setError("");
  };
  // With a single project there is nothing to choose.
  const openProject =
    projects.find((p) => p.repo === filter) ??
    (projects.length === 1 ? projects[0] : undefined);
  // The first project starts in the wizard, as does every later one.
  const settingUp =
    admin &&
    (page === 2 || (!projects.length && [0, 6, 12, TASKS].includes(page)));
  const addProject = () => go(2, "");
  // Until the first project has a workflow, the window shows only its setup and
  // the conversation with the agent. The menu comes with the workflow, or as
  // soon as someone wants to go on without them.
  const first = projects.length === 1 ? projects[0] : undefined;
  const alone =
    admin &&
    !entered &&
    !current &&
    !request &&
    (first
      ? !!first.introducing && (settingUp || !!workflowProject)
      : !projects.length && settingUp);
  const talking = alone && !!workflowProject && !draft;
  // The line to write in is on every page, once there is more than the setup.
  const docked = page === 4 || !alone;
  // Assistant suggests how the jobs of the open project run, or asks to repair
  // the computer for that.
  const runtimePlan =
    !!openProject &&
    assistantRepo === openProject.repo &&
    !assistantWorks &&
    setsRuntime(proposal);
  const runtimeWaits =
    runtimePlan || !!testPlan(openProject, computerOf(snapshot, openProject));
  function leaveSetup() {
    enter(true);
    setDiscuss(false);
    if (first)
      void fetch("/api/v1/projects/leave-introduction", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo: first.repo }),
        signal,
      })
        .then(refresh)
        .catch(() => signal.aborted || online(false));
  }
  function chooseScope(target: string) {
    setError("");
    setAssistantTarget(target);
    if (page === 4) {
      if (target === WORKSPACE && projects.length) go(0, "");
      else if (target !== WORKSPACE) showFlow(target);
    }
    setDiscuss(true);
  }
  function start(project = "", pr = "", step?: typeof testStep, here = false) {
    setStay(here);
    setTestStep(step);
    setTask(undefined);
    setRepo(project);
    setNumber(pr);
    setKey(crypto.randomUUID());
    open(true);
    setError("");
  }
  function chooseRepo(name: string) {
    // The number belongs to the pull request of another project.
    if (repo) setNumber("");
    setRepo(name);
  }
  function retryStep(row: BoundStep, here = false) {
    if (!row.step || !row.version) return;
    start(
      row.repo,
      row.number > 0 ? String(row.number) : "",
      {
        step: row.step,
        version: row.version,
        name: row.label || row.step,
        read: row.stepType === "read",
        write: row.stepType === "write",
        approve:
          row.stepType === "read" ||
          row.stepType === "write" ||
          row.stepType === "command",
        custom: row.stepType === "command",
      },
      here,
    );
  }
  const list = runs.filter((r) => !filter || r.repo === filter);
  const asked = (snapshot?.requests ?? []).filter(
    (r) => !filter || r.repo === filter,
  );
  // A run has a page of its own. It remembers where it was opened from;
  // moving along a workflow chain keeps that first place.
  function visit(hash: string) {
    const inside = current || request;
    const next = inside
      ? origin && { ...origin, back: origin.back + 1 }
      : { page, back: 1 };
    if (!inside)
      opener.current = { page, el: document.activeElement, y: window.scrollY };
    setOrigin(next);
    history.pushState(next && { origin: next }, "", hash);
  }
  function openRequest(id: number) {
    visit(requestHash(id));
    setPage(0);
    setError("");
    select(undefined);
    setRequestId(id);
  }
  function openRun(id: number, expectedRepo?: string) {
    if (late.current) return;
    visit(runHash(id, expectedRepo));
    if (expectedRepo) setFilter(expectedRepo);
    setPage(0);
    setError("");
    select(id, expectedRepo);
  }
  // The address opens it, and the chosen project stays.
  const openTask = (id: number) => {
    if (!late.current) location.hash = taskHash(id, filter);
  };
  // Work that was just started opens on its run page, with Runs behind it.
  function showRun(id: number, project: string) {
    if (late.current) return;
    go(0, "");
    const next = { page: 0, back: 1 };
    setOrigin(next);
    history.pushState({ origin: next }, "", runHash(id));
    select(id, project);
  }
  // It goes back in the browser's history, so that Back does not lead to the
  // run again. A browser keeps only so many steps.
  function closeRun() {
    if (leaving.current) return;
    if (!origin || origin.back >= history.length)
      return go(origin?.page ?? 0, filter, { replace: true });
    leaving.current = true;
    history.go(-origin.back);
  }
  async function acceptResults(
    held: { id: number; sha: string | null }[],
    always = false,
    report: (reason: string) => void = setError,
  ) {
    if (busy) return;
    wait(true);
    setError("");
    const failed: number[] = [];
    // The review is gone once its own result is accepted.
    let own = false;
    const tell = (reason: string) => (own ? setError : report)(reason);
    try {
      for (const run of held) {
        const res = await fetch("/api/v1/runs/" + run.id + "/accept-trial", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sha: run.sha, always }),
          signal,
        });
        if (res.status === 401) {
          signOut();
          return;
        }
        if (!res.ok) failed.push(run.id);
        else if (run === held[0]) own = true;
      }
      if (failed.length)
        tell(
          "Could not accept run " +
            failed.map((id) => "#" + id).join(", ") +
            ". Check the latest run details for changes to the PR, permissions or recipient.",
        );
    } catch {
      tell(
        "Connection lost during approval. Review the latest status of each run before trying again.",
      );
    } finally {
      wait(false);
      await refresh().catch(() => online(false));
    }
  }
  // The channel's agent does the first step of a Slack request.
  const defineStep = (repo: string) => {
    try {
      const graph = JSON.parse(
        projects.find((p) => p.repo === repo)?.graph ?? "{}",
      );
      const step = graph.steps?.find(
        (s: { id?: string }) => s?.id === requestEntry(graph),
      );
      if (step?.name) return String(step.name);
    } catch {}
    return "Define";
  };
  const asks =
    current && current.number < 0
      ? snapshot.requests?.find((r) => r.id === -current.number)
      : undefined;
  function discussRun(run: Run) {
    setAssistantTarget(run.repo);
    setFocus({
      repo: run.repo,
      run: run.id,
      name: run.label || subject(run.number, run.source) || run.state,
    });
    setDiscuss(true);
  }
  const retryRequest = (id: number, revision: number, resend = false) =>
    send("slack/requests/" + id + "/retry", { revision, resend }, () => {});
  const opened = titles[origin?.page ?? 0];
  // Problems and requests outside the chosen project stay one click away.
  // Server-wide problems belong to no project and are always listed.
  const inScope = (row: { repo: string }) =>
    !filter ||
    row.repo === filter ||
    !projects.some((p) => p.repo === row.repo);
  const elsewhere = (rows: { repo: string }[]) => {
    const count = rows.filter((row) => !inScope(row)).length;
    return (
      count > 0 && (
        <div className="bar">
          <small>{count} in other projects</small>
          <button onClick={() => go(page, "", { slack: slackOnly })}>
            Show all projects
          </button>
        </div>
      )
    );
  };
  followDefault(snapshot.defaultAgent?.[0]);
  const waiting = waitsFor(snapshot);
  const shownProblems = waiting.problems.filter(inScope);
  const attention = waiting.answers.filter(inScope).length;
  const needed = attention + shownProblems.length;
  const stopped = shownProblems.filter((p) => !suggests(p));
  const suggested = shownProblems.filter(suggests);
  // The first group needs no title while nothing else is listed above it.
  const problemGroups = (
    [
      ["Stopped or needs a setting", stopped, attention > 0],
      ["Suggestions from Assistant", suggested, true],
    ] as const
  ).filter(([, problems]) => problems.length > 0);
  const skipped = (snapshot.skipped ?? []).filter(
    (p) => !filter || p.repo === filter,
  );
  function startSkipped({ repo, number }: Skipped, version: number) {
    // The server starts one key once, also when its answer got lost.
    const id = [repo, number, version].join(" ");
    const key = (startKeys.current[id] ??= crypto.randomUUID());
    void send("workflow-trials", { repo, number, version, key }, () => {
      delete startKeys.current[id];
    });
  }
  const scheduled = (r: Run) => r.source?.kind === "schedule";
  const runTable = {
    projects,
    current: current?.id,
    open: openRun,
    requests: asked,
    links: snapshot.links,
    names: snapshot.names,
    problems,
    openRequest,
    admin,
    listed,
    full:
      runs.filter((r) => !scheduled(r)).length >= listed ||
      [
        ...new Set(
          runs.filter(scheduled).map((r) => r.repo + ":" + r.source!.triggerId),
        ),
      ].some(
        (key) =>
          new Set(
            runs
              .filter(
                (r) =>
                  r.source?.kind === "schedule" &&
                  r.repo + ":" + r.source.triggerId === key,
              )
              .map((r) => r.number),
          ).size >=
          listed / 10,
      ),
  };
  function chooseProject(repo: string) {
    if (page === 4 && repo) return showFlow(repo);
    // The pages of the server do not change with it, so it leads to its runs.
    const stays = watching.includes(page) || ([6, 12].includes(page) && repo);
    go(stays ? page : 0, repo, { slack: slackOnly });
  }
  const dialog = task
    ? task.step
      ? "Ask about " + task.name
      : "Ask an agent"
    : testStep
      ? "Test " + testStep.name
      : "Test a review";
  const taskOpen =
    page === TASKS && taskId !== undefined && !current && !request;
  const alerts = (
    <>
      {admin && snapshot.server?.degraded && (
        <div className="bar" role="alert">
          Background work is interrupted.
          {page !== 1 && (
            <button onClick={() => go(1)}>Show what stopped</button>
          )}
          {page !== 8 && <button onClick={() => go(8)}>Check health</button>}
        </div>
      )}
      {admin && snapshot.server?.draining && (
        <div className="bar" role="status">
          Finishing active jobs. Reopen MergeYard after shutdown.
        </div>
      )}
      {told && (
        <div className="bar" role="status">
          {told}
          <button onClick={() => tell("")}>Close</button>
        </div>
      )}
      {!show && note}
    </>
  );
  return (
    <div
      className={
        "layout" + (alone ? " alone" : "") + (talking ? " talking" : "")
      }
    >
      {admin && modal}
      {alone ? (
        <div className="aloneTop">
          <div className={"aloneBar" + (workflowProject ? "" : " setupBar")}>
            <Brand />
            {!workflowProject && (
              <button
                onClick={() => {
                  leaveSetup();
                  if (first) go(6, first.repo);
                }}
              >
                Skip for now
              </button>
            )}
          </div>
          {talking && alerts}
        </div>
      ) : (
        <Sidebar
          pages={titles}
          shows={(n) =>
            !admin
              ? watching.includes(n)
              : ![6, 12].includes(n) || !!projects.length
          }
          page={page}
          go={go}
          icon={(i) => <Icon n={i >= 3 ? i + 3 : i} />}
          counts={{
            1: needed,
            8:
              admin &&
              snapshot.server?.free != null &&
              snapshot.server.free < 10 * 1024
                ? 1
                : 0,
            12: admin ? feedsNeeding(openProject) || (runtimeWaits ? 1 : 0) : 0,
          }}
          needs={{
            8: "Low disk",
            12: feedsNeeding(openProject) ? "Needs token" : "Suggestion",
          }}
          work={[
            [
              list.filter((r) => live.includes(r.state)).length +
                asked.filter(
                  (r) =>
                    requestText(r, snapshot.links ?? [], problems) ===
                    "Working",
                ).length,
              "active",
            ],
            [list.filter((r) => r.state === "Queued").length, "queued"],
          ]}
          draft={!!draft}
          assistant={assistantWorks ? () => setDiscuss(true) : undefined}
          switcher={
            projects.length > 0 && (
              <ProjectSwitcher
                projects={projects.map((p) => glance(snapshot, p))}
                value={openProject?.repo ?? filter}
                choose={chooseProject}
                add={admin ? addProject : undefined}
              />
            )
          }
          connected={connected}
          build={snapshot.server?.build}
          update={snapshot.server?.update}
          unreachable={admin ? snapshot.server?.unreachable : null}
          install={
            admin ? (build) => send("update", { build }, () => {}) : undefined
          }
          signOut={() => send("logout", {}, signOut)}
        />
      )}
      {current && (
        <RunPage
          run={current}
          runs={runs}
          projects={projects}
          admin={admin}
          busy={busy}
          from={opened}
          back={closeRun}
          alerts={alerts}
          open={openRun}
          first={
            asks && {
              request: asks.id,
              label: defineStep(asks.repo),
              state: requestText(asks, snapshot.links ?? [], problems),
              mark: marks[
                stage(
                  asks,
                  snapshot.links?.find(
                    (l) => l.team === asks.team && l.channel === asks.channel,
                  ),
                )[2]
              ],
              open: () => openRequest(asks.id),
            }
          }
          openTask={openTask}
          discuss={admin ? () => discussRun(current) : undefined}
          prepare={
            admin
              ? (id) => {
                  discussRun(current);
                  setAsking(preparing(id));
                }
              : undefined
          }
          prepared={proposal?.runs}
          openAdvice={problems.find(
            (p) =>
              p.repo === current.repo && p.code === "advice-" + current.step,
          )}
          send={send}
          start={start}
          retryStep={retryStep}
          accept={acceptResults}
          fail={setError}
        />
      )}
      {request && (
        <RequestPage
          request={request}
          links={snapshot.links}
          names={snapshot.names}
          problems={problems}
          runs={runs}
          step={defineStep(request.repo)}
          busy={busy}
          from={opened}
          back={closeRun}
          alerts={alerts}
          openRun={openRun}
          openTask={openTask}
          retry={retryRequest}
        />
      )}
      {taskOpen && (
        <TaskPage
          key={taskId}
          id={taskId}
          admin={admin}
          known={everybody}
          busy={busy}
          send={send}
          back={() => go(TASKS)}
          alerts={alerts}
          openRun={openRun}
          openRequest={openRequest}
          cursor={snapshot.cursor}
          signedOut={signOut}
          names={snapshot.names}
        />
      )}
      <section
        className="body"
        hidden={!!current || !!request || taskOpen || talking}
      >
        {!alone && (
          <Toolbar
            scope={
              !settingUp && [0, 1, 4, 6, 12, TASKS].includes(page)
                ? openProject
                  ? openProject.name || openProject.repo.split("/").pop()
                  : projects.length && page !== 4
                    ? "All projects"
                    : undefined
                : undefined
            }
            title={settingUp ? "Project setup" : titles[page]}
          >
            {page === 0 && admin && reviewed.length > 0 && !settingUp && (
              <>
                <button
                  title="Ask a question about a pull request. Nothing is published."
                  onClick={() => {
                    start(filter || reviewed[0].repo);
                    setTask({});
                  }}
                >
                  Ask an agent
                </button>
                <button
                  className="primary"
                  title="Review a pull request without posting to GitHub"
                  onClick={() => start(filter)}
                >
                  <Icon n={2} />
                  Test a review
                </button>
              </>
            )}
          </Toolbar>
        )}
        {!current && !request && !taskOpen && alerts}
        {settingUp && (
          <SetupWizard
            key={filter || "new"}
            snapshot={snapshot}
            repo={filter || undefined}
            busy={busy}
            send={send}
            refresh={refresh}
            signedOut={signOut}
            created={(repo) => {
              if (late.current) return;
              // The address keeps the project, so a reload continues here.
              history.replaceState(null, "", pageHash(2, repo));
              setPage(2);
              setFilter(repo);
            }}
            cancel={projects.length ? () => go(0) : undefined}
            open={(repo) => {
              if (alone) leaveSetup();
              go(6, repo);
            }}
            showFlow={(repo) => showFlow(repo, true)}
          />
        )}
        {page === TASKS && !taskOpen && !settingUp && (
          <Tasks
            key={filter}
            repo={filter}
            admin={admin}
            open={openTask}
            openRequest={openRequest}
            cursor={snapshot.cursor}
            signedOut={signOut}
            names={snapshot.names}
          />
        )}
        {page === 0 && !settingUp && (
          <>
            {elsewhere(slackOnly ? (snapshot.requests ?? []) : waiting.answers)}
            {!list.length &&
              !asked.length &&
              !skipped.length &&
              runs.length < listed && (
                <Empty
                  icon={<Icon n={0} />}
                  title={filter ? "No runs for " + filter : "No runs yet"}
                >
                  {admin && reviewed.length > 0
                    ? "Test a review of a pull request. Nothing is posted to GitHub."
                    : "Runs will appear here when the team starts work."}
                </Empty>
              )}
            {(runs.length >= listed ||
              list.length + asked.length + skipped.length > 0) && (
              <RunList
                key={filter}
                {...runTable}
                runs={list}
                skipped={skipped}
                startSkipped={startSkipped}
                busy={busy}
                slackOnly={slackOnly}
                narrow={(slack) => {
                  setSlackOnly(slack);
                  history.replaceState(null, "", pageHash(0, filter, slack));
                }}
                older={
                  older &&
                  (() => {
                    older().catch(() =>
                      setError("Could not load older runs. Try again."),
                    );
                  })
                }
                tools={admin && <NotifyButton />}
              />
            )}
          </>
        )}
        {page === 1 && elsewhere([...waiting.answers, ...waiting.problems])}
        {page === 1 && attention > 0 && (
          <RunList {...runTable} runs={runs.filter(inScope)} answersOnly />
        )}
        {page === 1 &&
          problemGroups.map(([title, problems, named]) => (
            <Fragment key={title}>
              {named && (
                <h4 className="problemsHead">
                  {title} <b>{problems.length}</b>
                </h4>
              )}
              <Problems
                problems={problems}
                projects={projects}
                requests={snapshot.requests}
                names={snapshot.names}
                searches={snapshot.searches}
                team={snapshot.slack?.[0]?.team}
                several={(snapshot.computers?.length ?? 0) > 1}
                admin={admin}
                busy={busy}
                send={send}
                openRun={openRun}
                openRequest={openRequest}
                retryRequest={retryRequest}
                retryStep={retryStep}
                start={start}
                runtime={(repo) => go(12, repo)}
                computers={() => go(10)}
                slack={() => go(9)}
                jira={() => go(13)}
                developers={() => go(11)}
                health={() => go(8)}
                chosen={focus?.repo === assistantRepo ? picked : undefined}
                choose={admin ? pickProblem : undefined}
              />
            </Fragment>
          ))}
        {page === 1 && admin && (
          <MutedSteps
            problems={problems.filter(inScope)}
            busy={busy}
            send={send}
          />
        )}
        {page === 1 && !needed && (
          <Empty
            icon={<Icon n={1} />}
            title={
              filter ? "Nothing needs you in " + filter : "Nothing needs you"
            }
          >
            Work that waits for your answer, stopped or needs a setting appears
            here with a next step.
          </Empty>
        )}
        {page === 6 && admin && openProject && (
          <ProjectDetail
            key={openProject.repo}
            project={openProject}
            snapshot={snapshot}
            busy={busy}
            send={send}
            showRuns={() => go(0, openProject.repo)}
            showProblems={() => go(1, openProject.repo)}
            showFlow={showFlow}
          />
        )}
        {page === 12 && admin && openProject && (
          <ProjectRuntime
            key={openProject.repo}
            project={openProject}
            snapshot={snapshot}
            busy={busy}
            send={send}
            showComputers={() => go(10)}
            assistant={
              assistantRepo !== openProject.repo
                ? undefined
                : assistantWorks
                  ? "working"
                  : proposal
                    ? "suggests"
                    : undefined
            }
            suggestion={runtimePlan ? setRuntimePlace : undefined}
            stop={
              assistantWorks === "answer" ? () => setHalting(true) : undefined
            }
            assist={(message) => {
              setAssistantTarget(openProject.repo);
              setDiscuss(true);
              if (message) setAsking(message);
            }}
          />
        )}
        {page === 7 && admin && (
          <>
            <DefaultAgentBar
              saved={snapshot.defaultAgent?.[0]}
              computers={snapshot.computers}
              busy={busy}
              send={send}
            />
            <Agents
              fallback={snapshot.defaultAgent?.[0]}
              computers={snapshot.computers}
              agents={snapshot.agents ?? []}
              slack={slackReady}
              runs={runs}
              projects={projects}
              busy={busy}
              send={shared}
              chosen={
                focus && "agent" in focus && focus.repo === assistantRepo
                  ? focus.agent
                  : undefined
              }
              choose={(name) =>
                setFocus(
                  name
                    ? { repo: assistantRepo, agent: name, name, seen: true }
                    : undefined,
                )
              }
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
                    Some workers or the database are unavailable. Check Needs
                    attention and the server logs before restarting MergeYard.
                  </p>
                )}
                <h3>Computers</h3>
                <p>
                  {snapshot.server.online.length} of{" "}
                  {snapshot.computers?.length ?? 0} connected ·{" "}
                  {snapshot.server.slots} jobs running
                </p>
                <small>
                  {snapshot.server.free === null
                    ? "Measuring disk space of the server"
                    : (snapshot.server.free / 1024).toFixed(1) +
                      " GiB disk free on the server"}
                </small>
              </div>
              <button onClick={() => go(10)}>View computers</button>
              <button
                disabled={busy || snapshot.server.draining}
                onClick={() => {
                  if (
                    confirm(
                      "Stop after active jobs finish? PR monitoring and Slack will pause until you restart the server. Queued work will resume then.",
                    )
                  )
                    send("drain", {}, () => {});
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
              <button onClick={() => go(1)}>Needs attention ({needed})</button>
            </article>
            <article>
              <div>
                {projects
                  .filter((p) => !p.source)
                  .map((p) => (
                    <p key={p.repo}>
                      {p.repo} · Last GitHub sync{" "}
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
              <button onClick={() => go(9)}>Open Slack</button>
            </article>
          </>
        )}
        {page === 9 && admin && (
          <SlackSettings
            connections={snapshot.connections ?? []}
            checks={snapshot.connectionChecks ?? {}}
            slack={snapshot.slack?.[0]}
            links={snapshot.links ?? []}
            names={snapshot.names}
            projects={projects}
            busy={busy}
            send={send}
            refresh={refresh}
            signedOut={signOut}
          />
        )}
        {page === 13 && admin && (
          <JiraSettings
            connections={snapshot.connections ?? []}
            checks={snapshot.connectionChecks ?? {}}
            projects={projects}
            open={(repo) => go(4, repo)}
            refresh={refresh}
            signedOut={signOut}
          />
        )}
        {page === 11 && admin && (
          <Developers
            developers={snapshot.developers ?? []}
            only={!!snapshot.chosenDevelopers?.length}
            skipped={snapshot.skipped ?? []}
            contacts={snapshot.contacts ?? []}
            searches={snapshot.searches ?? []}
            helpers={snapshot.helpers ?? []}
            agents={snapshot.agents ?? []}
            connections={snapshot.connections ?? []}
            checks={snapshot.connectionChecks ?? {}}
            slack={snapshot.slack?.[0]}
            names={snapshot.names}
            openRun={openRun}
            busy={busy}
            send={send}
            signedOut={signOut}
          />
        )}
        {page === 5 && admin && (
          <GitHub
            snapshot={snapshot}
            busy={busy}
            send={send}
            refresh={refresh}
            signedOut={signOut}
          />
        )}
        {page === 10 && admin && (
          <Computers snapshot={snapshot} busy={busy} send={send} />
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
                  {projects.length
                    ? "Choose it at the top of the menu, or ask Assistant to draft a new project and workflow."
                    : "Ask Assistant to draft a project and workflow, or add a project yourself."}
                </p>
                {!projects.length && (
                  <button onClick={addProject}>Add project</button>
                )}
              </div>
            )}
            {draft && (
              <>
                {workflowProject && !alone && (
                  <div className="wfCompare">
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
                  </div>
                )}
                {(!workflowProject || !compare) && (
                  <OnlyGit
                    value={
                      !!projects.find(
                        (p) => p.repo === (proposal?.target ?? assistantRepo),
                      )?.source
                    }
                  >
                    <WorkflowDraft
                      flow={draft.flow}
                      triggerInfo={workflowItem(proposal)?.impact.triggerInfo}
                      version={draft.version}
                      changes={
                        workflowItem(proposal)?.impact.projects[0]?.steps
                      }
                      saved={workflowProject?.graph}
                      repo={proposal?.target ?? assistantRepo}
                      place={runsOn(
                        snapshot,
                        proposal?.target ?? assistantRepo,
                      )}
                      sign={signOf(snapshot, proposal?.target ?? assistantRepo)}
                      branch={
                        snapshot.projects.find(
                          (p) => p.repo === (proposal?.target ?? assistantRepo),
                        )?.branch
                      }
                      finder={finderOf(snapshot.helpers, snapshot.agents)?.name}
                      slackChannels={
                        laneFor(proposal?.target ?? assistantRepo)?.channels
                      }
                      picked={(step, trigger) =>
                        pickStep(draft.version, step, trigger)
                      }
                      discuss={(step, name, trigger) =>
                        setFocus({
                          repo: assistantRepo,
                          step,
                          name,
                          version: draft.version,
                          trigger,
                        })
                      }
                    />
                  </OnlyGit>
                )}
              </>
            )}
            {workflowProject && (
              <div className="wfFill" hidden={!!draft && !compare}>
                <Workflow
                  key={workflowProject.repo}
                  project={workflowProject}
                  busy={busy}
                  runNow={(id) => {
                    const { repo, workflow: version } = workflowProject;
                    const name = [repo, "schedule", id, version].join(" ");
                    const key = (startKeys.current[name] ??=
                      crypto.randomUUID());
                    void send(
                      "schedules/" + id + "/run",
                      { repo, version, key },
                      () => {
                        delete startKeys.current[name];
                      },
                    );
                  }}
                  agents={snapshot.agents ?? []}
                  finder={finderOf(snapshot.helpers, snapshot.agents)?.name}
                  place={runsOn(snapshot, workflowProject.repo)}
                  sign={signOf(snapshot, workflowProject.repo)}
                  runs={runs.filter((r) => r.repo === workflowProject.repo)}
                  select={(id) => openRun(id, workflowProject.repo)}
                  trialStarted={(id) => {
                    openRun(id);
                    void refresh().catch(() => online(false));
                  }}
                  tryStep={(step, here) =>
                    retryStep(
                      {
                        repo: workflowProject.repo,
                        number: 0,
                        version: workflowProject.workflow,
                        step: step.id,
                        stepType: step.type,
                        label: step.name,
                      },
                      here,
                    )
                  }
                  settings={() => go(6, workflowProject.repo)}
                  library={{
                    fallback: snapshot.defaultAgent?.[0],
                    computers: snapshot.computers,
                    busy,
                    send: shared,
                  }}
                  assistantOpen={discuss}
                  picked={(step, trigger) => {
                    // The Assistant works on the draft, which may lack it.
                    if (draft?.flow.steps.every((s) => s.id !== step?.id))
                      step = undefined;
                    pickStep(
                      draft?.version ?? workflowProject.workflow,
                      step,
                      trigger,
                    );
                  }}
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
                    // A step is discussed on the line below the map, where its
                    // details stay in view.
                    if (!step) setDiscuss(true);
                  }}
                  lane={laneFor(workflowProject.repo)}
                />
              </div>
            )}
          </div>
        )}
        {page === 3 && admin && (
          <>
            <CompanySignIn snapshot={snapshot} busy={busy} send={send} />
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
            {snapshot.devices
              ?.filter((d) => !d.person)
              .map((d) => (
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
      {admin && (docked || discuss || proposal || keepAssistant) && (
        <ProjectAssistant
          key={snapshot.me.device + "-" + assistantRepo}
          repo={assistantRepo}
          targets={projects.map((p) => p.repo)}
          choose={chooseScope}
          created={(name, notice) => {
            setAssistantTarget(name);
            showFlow(name);
            setDiscuss(true);
            tell(notice ?? "");
          }}
          changed={setProposal}
          keep={setKeepAssistant}
          onWorkflow={page === 4 && !!draft && !compare}
          showDraft={(openMap) => {
            if (page !== 4 || route(location.hash).repo !== assistantRepo)
              showFlow(assistantRepo);
            setCompare(false);
            // The conversation would cover it.
            if (openMap) setDiscuss(false);
          }}
          open={discuss || talking}
          docked={docked}
          onMapPage={page === 4 && !current && !request}
          talking={talking}
          show={() => setDiscuss(true)}
          asking={asking}
          asked={() => setAsking(undefined)}
          works={setAssistantWorks}
          halting={halting}
          halted={() => setHalting(false)}
          begins={projects.some(
            (p) => p.repo === assistantRepo && p.introducing,
          )}
          alone={alone}
          leave={leaveSetup}
          tried={triedOf(projects.find((p) => p.repo === assistantRepo))}
          repairs={repairsOf(
            runs,
            assistantRepo === WORKSPACE ? undefined : assistantRepo,
            readRepairs,
          )}
          readRepair={readRepair}
          looks={looksOf(
            runs,
            waiting.problems,
            assistantRepo === WORKSPACE ? undefined : assistantRepo,
          )}
          runs={runs}
          dismiss={({ repo, code, since }) =>
            void send("problems/dismiss", { repo, code, since }, () => {})
          }
          busy={busy}
          stopOutside={(run) =>
            void send("runs/" + run.id + "/outside/stop", {}, () => {})
          }
          provide={(run, given, done, failed) =>
            void send(
              "runs/" + run.id + "/provide",
              given,
              done,
              failed,
              failed,
            )
          }
          runtime={runtimePlan ? runtimePlace : undefined}
          onRuntime={page === 12 && assistantRepo === openProject?.repo}
          helped={
            projects.find((p) => p.repo === assistantRepo)?.helped ?? undefined
          }
          curable={(() => {
            const p = projects.find((p) => p.repo === assistantRepo);
            return !!testPlan(p, computerOf(snapshot, p));
          })()}
          outside={(() => {
            const p = projects.find((p) => p.repo === assistantRepo);
            return (
              p && (
                <OutsideHelp
                  key={p.repo}
                  project={p}
                  computer={computerOf(snapshot, p)}
                  busy={busy}
                  send={send}
                />
              )
            );
          })()}
          help={assistantHelp(
            snapshot,
            projects.find((p) => p.repo === assistantRepo),
          )}
          model={
            <AssistantAgent
              own={snapshot.assistantAgent?.[0]}
              fallback={snapshot.defaultAgent?.[0]}
              computers={snapshot.computers}
              busy={busy}
              send={send}
            />
          }
          name={
            projects.find((p) => p.repo === assistantRepo)?.name ||
            assistantRepo.split("/").pop()!
          }
          focus={focus?.repo === assistantRepo ? focus : undefined}
          clear={(byHand) => {
            setFocus(undefined);
            if (byHand) setCleared(current?.id);
          }}
          expired={signOut}
          close={() => setDiscuss(false)}
          content={content}
          apply={(preview, done, cancel, conflict) => {
            setError("");
            applyAssistant(preview, done, cancel, conflict);
          }}
          applied={() => {
            setFocus(undefined);
            const saved = proposal?.groups?.[0]?.items ?? [proposal];
            if (!alone || !saved.some((i) => i?.change.kind === "workflow"))
              return;
            // The first workflow is saved, and the whole app opens around it.
            enter(true);
            setDiscuss(false);
          }}
        />
      )}
      {admin && show && (
        <div className="center modal">
          <form
            role="dialog"
            aria-label={dialog}
            onSubmit={(e) => {
              e.preventDefault();
              send(
                task ? "assignments" : testStep ? "step-trials" : "trials",
                task
                  ? {
                      repo,
                      number: task.step ? 0 : Number(number),
                      key,
                      step: task.step,
                      version: task.version,
                      question: new FormData(e.currentTarget).get("question"),
                    }
                  : {
                      repo: repo.trim(),
                      number: Number(number),
                      key,
                      step: testStep?.step,
                      version: testStep?.version,
                      approve: testStep?.approve,
                    },
                ({ id }) => {
                  open(false);
                  if (!stay) showRun(id, repo.trim());
                },
              );
            }}
          >
            <h1>{dialog}</h1>
            <span className="publishes">Publishes nothing</span>
            {task ? (
              <>
                <p>
                  {task.step
                    ? "The agent receives the saved step settings, including any commands. Remove secrets before sharing. Only you can apply changes."
                    : "The agent works in its own copy of the pull request’s code on the project’s computer. It can run commands there. Its changes are thrown away."}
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
                    onChange={(e) => chooseRepo(e.target.value)}
                  >
                    {projects
                      .filter((p) => !p.source || p.repo === repo)
                      .map((p) => (
                        <option key={p.repo}>{p.repo}</option>
                      ))}
                  </select>
                </label>
              </>
            ) : testStep ? (
              <p>
                {testStep.write
                  ? "Let the agent change its own copy of the pull request’s code on the project’s computer. It can run commands there and use the network."
                  : testStep.read
                    ? "Let the agent review its own copy of the pull request’s code on the project’s computer. It can run commands there. Previous step results are unavailable when a step is tested on its own."
                    : testStep.approve
                      ? "Run the step’s command on the pull request’s code, on the project’s computer. It can use everything that a job can reach there. Only use code you trust."
                      : "Check the selected PR using the saved step settings."}{" "}
                The workflow does not go on from here.
              </p>
            ) : (
              <p>
                The agent reviews its own copy of the pull request’s code on the
                project’s computer. The result appears only here.
              </p>
            )}
            {!task && (
              <label>
                GitHub repository
                <select
                  disabled={!!testStep}
                  autoFocus
                  required
                  value={repo}
                  onChange={(e) => chooseRepo(e.target.value)}
                >
                  <option value="">Choose a project</option>
                  {projects
                    .filter((p) => !p.source)
                    .map((p) => (
                      <option key={p.repo}>{p.repo}</option>
                    ))}
                </select>
              </label>
            )}
            {repo && !task?.step && (
              <div className="wfTrial">
                <OpenPulls
                  repo={repo}
                  busy={busy}
                  chosen={number}
                  choose={setNumber}
                />
              </div>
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
              <button disabled={busy} className="primary">
                {task ? "Ask" : "Start test"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
hints();
signIn();
createRoot(document.getElementById("root")!).render(<App />);
