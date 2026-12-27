import { useId, useRef, useState } from "react";
import { checked, type Check } from "./ServerConnections";

export type GitHubAccount = {
  id: string;
  name: string;
  login: string;
  /** It has a publication token. */
  writes: boolean;
  /** The projects that work as this account. */
  repos: string[];
  checks: { read?: Check; publish?: Check };
};
type Project = { repo: string; name?: string | null };
type Values = {
  id?: string;
  name?: string;
  read?: string;
  write?: string;
  repos?: string[];
};
type Common = {
  accounts: GitHubAccount[];
  projects: Project[];
  refresh: () => Promise<unknown>;
  signedOut: () => void;
};

/** The GitHub accounts next to the default connection, as rows of its list. */
export function GitHubAccounts({
  accounts,
  adding,
  ...common
}: Omit<Common, "accounts"> & {
  /** Null when the saved file is damaged. */
  accounts: GitHubAccount[] | null;
  /** False until there is a first connection. */
  adding: boolean;
}) {
  if (!accounts)
    return (
      <li>
        <div className="subsText">
          <h3>Other accounts</h3>
          <p role="alert">
            The saved GitHub accounts cannot be read, so work on GitHub has
            stopped. Make <code>MERGEYARD_GITHUB_ACCOUNTS.secret</code> in the
            server’s data folder readable only for its owner, or delete it and
            add the accounts again.
          </p>
        </div>
      </li>
    );
  return (
    <>
      {accounts.map((account) => (
        <Row
          key={account.id}
          account={account}
          accounts={accounts}
          {...common}
        />
      ))}
      {adding && <Row accounts={accounts} {...common} />}
    </>
  );
}

/** One account, or the row that adds another one. */
function Row({
  account,
  accounts,
  projects,
  refresh,
  signedOut,
}: Common & { account?: GitHubAccount }) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  const title = account?.name ?? "Another account";
  const label = (repo: string) =>
    projects.find((p) => p.repo === repo)?.name || repo;

  function close() {
    setError("");
    setRemoving(false);
    setOpen(false);
    requestAnimationFrame(() => opener.current?.focus());
  }
  // True when the server did it. The reason is on screen otherwise.
  async function post(path: string, body: unknown): Promise<boolean> {
    setError("");
    setBusy(true);
    try {
      const response = await fetch("/api/v1/github-accounts" + path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 401) {
        signedOut();
        return false;
      }
      const reply = await response.json().catch(() => null);
      if (!response.ok) {
        setError(reply?.error || "MergeYard could not do this. Try again.");
        return false;
      }
      if (reply?.message) {
        setError(reply.message + " Nothing was saved.");
        return false;
      }
      await refresh().catch(() => {});
      return true;
    } catch {
      setError(
        "MergeYard did not answer. Check that it is running and try again.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function save(values: Values) {
    if (await post("", { id: account?.id, ...values })) close();
  }
  function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const text = (key: string) => String(data.get(key) ?? "").trim();
    void save({
      name: text("name") || undefined,
      read: text("read") || undefined,
      write: text("write") || undefined,
      repos: data.getAll("repos").map(String),
    });
  }

  return (
    <li
      aria-busy={busy}
      onKeyDown={(e) => {
        if (open && e.key === "Escape" && !busy) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="subsText">
        <h3>
          {title}
          {account && account.login !== account.name && (
            <span> · {account.login}</span>
          )}
        </h3>
        {account ? (
          <>
            <div role="status">
              <State check={account.checks.read} />
              {account.writes && (
                <State check={account.checks.publish} prefix="Publishing · " />
              )}
            </div>
            <p>
              {account.repos.length
                ? "Used by " + account.repos.map(label).join(", ") + "."
                : "Not used by a project yet."}
            </p>
          </>
        ) : (
          <p>
            For projects that the connection above cannot reach, or that should
            work as someone else.
          </p>
        )}
        {!open && error && <p role="alert">{error}</p>}
      </div>
      <div className="subsActions">
        {account && !open && (
          <button
            aria-label={"Check · " + title}
            disabled={busy}
            onClick={() => void post("", { id: account.id })}
          >
            {busy ? "Checking…" : "Check"}
          </button>
        )}
        <button
          ref={opener}
          aria-label={account ? "Manage · " + title : undefined}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          disabled={busy}
          onClick={() => {
            if (open) return close();
            setError("");
            setOpen(true);
          }}
        >
          {account ? "Manage" : "Add account"}
        </button>
      </div>
      {open && (
        <form
          id={id}
          className="connForm"
          aria-label={title}
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) submit(e.currentTarget);
          }}
        >
          <div className="connField">
            <label htmlFor={id + "read"}>Read-only token</label>
            <input
              id={id + "read"}
              name="read"
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              required={!account}
              placeholder={account && "Saved. Enter a new value to replace it"}
              aria-describedby={id + "read-hint"}
            />
            <p id={id + "read-hint"}>
              Fine-grained token with read access to Contents and Pull requests.
              Add Deployments if a workflow checks them. Create it at{" "}
              <code>https://github.com/settings/personal-access-tokens</code>
            </p>
          </div>
          <div className="connField">
            <label htmlFor={id + "write"}>Publication token (optional)</label>
            <input
              id={id + "write"}
              name="write"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                account?.writes
                  ? "Saved. Enter a new value to replace it"
                  : undefined
              }
              aria-describedby={id + "write-hint"}
            />
            <p id={id + "write-hint"}>
              Separate token of the same account with write access to Contents
              and Pull requests. Agents of its projects with automation on
              receive it and can use all that it allows.
            </p>
          </div>
          <div className="connField">
            <label htmlFor={id + "name"}>Name (optional)</label>
            <input
              id={id + "name"}
              name="name"
              maxLength={80}
              autoComplete="off"
              defaultValue={account?.name}
              aria-describedby={id + "name-hint"}
            />
            <p id={id + "name-hint"}>
              Shown in MergeYard. Without one it is the GitHub user name.
            </p>
          </div>
          {projects.length > 0 && (
            <fieldset className="connProjects">
              <legend>Projects that use this account</legend>
              {projects.map((p) => {
                const other = accounts.find(
                  (a) => a.id !== account?.id && a.repos.includes(p.repo),
                );
                return (
                  <label key={p.repo}>
                    <input
                      type="checkbox"
                      name="repos"
                      value={p.repo}
                      defaultChecked={account?.repos.includes(p.repo)}
                    />
                    <span>
                      {p.name ? p.name + " · " + p.repo : p.repo}
                      {other && <small> · Now {other.name}</small>}
                    </span>
                  </label>
                );
              })}
              <p>The other projects keep the access they have now.</p>
            </fieldset>
          )}
          {error && <p role="alert">{error}</p>}
          {removing && account ? (
            <div className="connRemove" role="group" aria-label="Confirm">
              <p role="status">
                MergeYard deletes its tokens here.{" "}
                {account.repos.length > 0 &&
                  "From then on, " +
                    account.repos.map(label).join(", ") +
                    (account.repos.length === 1 ? " uses" : " use") +
                    " the GitHub connection above."}
              </p>
              <div className="connButtons">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void post("/remove", { id: account.id })}
                >
                  Remove account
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
              <button className="primary" disabled={busy}>
                {busy ? "Checking…" : "Save and check"}
              </button>
              <button type="button" disabled={busy} onClick={close}>
                Cancel
              </button>
              <span />
              {account?.writes && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void save({ write: "" })}
                >
                  Remove publication token
                </button>
              )}
              {account && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setRemoving(true);
                  }}
                >
                  Remove account…
                </button>
              )}
            </div>
          )}
        </form>
      )}
    </li>
  );
}

function State({ check, prefix = "" }: { check?: Check; prefix?: string }) {
  const { text, tone = "" } = checked(check);
  return <p className={"subsState " + tone}>{prefix + text}</p>;
}
