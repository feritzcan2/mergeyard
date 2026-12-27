import { useEffect, useRef, useState } from "react";
import type { Snapshot } from "./app";
import type { Status } from "./ServerConnections";

export type GitHubAccess = {
  /** The user behind the default tokens. */
  login: string | null;
  /** By repository. Missing while it was not checked with the saved values. */
  projects: Record<
    string,
    {
      access:
        "ready" | "unconfirmed" | "refused" | "reads" | "closed" | "unknown";
      /** The GitHub App gives it. */
      app: boolean;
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

const texts: Record<GitHubAccess["projects"][string]["access"], Status> = {
  ready: { text: "Ready", tone: "ok" },
  // GitHub tells what the user may do, but not what this kind of token may.
  unconfirmed: { text: "Can read · Write access not confirmed" },
  refused: { text: "Can read, but not write", tone: "warn" },
  reads: { text: "Can only read · No publication token" },
  closed: { text: "No access to this repository", tone: "warn" },
  unknown: { text: "GitHub did not answer", tone: "warn" },
};

/** The name of the account that a project without its own choice uses. */
export function defaultAccount(snapshot: Snapshot, repo?: string) {
  const { githubAccess: access, githubApp: app } = snapshot;
  if (app && repo && access?.projects[repo]?.app)
    return app.unreadable ? "GitHub App" : app.name;
  const tokens = snapshot.connections?.some(
    (c) => c.key.startsWith("MERGEYARD_GITHUB_") && c.configured,
  );
  if (tokens) return access?.login ?? "Default account";
  return app?.name ?? "No account";
}
export function accountName(snapshot: Snapshot, id: string, repo?: string) {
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
  const wanted = missing.join(" ");
  // Once for the same projects, also if GitHub or the server fails.
  const asked = useRef("");
  useEffect(() => {
    if (wanted && asked.current !== wanted)
      void checkProjects(wanted.split(" ")).catch(() => {});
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
          {accounts.length > 0 && " · Default"}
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
