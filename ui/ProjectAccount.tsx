import { useEffect, useRef, useState } from "react";
import type { Snapshot } from "./app";
import type { Status } from "./ServerConnections";

export type GitHubAccess = {
  /** The user behind the default tokens. */
  login: string | null;
  /** GitHub's number of that user. */
  user: number | null;
  /** By repository. Missing while it was not checked with the saved values. */
  projects: Record<
    string,
    {
      access:
        "ready" | "unconfirmed" | "refused" | "reads" | "closed" | "unknown";
      /** Without its own account it works as the GitHub App. Null if unknown. */
      app: boolean | null;
      /** An account that can do more. Empty for the default one. */
      better: string | null;
      checked: number;
    }
  >;
};
export type Send = (
  path: string,
  body: unknown,
  done: (value: any) => void,
) => Promise<void>;

export const texts: Record<GitHubAccess["projects"][string]["access"], Status> =
  {
    ready: { text: "Ready", tone: "ok" },
    // GitHub tells what the user may do, but not what this kind of token may.
    unconfirmed: { text: "Write access can’t be confirmed" },
    refused: { text: "Can’t write to this repository", tone: "warn" },
    reads: { text: "Reads only" },
    closed: { text: "Can’t open this repository", tone: "warn" },
    unknown: { text: "GitHub did not answer", tone: "warn" },
  };

/** The name of the account that a project without its own choice uses. */
export function defaultAccount(snapshot: Snapshot, repo: string) {
  const { githubAccess: access, githubApp: app } = snapshot;
  const byApp = app ? access?.projects[repo]?.app : false;
  if (app && byApp) return app.unreadable ? "GitHub App" : app.name;
  const tokens = snapshot.connections?.some(
    (c) => c.key.startsWith("MERGEYARD_GITHUB_") && c.configured,
  );
  // It can still be the app until this is known.
  if (tokens) return (byApp === false && access?.login) || "Default account";
  return app?.name ?? "No account";
}
export function accountName(snapshot: Snapshot, id: string, repo: string) {
  return (
    snapshot.githubAccounts?.find((a) => a.id === id)?.name ??
    defaultAccount(snapshot, repo)
  );
}

/** Asks the server to check something. The answers come with a snapshot. */
export const askCheck = (path: string, body: unknown) =>
  fetch("/api/v1/" + path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
export async function checkProjects(repos?: string[]) {
  const response = await askCheck("github-projects/check", { repos });
  if (!response.ok) throw Error("Could not check the projects. Try again.");
}
/** Checks what is not known yet. The result comes with the next snapshot. */
export function useProjectChecks(snapshot: Snapshot, repos: string[]) {
  const known = snapshot.githubAccess?.projects;
  const missing = known ? repos.filter((repo) => !known[repo]) : [];
  // Once for the same projects and saved values, also if GitHub or the server
  // fails. A change makes the answer to an earlier request worthless.
  const wanted =
    missing.length &&
    JSON.stringify([
      missing,
      snapshot.githubAccounts,
      snapshot.githubApp,
      snapshot.connections,
      snapshot.connectionChecks,
    ]);
  const asked = useRef<string | 0>(0);
  useEffect(() => {
    if (wanted && asked.current !== wanted)
      void checkProjects(missing).catch(() => {});
    asked.current = wanted;
  }, [wanted]);
}

/** Chooses who a project is on GitHub, and says what that allows. */
export function ProjectAccount({
  repo,
  snapshot,
  busy,
  send,
}: {
  repo: string;
  snapshot: Snapshot;
  busy: boolean;
  send: Send;
}) {
  const accounts = snapshot.githubAccounts;
  const own = accounts?.find((a) => a.repos.includes(repo))?.id ?? "";
  const [next, setNext] = useState<string>();
  const found = snapshot.githubAccess?.projects[repo];
  const status = found ? texts[found.access] : { text: "Checking…" };
  const better = found?.better;
  async function choose(account: string) {
    setNext(account);
    await send(
      "github-projects",
      { repos: [repo], account: account || null },
      () => {},
    );
    setNext(undefined);
  }
  if (!accounts)
    return <span className="accountState warn">Accounts cannot be read</span>;
  return (
    <>
      <select
        aria-label={"GitHub account for " + repo}
        disabled={busy}
        value={next ?? own}
        onChange={(e) => void choose(e.target.value)}
      >
        <option value="">
          {defaultAccount(snapshot, repo)}
          {accounts.length > 0 && " (default)"}
        </option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      <span className={"accountState " + (status.tone ?? "")} role="status">
        {status.text}
        {typeof better === "string" && (
          <button disabled={busy} onClick={() => void choose(better)}>
            Use {accountName(snapshot, better, repo)}
          </button>
        )}
      </span>
    </>
  );
}
