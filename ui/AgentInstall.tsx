import { useEffect, useState } from "react";
import { request, type State } from "./AgentSignIn";
import { agentProviders, type AgentProvider } from "./model";
import "./agent-sign-in.css";

/** Installs an agent's program or GitHub CLI on a computer. What stands around
 * it changes by itself once the computer says that it has the program. */
export function AgentInstall({
  computer,
  provider,
}: {
  computer: { id: string; name: string };
  provider: AgentProvider | "gh";
}) {
  const [id, setId] = useState("");
  const [state, setState] = useState<State>();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const optional = provider === "gh";
  const name = optional ? "GitHub CLI" : agentProviders[provider];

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

  async function start() {
    setStarting(true);
    setError("");
    setState(undefined);
    try {
      const reply = await request("install", {
        computer: computer.id,
        agent: provider,
      });
      setId(reply.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  }
  function cancel() {
    void request("sign-in/" + id, {}).catch(() => {});
    setId("");
    setState(undefined);
  }

  if (!id)
    return (
      <div className="signIn">
        <button
          type="button"
          className={optional ? undefined : "primary"}
          disabled={starting}
          aria-label={`Install ${name} on ${computer.name}`}
          onClick={() => void start()}
        >
          {error ? "Try again" : `Install ${name}`}
        </button>
        {error && <p role="alert">{error}</p>}
      </div>
    );
  return (
    <div
      className="signIn"
      role="group"
      aria-label={`Installation of ${name} on ${computer.name}`}
    >
      {state?.done ? (
        <p role="status">
          {name} is installed on {computer.name}.
        </p>
      ) : (
        <>
          <p role="status">
            Installing {name} on {computer.name}. This can take a few minutes…
          </p>
          <button type="button" onClick={cancel}>
            Cancel installation
          </button>
        </>
      )}
    </div>
  );
}
