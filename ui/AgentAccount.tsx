import type { Snapshot } from "./app";
import { AgentSignIn } from "./AgentSignIn";
import { agentAt, waysOf, type Computer } from "./Computers";
import { agentProviders, type AgentProvider } from "./model";
import { choiceOf, triedOf } from "./RunsIn";
import "./agent-sign-in.css";

/** Says whether an agent is signed in where the jobs of a project run, and
 * signs it in there. */
export function AgentAccount({
  provider,
  computer,
  project,
}: {
  provider: AgentProvider;
  /** It is online. */
  computer: Computer;
  project: Snapshot["projects"][number];
}) {
  const name = agentProviders[provider];
  const ways = waysOf(computer);
  const chosen = choiceOf(project)?.way;
  const way = chosen ? ways?.find((w) => w.id === chosen) : ways?.[0];
  // Such a way has agents and sign-ins of its own. Only a test looks at them.
  const apart = !!way?.agents;
  const place = apart
    ? `${computer.name} (${way.name.toLowerCase()})`
    : computer.name;
  const there = agentAt(computer, provider);
  const found = apart
    ? triedOf(project)?.agents?.find((a) => a.id === provider)
    : there;

  // It takes a moment after the computer has connected.
  if (!apart && there === undefined && !computer.way)
    return (
      <p className="agentAccount" role="status">
        Checking {name} on {place}…
      </p>
    );
  if (!apart && there === null)
    return (
      <p className="agentAccount warn" role="status">
        {name} was not found on {place}. Work for it waits there until it is
        installed.
      </p>
    );
  if (found?.signedIn)
    return (
      <p className="agentAccount ok" role="status">
        {name} is signed in on {place}.
      </p>
    );
  return (
    <div>
      <p className="agentAccount warn" role="status">
        {found?.signedOut
          ? `${name} is not signed in on ${place}, so its work fails there.`
          : `MergeYard does not know yet whether ${name} is signed in on ${place}.`}
      </p>
      <AgentSignIn
        key={provider + computer.id}
        computer={{ id: computer.id, name: place }}
        provider={provider}
        project={project.repo}
      />
    </div>
  );
}
