import { useEffect, useId, useRef, useState } from "react";

export type GitHubAppInfo = {
  /** The saved file is damaged. Nothing else is known then. */
  unreadable?: boolean;
  id: number;
  name: string;
  owner: string;
  page: string;
  install: string;
  settings: string;
};

/** Creates, installs and removes the server's own GitHub App. */
export function GitHubApp({
  app,
  titled = true,
  installed,
  autoFocus,
  recheck,
  refresh,
  signedOut,
}: {
  app: GitHubAppInfo | null;
  /** False where a choice above already says what this is. */
  titled?: boolean;
  /** The last check found nothing left to do. */
  installed: boolean;
  /** False when the page opened this and not the person. */
  autoFocus: boolean;
  recheck: () => void;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const id = useId();
  const [organization, setOrganization] = useState("");
  const [page, setPage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  const root = useRef<HTMLFormElement>(null);
  const stage = app ? "ready" : page ? "continue" : "start";

  const quiet = useRef(!autoFocus);
  useEffect(() => {
    setError("");
    if (quiet.current) {
      quiet.current = false;
      return;
    }
    root.current?.querySelector<HTMLElement>("input, a, button")?.focus();
  }, [stage]);

  // The installation happens on GitHub. Look again when the person is back.
  const again = useRef(recheck);
  again.current = recheck;
  const waiting = !!app && !app.unreadable && !installed;
  useEffect(() => {
    if (!waiting) return;
    const look = () => again.current();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [waiting]);

  async function post(path: string, body: unknown): Promise<any> {
    setError("");
    setBusy(true);
    try {
      const response = await fetch("/api/v1/github-app" + path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 401) {
        signedOut();
        return;
      }
      const reply = await response.json().catch(() => null);
      if (response.ok) return reply ?? {};
      setError(reply?.error || "MergeYard could not do this. Try again.");
    } catch {
      setError(
        "MergeYard did not answer. Check that it is running and try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    const reply = await post("", { organization });
    if (reply) setPage(reply.page);
  }
  async function remove() {
    if (!(await post("/remove", {}))) return;
    setPage("");
    setRemoving(false);
    await refresh().catch(() => {});
  }

  return (
    <form
      ref={root}
      className="connForm"
      aria-label="GitHub App"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        if (stage === "start" && !busy) void create();
      }}
    >
      {titled && <h4>GitHub App</h4>}
      {stage === "start" && (
        <>
          {titled && (
            <p>
              MergeYard then works under the app’s own name, only on the
              repositories you install it on.
            </p>
          )}
          <div className="connField">
            <label htmlFor={id}>GitHub organization (optional)</label>
            <input
              id={id}
              value={organization}
              maxLength={39}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              aria-describedby={id + "-hint"}
              onChange={(e) => {
                setError("");
                setOrganization(e.target.value);
              }}
            />
            <p id={id + "-hint"}>
              The one that owns your repositories. Only its owners can create
              the app. Leave this empty for your own account.
            </p>
          </div>
        </>
      )}
      {stage === "continue" && (
        <p>
          GitHub shows the permissions and creates the app when you confirm.
          Then install it on your repositories and come back here.
        </p>
      )}
      {app?.unreadable && (
        <p>
          The saved app cannot be read, so work on GitHub has stopped. Remove it
          here and create it again.
        </p>
      )}
      {app && !app.unreadable && (
        <p>
          <a href={app.page} target="_blank" rel="noreferrer">
            {app.name}
          </a>{" "}
          · Owned by {app.owner}. Its key is stored only on this server.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {removing && app ? (
        <div className="connRemove" role="group" aria-label="Confirm">
          <p role="status">
            MergeYard deletes the app’s key here. Projects then need access
            tokens.{" "}
            {app.settings && (
              <>
                The app itself stays on GitHub. Delete it in{" "}
                <a href={app.settings} target="_blank" rel="noreferrer">
                  its settings
                </a>
                .
              </>
            )}
          </p>
          <div className="connButtons">
            <button type="button" disabled={busy} onClick={() => void remove()}>
              Remove GitHub App
            </button>
            <button
              type="button"
              autoFocus
              disabled={busy}
              onClick={() => setRemoving(false)}
            >
              Keep
            </button>
          </div>
        </div>
      ) : (
        <div className="connButtons">
          {stage === "start" && (
            <button className="primary" disabled={busy}>
              Create GitHub App
            </button>
          )}
          {stage === "continue" && (
            <>
              <a
                className="linkButton primary"
                href={page}
                target="_blank"
                rel="noreferrer"
              >
                Continue on GitHub
              </a>
              <button type="button" onClick={() => setPage("")}>
                Back
              </button>
            </>
          )}
          {app && !app.unreadable && (
            <a
              className={"linkButton" + (installed ? "" : " primary")}
              href={app.install}
              target="_blank"
              rel="noreferrer"
            >
              {installed ? "Change repositories" : "Install on repositories"}
            </a>
          )}
          {app && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setRemoving(true)}
            >
              Remove GitHub App…
            </button>
          )}
        </div>
      )}
    </form>
  );
}
