import { useEffect, useId, useState } from "react";
import type { Snapshot } from "./app";
import {
  agentProviders,
  knownModels,
  type AgentProvider,
  type OfferedModel,
} from "./model";
import { AgentInstall } from "./AgentInstall";
import { GitHubCliMissing, lacksGitHubCli } from "./GitHubCli";
import { AgentSignIn } from "./AgentSignIn";
import { CopyField } from "./CopyField";
import { addressOf } from "./GitSource";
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
  /** The ways that it has to run jobs, as JSON. Earlier programs do not say. */
  ways?: string | null;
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
/** What it says instead of its programs while it can run nothing. */
const missing = (c: Computer) =>
  c.info.startsWith("Install ") || !!waysOf(c)?.every((w) => w.problem);
/** A way to run jobs, in the words of the computer. */
export type Way = {
  id: string;
  name: string;
  /** What it is called where somebody chooses between the ways. */
  title?: string;
  recommended?: boolean;
  about: string;
  /** Why it cannot be used now. */
  problem?: string;
  /** What Assistant could do there about it, once somebody approves that. */
  remedy?: string;
  /** It has the agents itself, whatever is installed on the computer. */
  agents: boolean;
  /** A job for a project on GitHub does not find GitHub CLI there. */
  lacksGh?: boolean;
  /** Assistant may work in it for a job that runs in another way. */
  outside?: boolean;
  /** Names the sign that stands for it. */
  sign?: string;
  fields: {
    id: string;
    name: string;
    about: string;
    kind: "text" | "lines" | "switch";
    /** What stands in an empty field. */
    example: string;
    /** The switch that has to be on for it. */
    when?: string;
    /** The label of a button that deletes what this switch keeps. */
    clear?: string;
    /** This switch is on until somebody turns it off. */
    on?: boolean;
  }[];
};
/** The first one is the usual one. */
export const waysOf = (c: Computer): Way[] | undefined =>
  c.ways ? JSON.parse(c.ways) : undefined;
/** No job there uses what is installed on the computer. */
const ownAgents = (c: Computer) => !!waysOf(c)?.every((w) => w.agents);
type Reported = {
  id: AgentProvider;
  /** The program says that nobody is signed in. */
  signedOut?: boolean;
  /** The program says that somebody is. Earlier programs say neither. */
  signedIn?: boolean;
  computerAccount?: boolean;
  accountProblem?: string;
  models?: OfferedModel[];
};
const reported = (c: Computer): Reported[] | undefined =>
  c.agents ? JSON.parse(c.agents) : undefined;
/** The agents of a computer, or nothing where it does not say. */
export const agentsOf = (c: Computer) =>
  ownAgents(c)
    ? (Object.keys(agentProviders) as AgentProvider[])
    : reported(c)?.map((a) => a.id);
/** What a computer says about an agent of its own. It is null where the agent is
 * missing, and undefined where the computer does not say. */
export function agentAt(c: Computer, provider: AgentProvider) {
  const all = reported(c);
  return all && (all.find((a) => a.id === provider) ?? null);
}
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
  if (ownAgents(computer)) {
    const names = waysOf(computer)!.map((w) => w.name);
    return <p>{names.join(" · ")} · Brings the agents along</p>;
  }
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
      {without.map((c) => (
        <AgentInstall key={c.id} computer={c} provider={provider} />
      ))}
      {closed.map((c) => (
        <AgentSignIn key={c.id} computer={c} provider={provider} />
      ))}
    </>
  );
}
/** Where the jobs of a project run. A single computer needs no choice. */
export function computerOf(
  snapshot: Snapshot,
  project?: { computer?: string | null; source?: unknown } | null,
) {
  const all = snapshot.computers ?? [];
  if (project?.computer) return all.find((c) => c.id === project.computer);
  // A sign-in that was entered for one computer is not for another.
  return all.length === 1 && !project?.source ? all[0] : undefined;
}

/** Creates a single-use code and shows the command for the new computer. */
export function ConnectComputer({
  snapshot,
  busy,
  send,
  repo,
  close,
}: Props & {
  /** Fixed in the setup of a project, or the address of a new one. Otherwise
   * there is a choice. */
  repo?: string;
  close?: () => void;
}) {
  const id = useId();
  const all = snapshot.projects.map((p) => p.repo);
  // One that is not on GitHub is known there by its address.
  const place = (repo: string) => {
    const address =
      snapshot.projects.find((p) => p.repo === repo)?.source?.url ?? repo;
    return /^[\w@:/.+~-]+$/.test(address) ? address : "'" + address + "'";
  };
  const [chosen, choose] = useState(repo ? [repo] : all);
  const [containers, setContainers] = useState(false);
  const [docker, setDocker] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  // The code works for 15 minutes.
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(""), 15 * 60000);
    return () => clearTimeout(timer);
  }, [code]);
  const limits = !containers
    ? []
    : ["--only-containers", ...(docker ? ["--allow-docker"] : [])];
  const command = [
    "mergeyard connect",
    ...limits,
    location.origin,
    code,
    ...chosen.map(place),
  ].join(" ");
  return (
    <div className="connect">
      <p>
        {containers
          ? "Each job runs in a container of its own on this computer. It does not see the files there and can use the network."
          : "Agents work on this computer with the rights of the user who connects it. They can read that user’s files and use the network. A user account of its own for MergeYard keeps other files out of reach."}
      </p>
      <fieldset disabled={!!code}>
        <legend>What jobs may use there</legend>
        <label>
          <input
            type="radio"
            name={id + "limits"}
            checked={!containers}
            onChange={() => setContainers(false)}
          />
          The user’s account, or containers
        </label>
        <label>
          <input
            type="radio"
            name={id + "limits"}
            checked={containers}
            onChange={() => setContainers(true)}
          />
          Only containers
        </label>
        {containers && (
          <label className="connectMore">
            <input
              type="checkbox"
              checked={docker}
              onChange={(e) => setDocker(e.target.checked)}
            />
            Also privileged ones, for projects whose jobs use Docker. Harmful
            code in them could take over the computer.
          </label>
        )}
      </fieldset>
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
              {addressOf(snapshot.projects.find((x) => x.repo === p)!)}
            </label>
          ))}
          {!all.length && <p>Add a project first.</p>}
        </fieldset>
      )}
      {code ? (
        <>
          <ol>
            <li>
              {containers ? (
                <div>
                  Install Docker and MergeYard there, on Linux with{" "}
                  <code>./install.sh --computer</code>. You sign in to the
                  agents later, in the settings of a project.
                </div>
              ) : (
                <div>
                  Install MergeYard, Git and Claude Code or Codex there, on
                  Linux with <code>./install.sh --computer</code>. Sign in with{" "}
                  <code>claude</code> or <code>codex login</code>.
                </div>
              )}
            </li>
            <li>
              <label htmlFor={id}>Run this command in its terminal</label>
              <CopyField id={id} value={command} />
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
                  (agentsOf(c) ?? []).map((id) => (
                    <div key={id} className="signInRow">
                      <p>
                        {agentProviders[id]}
                        {signedOut(c, id) ? " is not signed in." : " sign-in"}
                      </p>
                      <AgentSignIn
                        computer={c}
                        provider={id}
                        change={!signedOut(c, id)}
                      />
                    </div>
                  ))}
                {/* One agent is enough. */}
                {online &&
                  agentsOf(c)?.length === 0 &&
                  (Object.keys(agentProviders) as AgentProvider[]).map((id) => (
                    <AgentInstall key={id} computer={c} provider={id} />
                  ))}
                {online &&
                  snapshot.projects.some(
                    (p) =>
                      computerOf(snapshot, p)?.id === c.id &&
                      lacksGitHubCli(c, p),
                  ) && <GitHubCliMissing computer={c} />}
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
