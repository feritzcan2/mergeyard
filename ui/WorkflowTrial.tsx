import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { describeAgentModel } from "./model";
import type { Graph, Step } from "./Workflow";
import "./library-impact.css";
import "./workflow-trial.css";

type Props = {
  repo: string;
  version: number;
  /** Whether automation is on. It is the switch for writing to GitHub. */
  enabled: boolean;
  graph: Graph;
  started: (id: number) => void;
};

/** Whether a step does something by itself that a trial can show. */
export const canTry = (type?: string | null) =>
  !["approval", "wait", "parallel", "define"].includes(type ?? "");

// Include possible outcomes and retries for the selected trigger.
function plan(graph: Graph, branch: string) {
  const byId = new Map(graph.steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const jobs: Step[] = [];
  const problems: string[] = [];
  function visit(id?: string | null) {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const step = byId.get(id);
    if (!step) {
      problems.push("Missing step “" + id + "”.");
      return;
    }
    if (step.type === "command") jobs.push(step);
    else if (step.type === "read" || step.type === "write") {
      if (!step.actor || !step.identity)
        problems.push("“" + step.name + "” needs a saved agent.");
      else jobs.push(step);
    }
    step.branches?.forEach(visit);
    visit(step.join);
    visit(step.yes);
    visit(step.no);
    visit(step.retry?.target);
  }
  const entry = branch
    ? graph.merged?.find((m) => m.branch === branch)?.entry
    : graph.entry;
  if (entry) visit(entry);
  else problems.push("This workflow has no selected pull request trigger.");
  return { byId, problems, jobs };
}

export function WorkflowTrial(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Run workflow
      </button>
      {open &&
        createPortal(
          <TrialDialog {...props} close={() => setOpen(false)} />,
          document.body,
        )}
    </>
  );
}

type OpenPull = {
  number: number;
  title: string;
  reason: string;
  author: string;
};
const pullsPerPage = 10;

export function OpenPulls({
  repo,
  busy,
  chosen,
  choose,
  branch = "",
}: {
  repo: string;
  branch?: string;
  busy: boolean;
  /** The number in the field below the list. */
  chosen: string;
  choose: (number: string) => void;
}) {
  const [list, setList] = useState<OpenPull[]>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [developer, setDeveloper] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    setDeveloper("");
    setPage(1);
  }, [repo, branch]);
  const developers = [
    ...new Set((list ?? []).map((p) => p.author).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b));
  const filtered = (list ?? []).filter(
    (p) => !developer || p.author === developer,
  );
  const pages = Math.max(1, Math.ceil(filtered.length / pullsPerPage));
  const currentPage = Math.min(page, pages);
  const shown = filtered.slice(
    (currentPage - 1) * pullsPerPage,
    currentPage * pullsPerPage,
  );
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      setList(undefined);
      setError("");
      try {
        const response = await fetch(
          "/api/v1/projects/" +
            repo +
            "/pulls" +
            (branch ? "?branch=" + encodeURIComponent(branch) : ""),
          {
            signal,
            cache: "no-store",
          },
        );
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.pulls))
          throw Error(body.error || "Could not read pull requests.");
        if (!signal.aborted) setList(body.pulls);
      } catch (err) {
        if (!signal.aborted) setError((err as Error).message);
      }
    }
    void read();
    return () => controller.abort();
  }, [repo, attempt, branch]);
  return (
    <section className="wtOpen">
      <div className="wtProviders">
        <h3>{branch ? "Merged pull requests" : "Open pull requests"}</h3>
        <button
          type="button"
          disabled={busy || (!list && !error)}
          onClick={() => {
            setPage(1);
            retry(attempt + 1);
          }}
        >
          Refresh
        </button>
      </div>
      {list && (
        <label className="wtDeveloper">
          Developer
          <select
            aria-label="Developer"
            value={developer}
            disabled={busy}
            onChange={(e) => {
              setDeveloper(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All developers</option>
            {developer && !developers.includes(developer) && (
              <option value={developer}>@{developer}</option>
            )}
            {developers.map((author) => (
              <option key={author} value={author}>
                @{author}
              </option>
            ))}
          </select>
        </label>
      )}
      {error ? (
        <p role="status">{error} You can still enter a number.</p>
      ) : !list ? (
        <p role="status">Reading from GitHub…</p>
      ) : !filtered.length ? (
        <p>
          No {branch ? "merged" : "open"} pull requests in {repo}
          {branch ? " into " + branch : ""}
          {developer ? " by @" + developer : ""}.
        </p>
      ) : (
        <div className="wtPulls" key={currentPage + ":" + developer}>
          {shown.map((p) => (
            <button
              type="button"
              key={p.number}
              aria-pressed={chosen === String(p.number)}
              disabled={busy || !!p.reason}
              onClick={() => choose(String(p.number))}
            >
              <b>#{p.number}</b> {p.title}{" "}
              {p.author && <small> · @{p.author}</small>}
              {p.reason && <small> · {p.reason}</small>}
            </button>
          ))}
        </div>
      )}
      {list && filtered.length > 0 && (
        <nav className="wtPagination" aria-label="Pull request pages">
          <button
            type="button"
            disabled={busy || currentPage === 1}
            onClick={() => setPage(currentPage - 1)}
          >
            Previous
          </button>
          <span role="status">
            Page {currentPage} of {pages} · {filtered.length} PRs
          </span>
          <button
            type="button"
            disabled={busy || currentPage === pages}
            onClick={() => setPage(currentPage + 1)}
          >
            Next
          </button>
        </nav>
      )}
    </section>
  );
}

function TrialDialog({
  repo,
  version,
  enabled,
  graph,
  started,
  close,
}: Props & { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const last = useRef<{ body: string; key: string } | null>(null);
  const [branch, setBranch] = useState(
    graph.entry ? "" : (graph.merged?.[0]?.branch ?? ""),
  );
  const { byId, problems, jobs } = plan(graph, branch);
  if (!enabled)
    problems.unshift(
      "Automation is off. Start it in the project settings first, because this run writes to GitHub.",
    );
  const [pr, setPr] = useState("");
  const [confirmed, confirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const valid = /^[1-9][0-9]{0,9}$/.test(pr) && Number(pr) <= 4294967295;
  const allowed = !problems.length && valid && confirmed && !busy;
  async function submit() {
    if (!allowed) return;
    setBusy(true);
    fail("");
    const payload = {
      repo,
      version,
      number: Number(pr),
      ...(branch ? { branch } : {}),
    };
    // A lost response must not start another run on the next click.
    try {
      const body = JSON.stringify(payload);
      if (last.current?.body !== body)
        last.current = { body, key: crypto.randomUUID() };
      const response = await fetch("/api/v1/workflow-trials", {
        method: "POST",
        signal: AbortSignal.timeout(60000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, key: last.current.key }),
      });
      const reply = await response.json().catch(() => null);
      if (!response.ok) {
        confirm(false);
        fail(
          typeof reply?.error === "string"
            ? reply.error
            : response.status === 409
              ? "The workflow changed. Check the saved version."
              : response.status === 403
                ? "Administrator access is required."
                : "Could not start this run. Check the pull request and connections.",
        );
        return;
      }
      if (!Number.isSafeInteger(reply?.id) || reply.id <= 0) throw Error();
      close();
      started(reply.id);
    } catch {
      fail("Could not confirm the run. Retry here to check the same request.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      className="changeDialog wfTrial"
      aria-label="Run workflow"
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <h2>Run workflow</h2>
      <span className="publishes real">Real run</span>
      <p>
        {repo} · Saved v{version}
      </p>
      <div className="wtPr">
        <label htmlFor="workflow-run-trigger">Trigger</label>
        <select
          id="workflow-run-trigger"
          value={branch}
          disabled={busy}
          onChange={(e) => {
            setBranch(e.target.value);
            setPr("");
            confirm(false);
            fail("");
          }}
        >
          {graph.entry && <option value="">Pull request opened</option>}
          {graph.merged?.map((m) => (
            <option key={m.branch} value={m.branch}>
              Pull request merged into {m.branch}
            </option>
          ))}
        </select>
      </div>
      {problems.length ? (
        <>
          <h3>This workflow can’t run now</h3>
          <ul>
            {problems.map((problem, i) => (
              <li key={i}>{problem}</li>
            ))}
          </ul>
          <p>
            You can still test a single step without publishing anything: select
            it in the workflow.
          </p>
          <div className="wtActions">
            <button type="button" onClick={close}>
              Close
            </button>
          </div>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <OpenPulls
            key={branch}
            branch={branch}
            repo={repo}
            busy={busy}
            chosen={pr}
            choose={(number) => {
              setPr(number);
              confirm(false);
              fail("");
            }}
          />
          <label className="wtPr">
            Pull request number
            <input
              inputMode="numeric"
              required
              placeholder="123"
              autoComplete="off"
              disabled={busy}
              value={pr}
              onChange={(e) => {
                setPr(e.target.value);
                confirm(false);
                fail("");
              }}
            />
          </label>
          <p>
            {pr && !valid
              ? "Enter a number from 1 to 4294967295."
              : branch
                ? "Use a PR merged into " + branch + " from this repository."
                : "Use an open, non-draft PR from this repository."}
          </p>
          {jobs.length > 0 && (
            <section className="wtProvider">
              <h3>Agents and commands</h3>
              <p>
                Each one runs on the project’s computer, in its own copy of the
                {branch ? "merge commit’s code" : "pull request’s code"}.
              </p>
              {jobs.map((s) => (
                <div key={s.id}>
                  <b>{s.name}</b> ·{" "}
                  {s.identity
                    ? describeAgentModel(s.identity.config)
                    : "Command"}
                  {!!s.inputs?.length && (
                    <small>
                      Inputs ·{" "}
                      {s.inputs
                        .map((id) => byId.get(id)?.name ?? id)
                        .join(", ")}
                    </small>
                  )}
                </div>
              ))}
            </section>
          )}
          <p className="wtNote">
            {branch
              ? "This runs the saved merge workflow on the merge commit. Agents and commands run, and configured messages are sent."
              : "This is the same as a run for a new commit. Coding agents push and open draft PRs, reviews are posted on the pull request and Slack messages are sent."}
          </p>
          <label className="wtConsent">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={!valid || busy}
              onChange={(e) => confirm(e.target.checked)}
            />
            Run this workflow once. I trust the code of this pull request.
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="wtActions">
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!allowed}>
              {busy ? "Starting…" : "Start run"}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
