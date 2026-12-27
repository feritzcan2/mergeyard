import { useEffect, useId, useRef, useState } from "react";
import type { Snapshot } from "./app";
import { computerOf, ConnectComputer, isOnline } from "./Computers";
import { repositorySlug } from "./repository";
import { githubService } from "./GitHub";
import { ConnectionRow, serverServices } from "./ServerConnections";
import "./setup-wizard.css";

type Repository = { repo: string; private: boolean };
type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
  conflict?: (reason: string) => void,
  failed?: (reason: string) => void,
) => Promise<void>;

const steps = ["Project", "Computer"];
const GITHUB = "MERGEYARD_GITHUB_TOKEN";
/** Adds a project: its name and repository, then the computer it runs on. */
export function SetupWizard({
  snapshot,
  repo: saved,
  busy,
  send,
  refresh,
  signedOut,
  created,
  cancel,
  open,
}: {
  snapshot: Snapshot;
  /** The project once it exists. Only its computer is left then. */
  repo?: string;
  busy: boolean;
  send: Send;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
  created: (repo: string) => void;
  cancel?: () => void;
  open: (repo: string) => void;
}) {
  const id = useId();
  const { projects } = snapshot;
  const connections = snapshot.connections ?? [];
  const has = (key: string) =>
    connections.some((c) => c.key === key && c.configured);
  const step = saved ? 1 : 0;
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    heading.current?.focus();
  }, [step]);

  const project = projects.find((p) => p.repo === saved);
  const computers = snapshot.computers ?? [];
  const computer = computerOf(snapshot, project?.computer);
  const ready = !!computer && isOnline(snapshot, computer.id);
  // An app that is not installed yet still needs its row on this page.
  const installed = snapshot.connectionChecks?.app?.state === "ok";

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
    setError("");
    void send(
      "projects/setup",
      { name: name.trim(), repo: slug },
      () => created(slug),
      undefined,
      setError,
    );
  }
  const service = (
    <Service snapshot={snapshot} refresh={refresh} signedOut={signedOut} />
  );
  const title = project?.name || saved || name.trim();

  return (
    <section className="setup" aria-label="Project setup">
      <ol className="setupSteps">
        {steps.map((label, i) => {
          const done = i < step || (i === 1 && ready);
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
          {!has(GITHUB) && !installed && service}
        </>
      )}

      {step === 1 && saved && (
        <>
          <h1 ref={heading} tabIndex={-1}>
            {ready ? title + " is ready" : "Connect a computer"}
          </h1>
          {ready ? (
            <p>
              Agents, commands and tests of this project run on {computer.name}.
            </p>
          ) : computers.length ? (
            <>
              <p>
                {computer
                  ? computer.name +
                    " is offline. Start MergeYard there, or choose another computer."
                  : "Choose where the agents, commands and tests of this project run."}
              </p>
              <label className="setupComputer">
                Computer
                <select
                  disabled={busy}
                  value={computer?.id ?? ""}
                  onChange={(e) =>
                    void send(
                      "projects/computer",
                      { repo: saved, computer: e.target.value },
                      () => {},
                      undefined,
                      setError,
                    )
                  }
                >
                  {!computer && <option value="">Choose a computer</option>}
                  {computers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {isOnline(snapshot, c.id) ? "" : " · Offline"}
                    </option>
                  ))}
                </select>
              </label>
            </>
          ) : (
            <ConnectComputer
              snapshot={snapshot}
              busy={busy}
              send={send}
              repo={saved}
            />
          )}
        </>
      )}

      {error && <p role="alert">{error}</p>}
      <div className="setupButtons">
        {cancel && !saved && (
          <button disabled={busy} onClick={cancel}>
            Cancel
          </button>
        )}
        {saved ? (
          <button
            className={ready ? "primary" : undefined}
            onClick={() => open(saved)}
          >
            {ready ? "Open project" : "Do this later"}
          </button>
        ) : (
          <button className="primary" form={id} disabled={busy}>
            Create project
          </button>
        )}
      </div>
    </section>
  );
}

/** One server connection, with the same form as on its own page. */
function Service({
  snapshot,
  refresh,
  signedOut,
}: {
  snapshot: Snapshot;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const connections = snapshot.connections ?? [];
  const service = githubService(
    connections,
    snapshot.connectionChecks ?? {},
    snapshot.projects,
    snapshot.githubApp ?? null,
  );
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
