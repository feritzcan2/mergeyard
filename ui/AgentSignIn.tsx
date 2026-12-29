import { useEffect, useId, useState } from "react";
import { CopyField } from "./CopyField";
import { agentProviders, type AgentProvider } from "./model";
import "./agent-sign-in.css";

export type State = {
  /** What the computer does before it can ask for anything. */
  step?: string | null;
  url: string | null;
  /** What to enter on that page. Otherwise the page shows a code to paste. */
  code: string | null;
  done: boolean;
  problem: string | null;
};

/** Starts, follows or cancels work on an agent's program. */
export async function request(path: string, body?: unknown) {
  let res;
  try {
    res = await fetch("/api/v1/computers/" + path, {
      ...(body !== undefined && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  } catch {
    throw Error("MergeYard did not answer. Check that it is running.");
  }
  if (res.status === 204) return null;
  const reply = await res.json().catch(() => null);
  if (!res.ok) throw Error(reply?.error || "That did not work. Try again.");
  return reply;
}

/** Signs in an agent's program on a computer, from a browser anywhere. The
 * warning around it goes away by itself once the computer says that it worked. */
export function AgentSignIn({
  computer,
  provider,
  project,
  primary,
}: {
  computer: { id: string; name: string };
  provider: AgentProvider;
  /** Signs in where the jobs of this project run on the computer. */
  project?: string;
  /** Nothing else on the page comes before it. */
  primary?: boolean;
}) {
  const field = useId();
  const [choosing, setChoosing] = useState(false);
  const [id, setId] = useState("");
  const [state, setState] = useState<State>();
  const [pasted, setPasted] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const name = agentProviders[provider];

  useEffect(() => {
    if (!id || state?.done) return;
    let left = false;
    const timer = setTimeout(async () => {
      try {
        const next: State = await request("sign-in/" + id);
        if (left) return;
        setState(next);
        if (next.problem) {
          setId("");
          setError(next.problem);
        }
      } catch (e) {
        if (left) return;
        setId("");
        setError((e as Error).message);
      }
    }, 1000);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [id, state]);

  async function start(account?: "subscription" | "console") {
    setChoosing(false);
    setError("");
    setState(undefined);
    setPasted("");
    setSent(false);
    try {
      const reply = await request("sign-in", {
        computer: computer.id,
        agent: provider,
        account,
        project,
      });
      setId(reply.id);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function answer() {
    if (!pasted.trim() || sent) return;
    setSent(true);
    setError("");
    try {
      await request("sign-in/" + id, { code: pasted });
      setPasted("");
    } catch (e) {
      setSent(false);
      setError((e as Error).message);
    }
  }
  function cancel() {
    void request("sign-in/" + id, {}).catch(() => {});
    setId("");
    setState(undefined);
  }

  if (choosing)
    return (
      <div
        className="signIn"
        role="group"
        aria-label={`Account for ${name} on ${computer.name}`}
      >
        <p>Which account should every job on {computer.name} use?</p>
        <button type="button" onClick={() => void start("subscription")}>
          Claude subscription
        </button>
        <p className="signInNote">
          Pro, Max, Team or Enterprise. A Pro or Max plan is meant for one
          person’s own use.
        </p>
        <button type="button" onClick={() => void start("console")}>
          Anthropic Console
        </button>
        <p className="signInNote">
          Your organization pays for what the jobs use.
        </p>
        <button type="button" onClick={() => setChoosing(false)}>
          Cancel sign-in
        </button>
      </div>
    );
  if (!id)
    return (
      <div className="signIn">
        <button
          type="button"
          className={primary ? "primary" : undefined}
          aria-label={`Sign in to ${name} on ${computer.name}`}
          onClick={() => {
            if (provider !== "claude") return void start();
            setError("");
            setChoosing(true);
          }}
        >
          {error ? "Try again" : "Sign in"}
        </button>
        {error && <p role="alert">{error}</p>}
      </div>
    );
  return (
    <div
      className="signIn"
      role="group"
      aria-label={`Sign-in to ${name} on ${computer.name}`}
    >
      {state?.done ? (
        <p role="status">
          {name} is signed in on {computer.name}.
        </p>
      ) : !state?.url ? (
        <p role="status">
          Opening the sign-in on {computer.name}
          {state?.step && ": " + state.step}…
        </p>
      ) : sent ? (
        <p role="status">Checking the code on {computer.name}…</p>
      ) : (
        <ol>
          <li>
            <label htmlFor={field + "page"}>
              Open this sign-in page in any browser
            </label>
            <CopyField
              id={field + "page"}
              value={state.url}
              action="Copy link"
            />
          </li>
          {state.code ? (
            <li>
              Enter this code there: <code>{state.code}</code>
            </li>
          ) : (
            <li>
              <label htmlFor={field}>Paste the code that it shows</label>
              <div className="signInCode">
                <input
                  id={field}
                  value={pasted}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setPasted(e.target.value)}
                  // It can stand inside the form of an agent.
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    void answer();
                  }}
                />
                <button
                  type="button"
                  disabled={!pasted.trim()}
                  onClick={() => void answer()}
                >
                  Continue
                </button>
              </div>
            </li>
          )}
        </ol>
      )}
      {!state?.done && (
        <p className="signInNote">
          Every job on {computer.name} then works with this account.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {!state?.done && (
        <button type="button" onClick={cancel}>
          Cancel sign-in
        </button>
      )}
    </div>
  );
}
