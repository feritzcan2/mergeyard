import { useId, useState } from "react";
import type { GitHubAppInfo } from "./GitHubApp";
import { GitHubAccounts, type GitHubAccount } from "./GitHubAccounts";
import {
  checked,
  ConnectionRow,
  count,
  type Connection,
  type ConnectionChecks,
  type Service,
} from "./ServerConnections";

const READ = "MERGEYARD_GITHUB_TOKEN";
const WRITE = "MERGEYARD_GITHUB_WRITE_TOKEN";
type Projects = {
  repo: string;
  name?: string | null;
  enabled: number | null;
}[];

/** GitHub with the server's own app, access tokens or both. */
export function githubService(
  connections: Connection[],
  checks: ConnectionChecks,
  projects: Projects,
  app: GitHubAppInfo | null,
): Service {
  const has = (key: string) =>
    connections.some((c) => c.key === key && c.configured);
  return {
    id: "github",
    name: "GitHub",
    use: "Reads pull requests and code. Publishing is optional.",
    app,
    installed: checks.app?.state === "ok",
    fields: [
      {
        key: READ,
        label: "Read-only token",
        hint: "Fine-grained token with read access to Contents and Pull requests. Add Deployments if a workflow checks them.",
        source: "https://github.com/settings/personal-access-tokens",
      },
      {
        key: WRITE,
        label: "Publication token (optional)",
        hint: "Separate token with write access to Contents and Pull requests. Agents of projects with automation on receive it and can use all that it allows. The check confirms the account, not write access.",
      },
    ],
    removals: [
      {
        label: "Remove read token",
        keys: [READ],
        impact:
          "MergeYard can no longer read private repositories. Monitored now: " +
          count(projects.filter((p) => p.enabled).length, "project") +
          ".",
      },
      {
        label: "Remove publication token",
        keys: [WRITE],
        impact:
          "MergeYard can no longer publish to GitHub. Publishing now: " +
          count(projects.filter((p) => p.enabled).length, "project") +
          ".",
      },
    ],
    status: [
      ...(app
        ? [
            app.unreadable
              ? ({
                  text: "GitHub App · Cannot be read",
                  tone: "warn",
                } as const)
              : {
                  ...checked(checks.app),
                  text: "GitHub App · " + checked(checks.app).text,
                },
          ]
        : []),
      ...(has(READ)
        ? [checked(checks.read)]
        : app
          ? []
          : [
              has(WRITE)
                ? ({ text: "Read token missing", tone: "warn" } as const)
                : { text: "Not connected · Public repositories only" },
            ]),
      ...(has(WRITE)
        ? [
            {
              ...checked(checks.publish),
              text: "Publishing · " + checked(checks.publish).text,
            },
          ]
        : []),
    ],
  };
}

/** Integrations · GitHub. */
export function GitHub({
  connections,
  checks,
  projects,
  app,
  accounts,
  refresh,
  signedOut,
}: {
  connections: Connection[];
  checks: ConnectionChecks;
  projects: Projects;
  app: GitHubAppInfo | null;
  accounts: GitHubAccount[] | null;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const title = useId();
  const fresh =
    !app &&
    accounts?.length === 0 &&
    !connections.some(
      (c) => (c.key === READ || c.key === WRITE) && c.configured,
    );
  const [open, setOpen] = useState(fresh);
  // The default access does nothing for projects that chose an account.
  const others = projects.filter(
    (p) => !accounts?.some((a) => a.repos.includes(p.repo)),
  );
  return (
    <section className="subs conns" aria-labelledby={title}>
      <div className="subsHead">
        <h2 id={title}>Connection</h2>
        <p>
          Used by all projects that have no other account below. Credentials are
          stored in owner-only files here and are never shown again.
        </p>
      </div>
      <ul role="list">
        <ConnectionRow
          service={githubService(connections, checks, others, app)}
          find={(key) => connections.find((c) => c.key === key)}
          open={open}
          toggle={setOpen}
          refresh={refresh}
          signedOut={signedOut}
          autoFocus={!fresh}
        />
        <GitHubAccounts
          accounts={accounts}
          adding={!fresh}
          projects={projects}
          refresh={refresh}
          signedOut={signedOut}
        />
      </ul>
    </section>
  );
}
