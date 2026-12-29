import type { Snapshot } from "./app";
import { AgentInstall } from "./AgentInstall";
import { AgentSignIn } from "./AgentSignIn";
import { agentAt, waysOf, type Computer } from "./Computers";
import { agentProviders, type AgentProvider } from "./model";
import { choiceOf, triedOf } from "./RunsIn";
import "./agent-sign-in.css";

/** The way in which the jobs of a project run on this computer. */
export function wayOf(
  computer: Computer,
  project?: Snapshot["projects"][number],
) {
  const ways = waysOf(computer);
  const chosen = choiceOf(project)?.way;
  return chosen ? ways?.find((w) => w.id === chosen) : ways?.[0];
}
/** Where the jobs of a project find an agent, and what is known about it there. */
function lookUp(
  computer: Computer,
  provider: AgentProvider,
  project?: Snapshot["projects"][number],
) {
  const way = wayOf(computer, project);
  // Such a way has agents and sign-ins of its own. Only a test looks at them.
  const apart = !!way?.agents;
  const there = agentAt(computer, provider);
  return {
    apart,
    there,
    place: apart
      ? `${computer.name} (${way.name.toLowerCase()})`
      : computer.name,
    found: apart
      ? triedOf(project)?.agents?.find((a) => a.id === provider)
      : there,
  };
}
/** Whether it is certain that the agent cannot work there yet. */
export function agentLacks(
  computer: Computer,
  provider: AgentProvider,
  project?: Snapshot["projects"][number],
) {
  const { apart, there, found } = lookUp(computer, provider, project);
  return (!apart && there === null) || !!found?.signedOut;
}
/** Says whether an agent is ready where the jobs of a project run, and
 * installs it and signs it in there. */
export function AgentAccount({
  provider,
  computer,
  project,
  primary,
}: {
  provider: AgentProvider;
  /** It is online. */
  computer: Computer;
  project?: Snapshot["projects"][number];
  /** Nothing else on the page comes before it. */
  primary?: boolean;
}) {
  const name = agentProviders[provider];
  const { apart, there, place, found } = lookUp(computer, provider, project);

  // It takes a moment after the computer has connected.
  if (!apart && there === undefined && !computer.way)
    return (
      <p className="agentAccount" role="status">
        Checking {name} on {place}…
      </p>
    );
  if (!apart && there === null)
    return (
      <div>
        <p className="agentAccount warn" role="status">
          {name} was not found on {place}. Work for it waits there until it is
          installed.
        </p>
        <AgentInstall
          key={provider + computer.id}
          computer={computer}
          provider={provider}
        />
      </div>
    );
  if (found?.signedIn)
    return (
      <div>
        <p className="agentAccount ok" role="status">
          {found.computerAccount
            ? `${name} uses this computer's account in ${place}.`
            : `${name} is signed in on ${place}.`}
        </p>
        <AgentSignIn
          key={provider + computer.id}
          computer={{ id: computer.id, name: place }}
          provider={provider}
          project={project?.repo}
          change
        />
      </div>
    );
  return (
    <div>
      <p className="agentAccount warn" role="status">
        {found?.signedOut
          ? `${name} is not signed in on ${place}, so its work fails there.`
          : `MergeYard does not know yet whether ${name} is signed in on ${place}.`}
      </p>
      {found?.accountProblem && (
        <p className="agentAccount warn">{found.accountProblem}</p>
      )}
      <AgentSignIn
        key={provider + computer.id}
        computer={{ id: computer.id, name: place }}
        provider={provider}
        project={project?.repo}
        primary={primary}
      />
    </div>
  );
}
