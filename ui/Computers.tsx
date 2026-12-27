import { useEffect, useId, useState } from "react";
import type { Snapshot } from "./app";
import {
  agentProviders,
  knownModels,
  type AgentProvider,
  type OfferedModel,
} from "./model";
import { AgentSignIn } from "./AgentSignIn";
import "./rows.css";
import "./computers.css";

export type Computer = {
  id: string;
  name: string;
  slots: number;
  seen: number | null;
  /** Its programs, or which one is missing. */
  info: string;
  /** How and where it runs jobs, in its own words. Earlier programs do not say. */
  way: string | null;
  folder: string | null;
  /** The agents that it can run, as JSON. Earlier programs do not say. */
  agents: string | null;
  jobs: number;
};
type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
  conflict?: (reason: string) => void,
  failed?: (reason: string) => void,
) => Promise<void>;
type Props = {
  snapshot: Snapshot;
  busy: boolean;
  send: Send;
};

/** The computer that runs the server itself needs no connection. */
const LOCAL = "local";

export const isOnline = (snapshot: Snapshot, id: string) =>
  !!snapshot.server?.online.includes(id);
const missing = (c: Computer) => c.info.startsWith("Install ");
type Reported = {
  id: AgentProvider;
  /** The program says that nobody is signed in. */
  signedOut?: boolean;
  models?: OfferedModel[];
};
const reported = (c: Computer): Reported[] | undefined =>
  c.agents ? JSON.parse(c.agents) : undefined;
/** The agents of a computer, or nothing where it does not say. */
export const agentsOf = (c: Computer) => reported(c)?.map((a) => a.id);
export const signedOut = (c: Computer, provider: AgentProvider) =>
  !!reported(c)?.some((a) => a.id === provider && a.signedOut);
/** The models that a program offers on any of the computers. */
export function offeredModels(provider: AgentProvider, computers?: Computer[]) {
  const found = new Map<string, OfferedModel>();
  for (const c of computers ?? [])
    for (const m of reported(c)?.find((a) => a.id === provider)?.models ?? [])
      if (!found.has(m.id)) found.set(m.id, m);
  return found.size ? [...found.values()] : knownModels[provider];
}
function AgentsThere({ computer }: { computer: Computer }) {
  const there = agentsOf(computer);
  if (!there) return null;
  return (
    <p>
      {Object.entries(agentProviders)
        .map(
          ([id, name]) =>
            name +
            (there.includes(id as AgentProvider)
              ? signedOut(computer, id as AgentProvider)
                ? " installed, not signed in"
                : " installed"
              : " not installed"),
        )
        .join(" · ")}
    </p>
  );
}
/** Says where a chosen agent cannot run yet. */
export function AgentMissing({
  provider,
  computers,
}: {
  provider: AgentProvider;
  computers?: Computer[];
}) {
  const known = (computers ?? []).filter(agentsOf);
  const without = known.filter((c) => !agentsOf(c)!.includes(provider));
  const closed = known.filter((c) => signedOut(c, provider));
  if (!without.length && !closed.length) return null;
  const name = agentProviders[provider];
  const names = (all: Computer[]) => all.map((c) => c.name).join(", ");
  return (
    <>
      <small role="status">
        {!!without.length &&
          `${name} was not found on ${names(without)}. Work for it waits there until it is installed. `}
        {!!closed.length &&
          `${name} is not signed in on ${names(closed)}, so its work fails there.`}
      </small>
      {closed.map((c) => (
        <AgentSignIn key={c.id} computer={c} provider={provider} />
      ))}
    </>
  );
}
/** Where the jobs of a project run. A single computer needs no choice. */
export function computerOf(snapshot: Snapshot, chosen?: string | null) {
  const all = snapshot.computers ?? [];
  if (chosen) return all.find((c) => c.id === chosen);
  return all.length === 1 ? all[0] : undefined;
}

/** Creates a single-use code and shows the command for the new computer. */
export function ConnectComputer({
  snapshot,
  busy,
  send,
  repo,
  close,
}: Props & {
  /** Fixed in the setup of a project. Otherwise there is a choice. */
  repo?: string;
  close?: () => void;
}) {
  const id = useId();
  const all = snapshot.projects.map((p) => p.repo);
  const [chosen, choose] = useState(repo ? [repo] : all);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  // The code works for 15 minutes.
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(""), 15 * 60000);
    return () => clearTimeout(timer);
  }, [code]);
  const command =
    "mergeyard connect " + [location.origin, code, ...chosen].join(" ");
  return (
    <div className="connect">
      <p>
        Agents work on this computer with the rights of the user who connects
        it. They can read that user’s files and use the network. A user account
        of its own for MergeYard keeps other files out of reach.
      </p>
      {!repo && (
        <fieldset disabled={!!code}>
          <legend>Projects that may run there</legend>
          {all.map((p) => (
            <label key={p}>
              <input
                type="checkbox"
                checked={chosen.includes(p)}
                onChange={(e) =>
                  choose(
                    e.target.checked
                      ? [...chosen, p]
                      : chosen.filter((x) => x !== p),
                  )
                }
              />
              {p}
            </label>
          ))}
          {!all.length && <p>Add a project first.</p>}
        </fieldset>
      )}
      {code ? (
        <>
          <ol>
            <li>
              Install MergeYard, Git and Claude Code or Codex there, on Linux
              with <code>./install.sh --computer</code>. Sign in with{" "}
              <code>claude</code> or <code>codex login</code>.
            </li>
            <li>
              <label htmlFor={id}>Run this command in its terminal</label>
              <div className="connectCommand">
                <input
                  id={id}
                  readOnly
                  value={command}
                  onFocus={(e) => e.target.select()}
                />
                <button
                  type="button"
                  onClick={() =>
                    void navigator.clipboard.writeText(command).then(
                      () => setCopied(true),
                      () => setError("Select the command and copy it."),
                    )
                  }
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </li>
          </ol>
          {location.protocol !== "https:" && (
            <p>
              This server has no HTTPS address, so the command works only on the
              machine that runs the server.
            </p>
          )}
          <p role="status">
            Waiting for the computer. The command works once and for 15 minutes.
          </p>
        </>
      ) : (
        <button
          className="primary"
          disabled={busy || !chosen.length}
          onClick={() => {
            setError("");
            setCopied(false);
            void send(
              "computers/invite",
              {},
              (reply) => setCode(reply.code),
              undefined,
              setError,
            );
          }}
        >
          Create command
        </button>
      )}
      {close && (
        <button type="button" onClick={close}>
          Cancel
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function Computers({ snapshot, busy, send }: Props) {
  const title = useId();
  const all = snapshot.computers ?? [];
  // The form closes by itself once the new computer is there.
  const [adding, setAdding] = useState<number>();
  const open = adding !== undefined && all.length <= adding;
  return (
    <section className="subs computers" aria-labelledby={title}>
      <div className="subsHead">
        <div>
          <h2 id={title}>Computers</h2>
          <p>
            Agents, commands and tests run here. MergeYard keeps the GitHub
            write access, the approvals and the records.
          </p>
        </div>
        {!open && (
          <button className="primary" onClick={() => setAdding(all.length)}>
            Connect computer
          </button>
        )}
      </div>
      {open && (
        <ConnectComputer
          snapshot={snapshot}
          busy={busy}
          send={send}
          close={() => setAdding(undefined)}
        />
      )}
      <ul role="list">
        {!all.length && !open && (
          <li>
            <p>No computer is connected yet. Work waits until one is there.</p>
          </li>
        )}
        {all.map((c) => {
          const online = isOnline(snapshot, c.id);
          const projects = snapshot.projects.filter((p) => p.computer === c.id);
          return (
            <li key={c.id}>
              <div className="subsText">
                <h3>{c.name}</h3>
                <p
                  className={
                    "subsState " +
                    (!online || missing(c) ? "warn" : online ? "ok" : "")
                  }
                >
                  {!online
                    ? "Offline" +
                      (c.seen
                        ? " · Last seen " +
                          new Date(c.seen * 1000).toLocaleString()
                        : "")
                    : missing(c)
                      ? c.info
                      : c.jobs
                        ? c.jobs + (c.jobs === 1 ? " job" : " jobs") + " now"
                        : "Ready"}
                </p>
                {!!c.info && !missing(c) && <p>{c.info}</p>}
                <AgentsThere computer={c} />
                {online &&
                  (agentsOf(c) ?? [])
                    .filter((id) => signedOut(c, id))
                    .map((id) => (
                      <div key={id} className="signInRow">
                        <p>{agentProviders[id]} is not signed in.</p>
                        <AgentSignIn computer={c} provider={id} />
                      </div>
                    ))}
                {projects.length > 0 && (
                  <p>Chosen for {projects.map((p) => p.repo).join(", ")}</p>
                )}
              </div>
              <div className="subsActions">
                <label>
                  Jobs at once
                  <select
                    aria-label={"Jobs at once on " + c.name}
                    disabled={busy}
                    value={c.slots}
                    onChange={(e) =>
                      void send(
                        "computers",
                        { id: c.id, slots: Number(e.target.value) },
                        () => {},
                      )
                    }
                  >
                    {Array.from({ length: 16 }, (_, i) => (
                      <option key={i}>{i + 1}</option>
                    ))}
                  </select>
                </label>
                {c.id !== LOCAL && (
                  <button
                    aria-label={"Remove · " + c.name}
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(
                          "Remove " +
                            c.name +
                            "? Its running jobs stop. It can connect again only with a new command.",
                        )
                      )
                        void send(
                          "computers",
                          { id: c.id, remove: true },
                          () => {},
                        );
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {all.some((c) => c.id !== LOCAL) && (
        <p className="subsNote">
          To allow another project later, run{" "}
          <code>mergeyard allow OWNER/REPO</code> on that computer.
        </p>
      )}
    </section>
  );
}
