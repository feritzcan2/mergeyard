import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Snapshot } from "./app";
import { AccountRow, Avatar, tokenStatus } from "./GitHubAccounts";
import { GitHubApp, type GitHubAppInfo } from "./GitHubApp";
import {
  accountName,
  askCheck,
  checkProjects,
  defaultAccount,
  texts,
  useProjectChecks,
  type Send,
} from "./ProjectAccount";
import {
  checked,
  ConnectionRow,
  count,
  type Connection,
  type ConnectionChecks,
  type Service,
} from "./ServerConnections";
import "./github.css";

const READ = "MERGEYARD_GITHUB_TOKEN";
const WRITE = "MERGEYARD_GITHUB_WRITE_TOKEN";
type Projects = { enabled: number | null }[];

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

type Props = {
  snapshot: Snapshot;
  busy: boolean;
  send: Send;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
};

const names = new Intl.ListFormat("en", { type: "conjunction" });
const title = (p: Project) => p.name || p.repo;
type Project = Snapshot["projects"][number];

function groupBy<T>(list: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of list)
    groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

/** Server · GitHub. */
export function GitHub(props: Props) {
  const { snapshot, refresh, signedOut } = props;
  const connections = snapshot.connections ?? [];
  const app = snapshot.githubApp ?? null;
  const tokens = connections.some(
    (c) => (c.key === READ || c.key === WRITE) && c.configured,
  );
  const [open, setOpen] = useState(true);
  if (tokens || app || snapshot.githubAccounts?.length !== 0)
    return <Identities {...props} tokens={tokens} />;
  return (
    <section className="subs conns identities" aria-label="Connect GitHub">
      <ul role="list">
        <ConnectionRow
          service={{
            ...githubService(
              connections,
              snapshot.connectionChecks ?? {},
              snapshot.projects.filter((p) => !p.source),
              app,
            ),
            use: "Agents commit, push and review as the account you connect. You can add more later.",
          }}
          find={(key) => connections.find((c) => c.key === key)}
          open={open}
          toggle={setOpen}
          refresh={refresh}
          signedOut={signedOut}
          autoFocus={false}
          lead={<span className="avatar vacant" aria-hidden="true" />}
        />
      </ul>
    </section>
  );
}

/**
 * Every account with the projects that work as it, like branches in a commit
 * graph. Where a project hangs is who its commits are from.
 */
function Identities({
  snapshot,
  busy,
  send,
  refresh,
  signedOut,
  tokens,
}: Props & { tokens: boolean }) {
  const adder = useRef<HTMLButtonElement>(null);
  const [managing, setManaging] = useState(false);
  const [adding, setAdding] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [moved, setMoved] = useState<string[]>([]);
  const { githubAccounts: accounts, githubAccess: access } = snapshot;
  const projects = snapshot.projects.filter((p) => !p.source);
  const app = snapshot.githubApp ?? null;
  const connections = snapshot.connections ?? [];
  const checks = snapshot.connectionChecks ?? {};
  const known = access?.projects ?? {};
  const has = (key: string) =>
    connections.some((c) => c.key === key && c.configured);
  useProjectChecks(
    snapshot,
    projects.map((p) => p.repo),
  );
  // The name comes with a check. The server forgets it when it restarts.
  const login = access?.login;
  useEffect(() => {
    if (tokens && login === null) void checkProjects([]).catch(() => {});
  }, [tokens, login]);
  // A new app brings its own row.
  useEffect(() => {
    if (app) setAdding(false);
  }, [!app]);

  const groups = groupBy(projects, (p) => {
    const own = accounts?.find((a) => a.repos.includes(p.repo));
    if (own) return own.id;
    const byApp = known[p.repo]?.app;
    if (app && (byApp || (byApp !== false && !tokens))) return "app";
    return tokens ? "default" : "none";
  });
  async function move(repos: string[], account: string) {
    setMoved([]);
    await send("github-projects", { repos, account: account || null }, () =>
      setMoved(repos),
    );
  }
  const branches = (group: string) => (
    <Branches
      projects={groups.get(group) ?? []}
      snapshot={snapshot}
      busy={busy}
      moved={moved}
      move={(repos, account) => void move(repos, account)}
    />
  );

  async function checkAll() {
    setError("");
    setChecking(true);
    try {
      await Promise.all([
        // The server looks for a new installation of the app first.
        askCheck("connections/check", { service: "github" }).then(() =>
          checkProjects(),
        ),
        ...(accounts ?? []).map((a) =>
          askCheck("github-accounts", { id: a.id }),
        ),
      ]);
      await refresh();
    } catch {
      setError("Could not check GitHub. Try again.");
    }
    setChecking(false);
  }
  const times = projects.flatMap((p) => known[p.repo]?.checked ?? []);
  const { app: _, ...service } = githubService(
    connections,
    checks,
    [...(groups.get("default") ?? []), ...(groups.get("app") ?? [])],
    null,
  );
  return (
    <section className="subs conns identities" aria-label="GitHub accounts">
      <div className="identitiesBar">
        <p>A project’s commits and reviews come from the account above it.</p>
        {times.length > 0 && (
          <time>
            Checked{" "}
            {new Date(Math.min(...times) * 1000).toLocaleTimeString([], {
              timeStyle: "short",
            })}
          </time>
        )}
        <button disabled={checking} onClick={() => void checkAll()}>
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!accounts && (
        <p role="alert">
          The saved GitHub accounts cannot be read, so work on GitHub has
          stopped. Make <code>MERGEYARD_GITHUB_ACCOUNTS.secret</code> in the
          server’s data folder readable only for its owner, or delete it and add
          the accounts again.
        </p>
      )}
      <ul role="list">
        {app && (
          <AppRow
            app={app}
            check={checks.app}
            refresh={refresh}
            signedOut={signedOut}
          >
            {branches("app")}
          </AppRow>
        )}
        {tokens && (
          <ConnectionRow
            service={{
              ...service,
              name: login ?? "Default account",
              use: undefined,
              status: !has(READ)
                ? [{ text: "Read token missing", tone: "warn" }]
                : tokenStatus(checks.read, checks.publish, has(WRITE)).map(
                    (s) =>
                      s.tone ? s : { text: s.text + ". Default account." },
                  ),
            }}
            find={(key) => connections.find((c) => c.key === key)}
            open={managing}
            toggle={setManaging}
            refresh={refresh}
            signedOut={signedOut}
            lead={<Avatar name={login ?? "?"} user={access?.user} />}
          >
            {branches("default")}
          </ConnectionRow>
        )}
        {accounts?.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            projects={projects}
            refresh={refresh}
            signedOut={signedOut}
          >
            {branches(account.id)}
          </AccountRow>
        ))}
        {groups.has("none") && (
          <li>
            <span className="avatar vacant" aria-hidden="true" />
            <div className="subsText">
              <h3>No account</h3>
              <p className="subsState">Reads public repositories only</p>
            </div>
            {branches("none")}
          </li>
        )}
        {accounts &&
          (adding ? (
            <AccountRow
              projects={projects}
              refresh={refresh}
              signedOut={signedOut}
              closed={() => {
                setAdding(false);
                requestAnimationFrame(() => adder.current?.focus());
              }}
              ways={!app}
            />
          ) : (
            <li>
              <button
                ref={adder}
                className="identityAdd"
                onClick={() => setAdding(true)}
              >
                <span className="avatar vacant" aria-hidden="true">
                  +
                </span>
                Add account
              </button>
            </li>
          ))}
      </ul>
    </section>
  );
}

/** The projects of one account. Only what needs attention says something. */
function Branches({
  projects,
  snapshot,
  busy,
  moved,
  move,
}: {
  projects: Project[];
  snapshot: Snapshot;
  busy: boolean;
  /** The ones that just came here. */
  moved: string[];
  move: (repos: string[], account: string) => void;
}) {
  const known = snapshot.githubAccess?.projects ?? {};
  const accounts = snapshot.githubAccounts ?? [];
  if (!projects.length) return null;

  // One answer for all projects that the same account would help. The default
  // one can be the app in some and the user of the tokens in others.
  const offers = groupBy(
    projects.filter((p) => typeof known[p.repo]?.better === "string"),
    (p) => {
      const better = known[p.repo].better!;
      return better + " " + accountName(snapshot, better, p.repo);
    },
  );
  const shared = [...offers.values()].filter((list) => list.length > 1);
  const target = (p: Project) => known[p.repo].better!;
  const nameOf = (p: Project) => accountName(snapshot, target(p), p.repo);
  return (
    <div className="branches">
      <ul role="list" aria-label="Projects">
        {projects.map((p) => {
          const found = known[p.repo];
          const status = found ? texts[found.access] : { text: "Checking…" };
          const own = accounts.find((a) => a.repos.includes(p.repo));
          const others = accounts.filter((a) => a !== own);
          const offered =
            typeof found?.better === "string" &&
            !shared.some((list) => list.includes(p));
          const choices = others.length + (own ? 1 : 0);
          return (
            <li
              key={p.repo}
              className={
                (found?.access ?? "checking") +
                (moved.includes(p.repo) ? " moved" : "")
              }
            >
              <a
                href={"#/projects/" + encodeURIComponent(p.repo) + "/settings"}
              >
                {title(p)}
              </a>
              {p.name && <small>{p.repo}</small>}
              <span
                role="status"
                className={
                  found?.access === "ready" ? "identityHidden" : status.tone
                }
              >
                {status.text}
              </span>
              {offered && (
                <button
                  disabled={busy}
                  onClick={() => move([p.repo], target(p))}
                >
                  Move to {nameOf(p)}
                </button>
              )}
              {choices > (offered ? 1 : 0) && (
                <select
                  aria-label={"Move " + p.repo + " to another account"}
                  disabled={busy}
                  value=""
                  onChange={(e) =>
                    move(
                      [p.repo],
                      e.target.value === "default" ? "" : e.target.value,
                    )
                  }
                >
                  <option value="" hidden>
                    Move to…
                  </option>
                  {own && (
                    <option value="default">
                      {defaultAccount(snapshot, p.repo)}
                    </option>
                  )}
                  {others.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              )}
            </li>
          );
        })}
      </ul>
      {shared.map((list) => (
        <p key={nameOf(list[0])} className="branchOffer">
          {nameOf(list[0])} has better access to {names.format(list.map(title))}
          .
          <button
            disabled={busy}
            onClick={() =>
              move(
                list.map((p) => p.repo),
                target(list[0]),
              )
            }
          >
            Move {list.length === 2 ? "both" : "all " + list.length} to{" "}
            {nameOf(list[0])}
          </button>
        </p>
      ))}
    </div>
  );
}

/** The server's own app, as one of the accounts. */
function AppRow({
  app,
  check,
  refresh,
  signedOut,
  children,
}: {
  app: GitHubAppInfo;
  check: ConnectionChecks["app"];
  refresh: () => Promise<unknown>;
  signedOut: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const installed = check?.state === "ok";
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(
    !!app.unreadable || check?.state === "warning",
  );
  const [asked, setAsked] = useState(false);
  const name = app.unreadable ? "GitHub App" : app.name;
  const warn = app.unreadable || (check && !installed);
  return (
    <li
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape") return;
        e.stopPropagation();
        setOpen(false);
        opener.current?.focus();
      }}
    >
      <Avatar name={name} app={app.id || -1} />
      <div className="subsText">
        <h3>{name}</h3>
        <div role="status">
          <p className={"subsState" + (warn ? " warn" : "")}>
            {app.unreadable
              ? "Cannot be read"
              : (check?.detail ?? "Not checked yet")}
          </p>
        </div>
      </div>
      <div className="subsActions">
        <button
          ref={opener}
          aria-label={"Manage · " + name}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => {
            setAsked(true);
            setOpen(!open);
          }}
        >
          Manage
        </button>
      </div>
      {open && (
        <div id={id} className="identityForm">
          <GitHubApp
            app={app}
            installed={installed}
            autoFocus={asked}
            recheck={() =>
              void askCheck("connections/check", { service: "github" })
                // Only then does the server look for a new installation.
                .then(() => checkProjects())
                .then(refresh)
                .catch(() => {})
            }
            refresh={refresh}
            signedOut={signedOut}
          />
        </div>
      )}
      {children}
    </li>
  );
}
