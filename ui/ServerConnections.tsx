import { useId, useRef, useState, type ReactNode } from "react";
import { ConnectWays } from "./ConnectWays";
import { GitHubApp, type GitHubAppInfo } from "./GitHubApp";
import "./rows.css";
import "./server-connections.css";

export type Connection = {
  key: string;
  label: string;
  configured: boolean;
  managed: boolean;
};
type Field = {
  key: string;
  label: string;
  hint: string;
  /** Shown above the field while the service is set up step by step. */
  guide?: ReactNode;
  source?: string;
  required?: boolean;
  /** No secret, so people see what they type. */
  open?: boolean;
};
type Removal = { label: string; keys: string[]; impact: string };
export type Status = { text: string; tone?: "ok" | "warn" };
export type Check = {
  state: "ok" | "warning" | "rejected" | "unavailable";
  detail: string;
  checked: number;
};
export type ConnectionChecks = Partial<
  Record<"app" | "read" | "publish" | "slack" | "jira", Check>
>;
type Change = { key: string; value: string | null };
export type Service = {
  id: "github" | "slack" | "jira";
  name: string;
  use?: string;
  note?: ReactNode;
  fields: Field[];
  removals: Removal[];
  status: Status[];
  /** Offers the GitHub App in the same form. Null until the server has one. */
  app?: GitHubAppInfo | null;
  installed?: boolean;
};
export const count = (n: number, noun: string) =>
  n + " " + noun + (n === 1 ? "" : "s");

// The server forgets a result once the value changes or it restarts.
export function checked(check?: Check): Status {
  if (!check) return { text: "Saved, not checked" };
  const at = new Date(check.checked * 1000);
  const when =
    at.toDateString() === new Date().toDateString()
      ? at.toLocaleTimeString([], { timeStyle: "short" })
      : at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return {
    text: check.detail + " · Checked " + when,
    tone: check.state === "ok" ? "ok" : "warn",
  };
}

export function ConnectionRow({
  service,
  find,
  open,
  toggle,
  refresh,
  signedOut,
  autoFocus = true,
  lead,
  children,
}: {
  service: Service;
  find: (key: string) => Connection | undefined;
  open: boolean;
  toggle: (open: boolean) => void;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
  autoFocus?: boolean;
  /** A picture before the name. Such a page checks everything at once. */
  lead?: ReactNode;
  /** What belongs to this service, below its form. */
  children?: ReactNode;
}) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<Removal>();
  // Changes the service could not confirm because it did not answer.
  const [unchecked, setUnchecked] = useState<Change[]>();
  const { name, fields } = service;
  const editable = fields.filter((f) => !find(f.key)?.managed);
  const configured =
    !!service.app || fields.some((f) => find(f.key)?.configured);
  // Nothing is connected yet, and there is more than one way to do it.
  const ways = service.app === null && !configured;
  const changeable = editable.length > 0 || service.app !== undefined;
  // GitHub has several ways in. The others need all their values together.
  const checkable =
    service.id !== "github"
      ? fields.every((f) => find(f.key)?.configured)
      : !!service.app || fields.some((f) => find(f.key)?.configured);
  const removals = service.removals
    .map((r) => ({
      ...r,
      keys: r.keys.filter((k) => find(k)?.configured && !find(k)?.managed),
    }))
    .filter((r) => r.keys.length);

  function clear() {
    setError("");
    setUnchecked(undefined);
  }
  function close() {
    clear();
    setRemoving(undefined);
    toggle(false);
    // After a save the button is still disabled until the next render.
    requestAnimationFrame(() => opener.current?.focus());
  }

  // Undefined when there was no usable answer; the reason is then on screen.
  async function ask(values: Record<string, string | null>): Promise<
    | {
        state: "checked" | "rejected" | "unavailable";
        message?: string;
      }
    | undefined
  > {
    try {
      const response = await fetch("/api/v1/connections/check", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ service: service.id, values }),
      });
      if (response.status === 401) {
        signedOut();
        return;
      }
      const reply = await response.json().catch(() => null);
      if (response.ok && reply) return reply;
      setError(reply?.error || "Could not check " + name + ". Try again.");
    } catch {
      setError(
        "MergeYard did not answer. Check that it is running and try again.",
      );
    }
  }

  async function checkNow() {
    clear();
    setBusy(true);
    // The result, good or bad, comes back with the refreshed status.
    await ask({});
    await refresh().catch(() => {});
    setBusy(false);
  }

  async function save(changes: Change[]) {
    clear();
    setBusy(true);
    const reply = await ask(
      Object.fromEntries(changes.map((c) => [c.key, c.value])),
    );
    if (reply?.state === "checked") await refresh().catch(() => {});
    setBusy(false);
    if (!reply) return;
    if (reply.state !== "checked") {
      setError((reply.message ?? "") + " Nothing was saved.");
      if (reply.state === "unavailable") setUnchecked(changes);
      return;
    }
    close();
  }

  // Stores values without contacting the service, one at a time.
  async function apply(changes: Change[]) {
    clear();
    setBusy(true);
    let problem = "";
    for (const change of changes) {
      const label = fields.find((f) => f.key === change.key)?.label;
      try {
        const response = await fetch("/api/v1/connections", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(change),
        });
        if (response.status === 401) return signedOut();
        if (response.ok) continue;
        problem =
          response.status === 400
            ? label + " contains spaces or unsupported characters."
            : response.status === 409
              ? label + " is managed by the server environment."
              : "Could not update " + label + ". Try again.";
      } catch {
        problem =
          "MergeYard did not answer. Check that it is running and try again.";
      }
      break;
    }
    await refresh().catch(() => {});
    setBusy(false);
    if (problem) setError(problem);
    else close();
  }

  function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const changes = editable.flatMap((f) => {
      const value = String(data.get(f.key) ?? "").trim();
      return value ? [{ key: f.key, value }] : [];
    });
    if (changes.length) void save(changes);
    else setError("Enter a new value to save.");
  }

  const form = (
    <form
      id={id}
      className="connForm"
      aria-label={name + " connection"}
      onInput={() => setUnchecked(undefined)}
      onSubmit={(e) => {
        e.preventDefault();
        submit(e.currentTarget);
      }}
    >
      {!ways && service.app !== undefined && (
        <>
          <h4>Access tokens</h4>
          <p>
            {service.app
              ? "Used for repositories where the GitHub App is not installed."
              : "Tokens of a GitHub account, instead of the app."}
          </p>
        </>
      )}
      {service.note && <p className="connGuide">{service.note}</p>}
      {fields.map((f) => {
        const current = find(f.key);
        const input = id + f.key;
        return (
          <div key={f.key} className="connField">
            {f.guide && <p className="connGuide">{f.guide}</p>}
            <label htmlFor={input}>{f.label}</label>
            {current?.managed ? (
              <p id={input}>Managed by server environment</p>
            ) : (
              <>
                <input
                  id={input}
                  name={f.key}
                  type={f.open ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus={
                    autoFocus && f === editable[0] && service.app === undefined
                  }
                  required={f.required && !current?.configured}
                  placeholder={
                    current?.configured
                      ? "Saved. Enter a new value to replace it"
                      : undefined
                  }
                  aria-describedby={input + "-hint"}
                />
                <p id={input + "-hint"}>
                  {f.hint}
                  {f.source && (
                    <>
                      {" "}
                      Create it at <code>{f.source}</code>
                    </>
                  )}
                </p>
              </>
            )}
          </div>
        );
      })}
      {error && <p role="alert">{error}</p>}
      {removing ? (
        <div className="connRemove" role="group" aria-label="Confirm">
          <p role="status">{removing.impact}</p>
          <div className="connButtons">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void apply(removing.keys.map((key) => ({ key, value: null })))
              }
            >
              {removing.label}
            </button>
            <button
              type="button"
              autoFocus
              disabled={busy}
              onClick={() => setRemoving(undefined)}
            >
              Keep
            </button>
          </div>
        </div>
      ) : (
        <div className="connButtons">
          {editable.length > 0 && (
            <button
              className={
                ways || service.app === undefined ? "primary" : undefined
              }
              disabled={busy}
            >
              {busy ? "Checking…" : "Save and check"}
            </button>
          )}
          {unchecked && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void apply(unchecked)}
            >
              Save without checking
            </button>
          )}
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <span />
          {removals.map((r) => (
            <button
              key={r.label}
              type="button"
              disabled={busy}
              onClick={() => {
                setError("");
                setRemoving(r);
              }}
            >
              {r.label}…
            </button>
          ))}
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
      {lead}
      <div className="subsText">
        <h3>{name}</h3>
        <div role="status">
          {service.status.map((status, i) => (
            <p key={i} className={"subsState " + (status.tone ?? "")}>
              {status.text}
            </p>
          ))}
        </div>
        {service.use && <p>{service.use}</p>}
        {!open && error && <p role="alert">{error}</p>}
      </div>
      <div className="subsActions">
        {!editable.length && <small>Managed by server environment</small>}
        {checkable && !lead && !open && (
          <button
            aria-label={"Check · " + name}
            disabled={busy}
            onClick={() => void checkNow()}
          >
            {busy ? "Checking…" : "Check"}
          </button>
        )}
        {changeable && !(ways && open) && (
          <button
            ref={opener}
            aria-label={(configured ? "Manage" : "Connect") + " · " + name}
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            disabled={busy}
            onClick={() => {
              if (open) return close();
              clear();
              toggle(true);
            }}
          >
            {configured ? "Manage" : "Connect"}
          </button>
        )}
      </div>
      {open && !ways && service.app !== undefined && (
        <GitHubApp
          app={service.app}
          installed={!!service.installed}
          autoFocus={autoFocus}
          recheck={() => {
            if (!busy) void checkNow();
          }}
          refresh={refresh}
          signedOut={signedOut}
        />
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
