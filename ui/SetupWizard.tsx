import { useEffect, useId, useRef, useState } from "react";
import type { Run, Snapshot } from "./app";
import type { PersonalAccount } from "./ModelChoice";
import { repositorySlug } from "./repository";
import { githubService } from "./GitHub";
import { ConnectionRow, serverServices } from "./ServerConnections";
import { Subscriptions } from "./Subscriptions";
import "./setup-wizard.css";

type Repository = { repo: string; private: boolean };
type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
  conflict?: (reason: string) => void,
  failed?: (reason: string) => void,
) => Promise<void>;

const steps = ["Project", "Agent account", "Virtual machine"];
const GITHUB = "MERGEYARD_GITHUB_TOKEN";
// Server credentials that let an agent work without a personal sign-in.
const AGENTS = ["MERGEYARD_ANTHROPIC_KEY", "MERGEYARD_CLAUDE_TOKEN"];

/** Adds a project: its name and repository, an agent account, then its VM. */
export function SetupWizard({
  snapshot,
  repo: saved,
  busy,
  send,
  refresh,
  signedOut,
  loaded,
  created,
  cancel,
  open,
}: {
  snapshot: Snapshot;
  /** The project once it exists. Only its VM is left to set up then. */
  repo?: string;
  busy: boolean;
  send: Send;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
  loaded: (accounts: PersonalAccount[]) => void;
  created: (repo: string) => void;
  cancel?: () => void;
  open: (repo: string) => void;
}) {
  const id = useId();
  const { projects } = snapshot;
  const connections = snapshot.connections ?? [];
  const has = (key: string) =>
    connections.some((c) => c.key === key && c.configured);
  const [step, setStep] = useState(saved ? 2 : 0);
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [error, setError] = useState("");
  const [signedIn, setSignedIn] = useState(false);
  // One key per attempt, so a repeated request cannot create a second VM.
  const [key, setKey] = useState(() => crypto.randomUUID());
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    heading.current?.focus();
  }, [step]);

  const account = signedIn || AGENTS.some(has);
  const project = projects.find((p) => p.repo === saved);
  const job = snapshot.runs.reduce<Run | undefined>(
    (last, r) =>
      r.repo === saved && r.setup && (!last || r.id > last.id) ? r : last,
    undefined,
  );
  const working =
    !!job && ["Queued", "Preparing", "Waiting"].includes(job.state);
  const ready =
    !working &&
    (job
      ? job.state === "Done" && project?.runner !== "Failed"
      : ["Ready", "Stopped", "Busy"].includes(project?.runner ?? ""));
  const issue = snapshot.server?.runnerIssue;
  // Projects share the host. Their VMs stop by themselves once idle.
  const others =
    job?.state === "Queued" && job.result === "Waiting for host capacity"
      ? projects
          .filter((p) => p.repo !== saved && p.runner === "Busy")
          .map((p) => p.name || p.repo)
      : [];
  const room = snapshot.server?.capacity ?? 1;
  // An app that is not installed yet still needs its row on this page.
  const installed = snapshot.connectionChecks?.app?.state === "ok";

  function go(next: number) {
    setError("");
    setStep(next);
  }
  function chooseProject() {
    const slug = repositorySlug(repo);
    if (!name.trim()) return setError("Enter a project name.");
    if (!slug)
      return setError(
        "Choose a repository, or enter a GitHub URL or owner/repository.",
      );
    if (projects.some((p) => p.repo.toLowerCase() === slug.toLowerCase()))
      return setError(slug + " already has a project.");
    setRepo(slug);
    setKey(crypto.randomUUID());
    go(1);
  }
  function activate() {
    setError("");
    if (!saved)
      return void send(
        "projects/setup",
        { name: name.trim(), repo, key, approve: true },
        () => created(repo),
        undefined,
        setError,
      );
    void send(
      "commands",
      {
        repo: saved,
        number: 0,
        key: crypto.randomUUID(),
        setup: true,
        approve: true,
        rebuild: project?.runner === "Failed",
      },
      () => {},
      undefined,
      setError,
    );
  }
  const service = (which: "github" | "anthropic") => (
    <Service
      key={which}
      which={which}
      snapshot={snapshot}
      refresh={refresh}
      signedOut={signedOut}
    />
  );
  const title = project?.name || saved || name.trim();

  return (
    <section className="setup" aria-label="Project setup">
      <ol className="setupSteps">
        {steps.map((label, i) => {
          const done = i < step || (i === 2 && ready);
          return (
            <li
              key={label}
              className={done ? "done" : undefined}
              aria-current={i === step ? "step" : undefined}
            >
              <span aria-hidden="true">{done ? "✓" : i + 1}</span>
              {label}
              {done && <span className="setupHidden"> (done)</span>}
            </li>
          );
        })}
      </ol>

      {step === 0 && (
        <>
          <h1 ref={heading} tabIndex={-1}>
            {projects.length ? "Add a project" : "Set up your first project"}
          </h1>
          <p>Name the project and choose the repository its agents work on.</p>
          <form
            id={id}
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              chooseProject();
            }}
          >
            <label>
              Project name
              <input
                autoFocus
                value={name}
                maxLength={80}
                autoComplete="off"
                placeholder="Payments"
                onChange={(e) => {
                  setError("");
                  setName(e.target.value);
                }}
              />
            </label>
            <Repositories
              value={repo}
              choose={(next) => {
                setError("");
                setRepo(next);
              }}
              taken={projects.map((p) => p.repo.toLowerCase())}
              connected={has(GITHUB) || !!snapshot.githubApp}
              checked={snapshot.connectionChecks?.app?.checked}
              signedOut={signedOut}
            />
          </form>
          {!has(GITHUB) && !installed && service("github")}
        </>
      )}

      {step === 1 && (
        <>
          <h1 ref={heading} tabIndex={-1}>
            Connect an agent account
          </h1>
          <p>Agents need at least one account to work with.</p>
          <Subscriptions
            signedOut={signedOut}
            loaded={(accounts) => {
              setSignedIn(accounts.some((a) => a.state === "connected"));
              loaded(accounts);
            }}
          />
          {service("anthropic")}
          <p role="status">
            {account
              ? "An agent account is connected."
              : "Connect one account to continue."}
          </p>
        </>
      )}

      {step === 2 && (
        <>
          <h1 ref={heading} tabIndex={-1}>
            {ready ? title + " is ready" : "Activate the virtual machine"}
          </h1>
          {ready ? (
            <p>The VM is set up. It starts by itself when a job needs it.</p>
          ) : (
            <>
              <p>
                Agents run commands and change code for {title} in its own
                Ubuntu VM, separate from this computer.
              </p>
              <dl>
                <dt>Repository</dt>
                <dd>{saved ?? repo}</dd>
                <dt>Resources</dt>
                <dd>4 CPUs, 8 GiB RAM, 64 GiB disk</dd>
                <dt>Installed as root in the VM</dt>
                <dd>Git, Docker, Compose, .NET 10.0.302</dd>
              </dl>
            </>
          )}
          {working ? (
            <div className="setupState" role="status">
              <strong>
                {job.state === "Preparing"
                  ? "Setting up the VM…"
                  : others.length
                    ? "Waiting for another project’s VM to stop"
                    : "Waiting…"}
              </strong>
              {others.length ? (
                <>
                  <p>
                    All projects share this computer, which has room for{" "}
                    {room === 1 ? "one VM" : room + " VMs"} at a time. In use
                    now: {others.join(", ")}.
                  </p>
                  <p>
                    When the jobs there finish, that VM stops and this one
                    starts by itself.
                  </p>
                </>
              ) : (
                <p>{job.result || "The VM is queued."}</p>
              )}
              <p>
                This can take several minutes and continues if you leave this
                page.
              </p>
            </div>
          ) : job && !ready ? (
            <div className="setupState" role="alert">
              <strong>The VM is not active</strong>
              <p>{job.result || "Setup stopped before it finished."}</p>
            </div>
          ) : null}
          {!ready && !working && issue && (
            <div className="setupState" role="alert">
              <strong>This server cannot start a VM yet</strong>
              <p>{issue}</p>
              <button
                onClick={() =>
                  void refresh().catch(() =>
                    setError("Could not check the server. Try again."),
                  )
                }
              >
                Check again
              </button>
            </div>
          )}
        </>
      )}

      {error && <p role="alert">{error}</p>}
      <div className="setupButtons">
        {step > 0 && !saved && (
          <button disabled={busy} onClick={() => go(step - 1)}>
            Back
          </button>
        )}
        {cancel && !saved && (
          <button disabled={busy} onClick={cancel}>
            Cancel
          </button>
        )}
        {step === 0 && (
          <button className="primary" form={id}>
            Continue
          </button>
        )}
        {step === 1 && (
          <button className="primary" disabled={!account} onClick={() => go(2)}>
            Continue
          </button>
        )}
        {step === 2 &&
          (ready || working ? (
            <button
              className="primary"
              disabled={!ready}
              onClick={() => saved && open(saved)}
            >
              Open project
            </button>
          ) : (
            <button
              className="primary"
              disabled={busy || !!issue}
              onClick={activate}
            >
              {!saved
                ? "Create project and activate VM"
                : job
                  ? "Try again"
                  : "Activate VM"}
            </button>
          ))}
      </div>
    </section>
  );
}

/** One server connection, with the same form as on its own page. */
function Service({
  which,
  snapshot,
  refresh,
  signedOut,
}: {
  which: "github" | "anthropic";
  snapshot: Snapshot;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const connections = snapshot.connections ?? [];
  const checks = snapshot.connectionChecks ?? {};
  const service =
    which === "github"
      ? githubService(
          connections,
          checks,
          snapshot.projects,
          snapshot.githubApp ?? null,
        )
      : serverServices(connections, checks).find((s) => s.id === which)!;
  return (
    <div className="subs conns">
      <ul role="list">
        <ConnectionRow
          service={service}
          find={(key) => connections.find((c) => c.key === key)}
          open={open}
          toggle={setOpen}
          refresh={refresh}
          signedOut={signedOut}
        />
      </ul>
    </div>
  );
}

/** Pick from the repositories GitHub shows, or type any other one. */
function Repositories({
  value,
  choose,
  taken,
  connected,
  checked,
  signedOut,
}: {
  value: string;
  choose: (repo: string) => void;
  taken: string[];
  connected: boolean;
  /** When the app was last checked. Its repositories may differ since. */
  checked?: number;
  signedOut: () => void;
}) {
  const help = useId();
  const [list, setList] = useState<Repository[]>([]);
  const [more, setMore] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [reason, setReason] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    setState("loading");
    void (async () => {
      let problem = "MergeYard did not answer.";
      try {
        const response = await fetch("/api/v1/repositories", {
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (response.status === 401) return signedOut();
        const body = await response.json();
        if (response.ok) {
          setList(body.repositories);
          setMore(body.more);
          setState("ready");
          return;
        }
        problem = body.error || problem;
      } catch {}
      if (controller.signal.aborted) return;
      setReason(problem);
      setState("failed");
    })();
    return () => controller.abort();
  }, [connected, checked, attempt]);

  // A chosen repository keeps the whole list on screen to change the choice.
  const chosen = list.some((r) => r.repo === value);
  const query = chosen ? "" : value.trim();
  const wanted = (repositorySlug(query) ?? query).toLowerCase();
  const matches = list.filter((r) => r.repo.toLowerCase().includes(wanted));
  return (
    <fieldset className="setupRepos">
      <label>
        Git repository
        <input
          value={value}
          maxLength={512}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-describedby={help}
          placeholder={
            connected ? "Search or enter owner/repository" : "owner/repository"
          }
          onChange={(e) => choose(e.target.value)}
        />
      </label>
      {connected && matches.length > 0 && (
        <div role="radiogroup" aria-label="Your repositories">
          {matches.map((r) => {
            const used = taken.includes(r.repo.toLowerCase());
            return (
              <label key={r.repo}>
                <input
                  type="radio"
                  name="repository"
                  checked={r.repo === value}
                  disabled={used}
                  onChange={() => choose(r.repo)}
                />
                <span>{r.repo}</span>
                {(used || r.private) && (
                  <small>{used ? "Already added" : "Private"}</small>
                )}
              </label>
            );
          })}
        </div>
      )}
      <p id={help}>
        {!connected
          ? "Enter a public repository, or connect GitHub below to choose from your own."
          : state === "loading"
            ? "Loading your repositories…"
            : state === "failed"
              ? reason + " You can still enter owner/repository."
              : !matches.length
                ? "Not in your list. You can still use a full GitHub URL or owner/repository."
                : more
                  ? "Showing your most recently updated repositories. Enter owner/repository for others."
                  : "Choose from the list, or enter a GitHub URL."}
      </p>
      {connected && state === "failed" && (
        <button type="button" onClick={() => setAttempt(attempt + 1)}>
          Try again
        </button>
      )}
    </fieldset>
  );
}
