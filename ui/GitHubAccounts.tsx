import { useId, useRef, useState, type ReactNode } from "react";
import type { Snapshot } from "./app";
import { ConnectWays } from "./ConnectWays";
import type { Check, Status } from "./ServerConnections";

export type GitHubAccount = {
  id: string;
  name: string;
  login: string;
  /** GitHub's number of the user. */
  user: number;
  /** It has a publication token. */
  writes: boolean;
  /** The projects that work as this account. */
  repos: string[];
  checks: { read?: Check; publish?: Check };
};

/** GitHub shows people in a circle and apps in a square. So does this. */
export function Avatar({
  name,
  user,
  app,
}: {
  name: string;
  user?: number | null;
  app?: number;
}) {
  const path = app ? "in/" + app : user ? "u/" + user : "";
  // The picture is not there offline. The letter then stays.
  const [failed, setFailed] = useState("");
  return (
    <span className={"avatar" + (app ? " square" : "")} aria-hidden="true">
      {path && failed !== path ? (
        <img
          alt=""
          src={"https://avatars.githubusercontent.com/" + path + "?s=64"}
          onError={() => setFailed(path)}
        />
      ) : (
        name[0]
      )}
    </span>
  );
}

/** What the tokens of one account do, on one line while all is well. */
export function tokenStatus(
  read: Check | undefined,
  publish: Check | undefined,
  writes: boolean,
): Status[] {
  const checks = writes ? [read, publish] : [read];
  const bad = checks.filter((c) => c && c.state !== "ok");
  if (bad.length) return bad.map((c) => ({ text: c!.detail, tone: "warn" }));
  if (checks.some((c) => !c)) return [{ text: "Not checked yet" }];
  return [{ text: writes ? "Reads and writes" : "Reads only" }];
}

/** One added GitHub account, or the form that adds another one. */
export function AccountRow({
  account,
  projects,
  refresh,
  signedOut,
  closed,
  ways = false,
  children,
}: {
  account?: GitHubAccount;
  projects: Snapshot["projects"];
  refresh: () => Promise<unknown>;
  signedOut: () => void;
  /** Only the form for a new account goes away with its row. */
  closed?: () => void;
  /** Offers a GitHub App as well as tokens. */
  ways?: boolean;
  children?: ReactNode;
}) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(!account);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  // The user name is enough until a second account has the same one.
  const [taken, setTaken] = useState(false);
  const title = account?.name ?? "New account";
  const used = projects
    .filter((p) => account?.repos.includes(p.repo))
    .map((p) => p.name || p.repo);

  function close() {
    setError("");
    setRemoving(false);
    if (closed) return closed();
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
        if (response.status === 409) setTaken(true);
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
  async function save(values: Record<string, string | undefined>) {
    if (await post("", { id: account?.id, ...values })) close();
  }
  function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const text = (key: string) => String(data.get(key) ?? "").trim();
    void save({
      name: text("name") || undefined,
      read: text("read") || undefined,
      write: text("write") || undefined,
    });
  }

  const form = (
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
          autoFocus={!ways}
          required={!account}
          placeholder={account && "Saved. Enter a new value to replace it"}
          aria-describedby={id + "read-hint"}
        />
        <p id={id + "read-hint"}>
          Fine-grained token with read access to Contents and Pull requests. Add
          Deployments if a workflow checks them. Create it at{" "}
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
          Separate token of the same account with write access to Contents and
          Pull requests. Agents of its projects with automation on receive it
          and can use all that it allows.
        </p>
      </div>
      {(account || taken) && (
        <div className="connField">
          <label htmlFor={id + "name"}>Name</label>
          <input
            id={id + "name"}
            name="name"
            maxLength={80}
            autoComplete="off"
            defaultValue={account?.name}
          />
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {removing && account ? (
        <div className="connRemove" role="group" aria-label="Confirm">
          <p role="status">
            MergeYard deletes its tokens here.{" "}
            {used.length > 0 &&
              used.join(", ") +
                (used.length === 1 ? " then uses" : " then use") +
                " the default account."}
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
            {busy ? "Checking…" : account ? "Save" : "Add account"}
          </button>
          {account && (
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
          )}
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
  );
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
      {account ? (
        <Avatar name={account.name} user={account.user} />
      ) : (
        <span className="avatar vacant" aria-hidden="true" />
      )}
      <div className="subsText">
        <h3>
          {title}
          {account && account.login !== account.name && (
            <span> {account.login}</span>
          )}
        </h3>
        {account ? (
          <div role="status">
            {tokenStatus(
              account.checks.read,
              account.checks.publish,
              account.writes,
            ).map((status, i) => (
              <p key={i} className={"subsState " + (status.tone ?? "")}>
                {status.text}
              </p>
            ))}
          </div>
        ) : (
          <p>
            {ways
              ? "Choose who MergeYard should be."
              : "GitHub tells from the token whose account it is."}
          </p>
        )}
        {!open && error && <p role="alert">{error}</p>}
      </div>
      {!account && (
        <div className="subsActions">
          <button autoFocus={ways} disabled={busy} onClick={close}>
            Cancel
          </button>
        </div>
      )}
      {account && (
        <div className="subsActions">
          <button
            ref={opener}
            aria-label={"Manage · " + title}
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            disabled={busy}
            onClick={() => {
              if (open) return close();
              setError("");
              setOpen(true);
            }}
          >
            Manage
          </button>
        </div>
      )}
      {open &&
        (ways ? (
          <ConnectWays tokens={form} refresh={refresh} signedOut={signedOut} />
        ) : (
          form
        ))}
      {children}
    </li>
  );
}
