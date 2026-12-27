import { useEffect, useId, useRef, useState } from "react";
import "./subscriptions.css";

type Provider = "claude" | "codex";
type Account = {
  provider: Provider;
  program: string | null;
  attempt?: string;
  state:
    "missing" | "signedOut" | "confirm" | "connected" | "busy" | "unavailable";
  email?: string;
  plan?: string;
  identity?: string;
  problem?: string;
};
type Work = "login" | "cancel" | "confirm" | "disconnect" | "forget";

const url = "/api/v1/subscriptions";
const about: Record<Provider, { name: string; tool: string; setup: string }> = {
  claude: {
    name: "Claude subscription",
    tool: "Claude Code",
    setup: "https://code.claude.com/docs/en/setup",
  },
  codex: {
    name: "ChatGPT subscription",
    tool: "Codex",
    setup: "https://developers.openai.com/codex/cli",
  },
};
const order: Provider[] = ["claude", "codex"];

export function Subscriptions({
  signedOut,
  loaded,
}: {
  signedOut: () => void;
  loaded: (accounts: Account[]) => void;
}) {
  const title = useId();
  const [accounts, setAccounts] = useState<Account[]>();
  const [cleanupFailed, setCleanupFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  // "here" is the answer of a server that cannot hold subscriptions.
  const [failure, setFailure] = useState<"" | "here" | "load">("");
  const [work, setWork] = useState<Partial<Record<Provider, Work>>>({});
  const [errors, setErrors] = useState<Partial<Record<Provider, string>>>({});
  const [leaving, setLeaving] = useState<Provider>();
  const alive = useRef(true);
  const latest = useRef(0);
  const attempts = useRef(new Map<Provider, string>());
  const cancelled = useRef(new Set<string>());
  const expired = useRef(signedOut);
  expired.current = signedOut;

  async function load() {
    const turn = ++latest.current;
    setLoading(true);
    let next: Account[] | undefined;
    let problem: "" | "here" | "load" = "load";
    try {
      const response = await fetch(url, { credentials: "same-origin" });
      if (!alive.current || turn !== latest.current) return;
      if (response.status === 401) return expired.current();
      if (response.status === 404) problem = "here";
      else if (response.ok) {
        const body = await response.json();
        if (Array.isArray(body?.accounts)) {
          if (!alive.current || turn !== latest.current) return;
          next = body.accounts;
          setCleanupFailed(body.cleanupFailed === true);
          problem = "";
        }
      }
    } catch {}
    if (!alive.current || turn !== latest.current) return;
    // A failed refresh keeps the last known accounts on screen.
    if (next) setAccounts(next);
    loaded(next ?? []);
    setFailure(problem);
    setLoading(false);
  }

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, []);

  // A sign-in this view is not waiting for: look again until it settles.
  const waiting = accounts?.some(
    (a) => a.state === "busy" && !work[a.provider],
  );
  useEffect(() => {
    if (!waiting || loading) return;
    const timer = setTimeout(() => void load(), 3000);
    return () => clearTimeout(timer);
  }, [waiting, loading, accounts]);

  // Null on success, otherwise the reason to show.
  async function post(body: Record<string, string>): Promise<string | null> {
    try {
      const response = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 401) {
        if (alive.current) expired.current();
        return "";
      }
      if (response.ok) return null;
      const reply = await response.json().catch(() => null);
      return typeof reply?.error === "string" && reply.error
        ? reply.error
        : "MergeYard could not do this. Try again.";
    } catch {
      return "MergeYard did not answer. Check that it is running and try again.";
    }
  }
  const mark = (provider: Provider, kind?: Work) =>
    setWork((all) => ({ ...all, [provider]: kind }));
  const report = (provider: Provider, message?: string | null) =>
    setErrors((all) => ({ ...all, [provider]: message || undefined }));

  async function act(provider: Provider, kind: Work, extra = {}) {
    report(provider);
    mark(provider, kind);
    const problem = await post({ action: kind, provider, ...extra });
    if (!alive.current) return;
    mark(provider);
    report(provider, problem);
    await load();
  }

  async function login(provider: Provider) {
    const attempt = crypto.randomUUID();
    attempts.current.set(provider, attempt);
    report(provider);
    mark(provider, "login");
    // The server answers only when the sign-in has ended.
    const problem = await post({ action: "login", provider, attempt });
    attempts.current.delete(provider);
    if (!alive.current) return;
    mark(provider);
    if (!cancelled.current.delete(attempt)) report(provider, problem);
    await load();
  }

  async function cancel(provider: Provider, attempt: string) {
    cancelled.current.add(attempt);
    report(provider);
    const owned = work[provider] === "login";
    if (!owned) mark(provider, "cancel");
    const problem = await post({ action: "cancel", provider, attempt });
    if (!alive.current) return;
    if (problem) {
      cancelled.current.delete(attempt);
      report(provider, problem);
    } else if (!owned) cancelled.current.delete(attempt);
    if (!owned) {
      mark(provider);
      await load();
    }
  }

  function row(a: Account) {
    const { name, tool, setup } = about[a.provider];
    const doing = work[a.provider];
    const signing =
      doing === "login" || doing === "cancel" || (a.state === "busy" && !doing);
    const attempt = attempts.current.get(a.provider) ?? a.attempt;
    const who = [a.email, a.plan].filter(Boolean).join(" · ");
    const error = errors[a.provider];
    const forget = a.state === "unavailable";
    const label = (verb: string) => verb + " · " + name;
    let status: string;
    let tone = "";
    if (signing)
      status = attempt ? "Waiting for you to sign in" : "Account in use";
    else if (a.state === "connected") {
      status = who || "Connected";
      tone = "ok";
    } else if (a.state === "confirm") status = who || "Signed-in account found";
    else if (a.state === "missing") status = tool + " is not installed";
    else if (a.state === "unavailable") {
      status = "Cannot be checked";
      tone = "warn";
    } else status = "Not signed in";
    return (
      <li key={a.provider} aria-busy={!!doing || signing}>
        <div className="subsText">
          <h3>
            {name} <span>({tool})</span>
          </h3>
          <p className={"subsState " + tone} role="status">
            {status}
          </p>
          {signing && attempt ? (
            <p>
              {tool} was opened to sign you in. Finish in your browser, then
              come back here.
            </p>
          ) : a.state === "confirm" ? (
            <p>Confirm this account for your personal requests on this Mac.</p>
          ) : a.provider === "claude" &&
            leaving !== a.provider &&
            (a.state === "connected" || a.state === "signedOut") ? (
            <p>
              For Assistant, reviews and agents that write code in project VMs.
              A sign-in is valid for one year and only allows using the model.
            </p>
          ) : a.state === "missing" ? (
            <p>
              Install {tool} on this Mac, then check again. See{" "}
              <code>{setup}</code>
            </p>
          ) : (
            leaving === a.provider && (
              <p>
                {forget
                  ? "This removes the local profile. The credential may remain in Keychain and the provider session may stay active."
                  : "New requests stop. Active requests finish before MergeYard disconnects this account on this Mac." +
                    (a.provider === "claude"
                      ? " Agents can no longer write code. To also end the access at Anthropic, revoke it in your Claude account settings."
                      : "")}
              </p>
            )
          )}
          {a.problem && <p className="subsProblem">{a.problem}</p>}
          {error && <p role="alert">{error}</p>}
          {a.program && a.state !== "connected" && (
            <p className="subsPath" title={a.program}>
              {a.program}
            </p>
          )}
        </div>
        <div className="subsActions">
          {signing ? (
            attempt ? (
              <button
                aria-label={label("Cancel sign-in")}
                disabled={doing === "cancel" || cancelled.current.has(attempt)}
                onClick={() => void cancel(a.provider, attempt)}
              >
                Cancel
              </button>
            ) : (
              <small>Checking account…</small>
            )
          ) : a.state === "missing" ? (
            <button
              aria-label={label("Check again")}
              disabled={loading}
              onClick={() => void load()}
            >
              Check again
            </button>
          ) : a.state === "signedOut" ? (
            <button
              className="primary"
              aria-label={label("Sign in")}
              disabled={!!doing}
              onClick={() => void login(a.provider)}
            >
              Sign in
            </button>
          ) : leaving === a.provider ? (
            <>
              <button
                aria-label={label(
                  forget ? "Confirm removal" : "Confirm disconnect",
                )}
                disabled={!!doing}
                onClick={() => {
                  setLeaving(undefined);
                  void act(a.provider, forget ? "forget" : "disconnect");
                }}
              >
                {forget ? "Remove from Mac" : "Disconnect"}
              </button>
              <button
                aria-label={label("Keep")}
                onClick={() => setLeaving(undefined)}
              >
                Keep
              </button>
            </>
          ) : (
            <>
              {a.state === "unavailable" && (
                <button
                  aria-label={label("Check again")}
                  disabled={loading}
                  onClick={() => void load()}
                >
                  Check again
                </button>
              )}
              {a.state === "confirm" &&
                (a.identity ? (
                  <button
                    className="primary"
                    aria-label={label("Use this account")}
                    disabled={!!doing}
                    onClick={() =>
                      void act(a.provider, "confirm", { identity: a.identity })
                    }
                  >
                    Use this account
                  </button>
                ) : (
                  <button
                    aria-label={label("Check again")}
                    disabled={loading}
                    onClick={() => void load()}
                  >
                    Check again
                  </button>
                ))}
              <button
                aria-label={label(
                  forget ? "Remove local profile" : "Disconnect",
                )}
                disabled={!!doing}
                onClick={() => setLeaving(a.provider)}
              >
                {forget
                  ? "Remove local profile"
                  : doing === "disconnect"
                    ? "Disconnecting…"
                    : "Disconnect"}
              </button>
            </>
          )}
        </div>
      </li>
    );
  }

  const known = order.flatMap(
    (provider) => accounts?.find((a) => a.provider === provider) ?? [],
  );
  return (
    <section className="subs" aria-labelledby={title}>
      {cleanupFailed && (
        <p className="subsNote" role="alert">
          A previous profile could not sign out. Check the official program and
          restart the engine to retry. Check the provider for a remaining
          session.
        </p>
      )}
      <div className="subsHead">
        <h2 id={title}>Personal subscriptions</h2>
        <p>
          Sign in through the official program on this Mac. Signing out of
          MergeYard disconnects this device’s accounts.
        </p>
      </div>
      {failure === "here" ? (
        <p className="subsNote">
          Not available on this server. Personal subscriptions can be connected
          only in the MergeYard app on a Mac.
        </p>
      ) : (
        <>
          {failure === "load" && (
            <p className="subsNote" role="alert">
              Cannot read subscription status.{" "}
              <button disabled={loading} onClick={() => void load()}>
                Try again
              </button>
            </p>
          )}
          {known.length > 0 ? (
            <ul role="list">{known.map(row)}</ul>
          ) : (
            !failure && (
              <p className="subsNote" role="status">
                {loading
                  ? "Checking subscriptions…"
                  : "No subscriptions to show."}
              </p>
            )
          )}
        </>
      )}
    </section>
  );
}
