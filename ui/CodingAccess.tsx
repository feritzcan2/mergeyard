import { useEffect, useRef, useState } from "react";
import type { Connection } from "./ServerConnections";

const name = "Claude Code for coding";

/** One browser sign-in that lets Claude Code work in the project VMs. */
export function CodingAccess({
  connection,
  refresh,
  signedOut,
}: {
  connection: Connection;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const [work, setWork] = useState<"signing" | "removing">();
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController>(undefined);
  // The sign-in lives as long as its request.
  useEffect(() => () => request.current?.abort(), []);

  async function send(kind: "signing" | "removing") {
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setLeaving(false);
    setWork(kind);
    try {
      const signing = kind === "signing";
      const response = await fetch(
        "/api/v1/" + (signing ? "coding-token" : "connections"),
        {
          method: "POST",
          credentials: "same-origin",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: signing
            ? undefined
            : JSON.stringify({ key: connection.key, value: null }),
        },
      );
      if (response.status === 401) return signedOut();
      if (!response.ok) {
        const reply = await response.json().catch(() => null);
        setError(reply?.error || "MergeYard could not do this. Try again.");
      }
    } catch {
      if (!controller.signal.aborted)
        setError(
          "MergeYard did not answer. Check that it is running and try again.",
        );
    }
    await refresh().catch(() => {});
    setWork(undefined);
  }
  const { configured, managed } = connection;
  const signing = work === "signing";
  return (
    <section className="subs conns" aria-label="Coding access">
      <ul role="list">
        <li aria-busy={!!work}>
          <div className="subsText">
            <h3>{name}</h3>
            <p
              className={"subsState " + (configured && !signing ? "ok" : "")}
              role="status"
            >
              {signing
                ? "Waiting for you to sign in"
                : configured
                  ? "Connected"
                  : "Not connected"}
            </p>
            <p>
              {signing
                ? "Claude Code opened your browser. Approve access there, then come back here."
                : leaving
                  ? "Agents can no longer write code with your subscription. To also end the access at Anthropic, revoke it in your Claude account settings."
                  : "Lets agents write code in project VMs with your Claude subscription. Sign in once more for this. The access is valid for one year and only allows using the model."}
            </p>
            {error && <p role="alert">{error}</p>}
          </div>
          <div className="subsActions">
            {managed ? (
              <small>Managed by server environment</small>
            ) : signing ? (
              <button
                aria-label={"Cancel sign-in · " + name}
                onClick={() => request.current?.abort()}
              >
                Cancel
              </button>
            ) : leaving ? (
              <>
                <button
                  aria-label={"Confirm disconnect · " + name}
                  onClick={() => void send("removing")}
                >
                  Disconnect
                </button>
                <button
                  aria-label={"Keep · " + name}
                  onClick={() => setLeaving(false)}
                >
                  Keep
                </button>
              </>
            ) : (
              <>
                <button
                  className={configured ? undefined : "primary"}
                  aria-label={
                    (configured ? "Sign in again" : "Sign in") + " · " + name
                  }
                  disabled={!!work}
                  onClick={() => void send("signing")}
                >
                  {configured ? "Sign in again" : "Sign in"}
                </button>
                {configured && (
                  <button
                    aria-label={"Disconnect · " + name}
                    disabled={!!work}
                    onClick={() => setLeaving(true)}
                  >
                    Disconnect
                  </button>
                )}
              </>
            )}
          </div>
        </li>
      </ul>
    </section>
  );
}
