import type { Snapshot } from "./app";
import { wayOf } from "./AgentAccount";
import { AgentInstall } from "./AgentInstall";
import type { Computer } from "./Computers";

/** Whether the jobs of a project go without GitHub CLI on this computer. Only
 * one on GitHub has a use for it. An earlier program does not say it. */
export const lacksGitHubCli = (
  computer: Computer,
  project: Snapshot["projects"][number],
) => !project.source && !!wayOf(computer, project)?.lacksGh;

/** Offers to install it. Nothing waits for that. */
export function GitHubCliMissing({ computer }: { computer: Computer }) {
  return (
    <div
      className="signInRow"
      role="group"
      aria-label={"GitHub CLI on " + computer.name}
    >
      <p>
        GitHub CLI is not installed on {computer.name}. It is optional. With it,
        agents work with GitHub faster and make fewer mistakes.
      </p>
      <AgentInstall computer={computer} provider="gh" />
    </div>
  );
}
