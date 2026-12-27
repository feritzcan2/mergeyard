import { useEffect, useId, useRef, useState } from "react";
import type { Snapshot } from "./app";
import { AccountRow, tokenStatus } from "./GitHubAccounts";
import { GitHubApp, type GitHubAppInfo } from "./GitHubApp";
import {
  accountName,
  askCheck,
  checkProjects,
  ProjectAccount,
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

/** Integrations · GitHub. */
export function GitHub(props: Props) {
  const { snapshot, refresh, signedOut } = props;
  const connections = snapshot.connections ?? [];
  const app = snapshot.githubApp ?? null;
  const title = useId();
  const tokens = connections.some(
    (c) => (c.key === READ || c.key === WRITE) && c.configured,
  );
  const [open, setOpen] = useState(true);
  if (tokens || app || snapshot.githubAccounts?.length !== 0)
    return (
      <>
        <Accounts {...props} tokens={tokens} />
        {snapshot.projects.length > 0 && <Projects {...props} />}
      </>
    );
  return (
    <section className="subs conns" aria-labelledby={title}>
      <div className="subsHead">
        <h2 id={title}>Connect GitHub</h2>
        <p>
          MergeYard works on GitHub as the account you connect here. You can add
          more accounts later. Credentials are stored in owner-only files here
          and are never shown again.
        </p>
      </div>
      <ul role="list">
        <ConnectionRow
          service={githubService(
            connections,
            snapshot.connectionChecks ?? {},
            snapshot.projects,
            app,
          )}
          find={(key) => connections.find((c) => c.key === key)}
          open={open}
          toggle={setOpen}
          refresh={refresh}
          signedOut={signedOut}
          autoFocus={false}
        />
      </ul>
    </section>
  );
}

function Accounts({
  snapshot,
  tokens,
  refresh,
  signedOut,
}: Props & { tokens: boolean }) {
  const title = useId();
  const adder = useRef<HTMLButtonElement>(null);
  const [managing, setManaging] = useState(false);
  const [adding, setAdding] = useState(false);
  const { githubAccounts: accounts, projects } = snapshot;
  const app = snapshot.githubApp ?? null;
  const connections = snapshot.connections ?? [];
  const checks = snapshot.connectionChecks ?? {};
  // The default account does nothing for projects that chose another one.
  const others = projects.filter(
    (p) => !accounts?.some((a) => a.repos.includes(p.repo)),
  );
  const {
    app: _,
    installed,
    ...service
  } = githubService(connections, checks, others, null);
  const has = (key: string) =>
    connections.some((c) => c.key === key && c.configured);
  // The name comes with a check. The server forgets it when it restarts.
  const login = snapshot.githubAccess?.login;
  useEffect(() => {
    if (tokens && login === null) void checkProjects([]).catch(() => {});
  }, [tokens, login]);
  // A new app brings its own row.
  useEffect(() => {
    if (app) setAdding(false);
  }, [!app]);
  return (
    <section className="subs conns" aria-labelledby={title}>
      <div className="subsHead withAction">
        <div>
          <h2 id={title}>Accounts</h2>
          <p>
            Who MergeYard can be on GitHub. Credentials are stored in owner-only
            files here and are never shown again.
          </p>
        </div>
        {accounts && !adding && (
          <button ref={adder} onClick={() => setAdding(true)}>
            Add account
          </button>
        )}
      </div>
      <ul role="list">
        {adding && (
          <>
            <AccountRow
              projects={projects}
              refresh={refresh}
              signedOut={signedOut}
              closed={() => {
                setAdding(false);
                requestAnimationFrame(() => adder.current?.focus());
              }}
            />
            {!app && (
              <li>
                <details className="connApp">
                  <summary>
                    Use a GitHub App of your organization instead
                  </summary>
                  <GitHubApp
                    app={null}
                    installed={false}
                    autoFocus={false}
                    recheck={() => {}}
                    refresh={refresh}
                    signedOut={signedOut}
                  />
                </details>
              </li>
            )}
          </>
        )}
        {app && (
          <AppRow
            app={app}
            check={checks.app}
            refresh={refresh}
            signedOut={signedOut}
          />
        )}
        {tokens && (
          <ConnectionRow
            service={{
              ...service,
              name: login ?? "Default account",
              tag: "Default",
              use: app
                ? "For projects without another choice that the GitHub App does not reach."
                : "For projects without another choice.",
              checksAlone: projects.length ? false : undefined,
              status: has(READ)
                ? tokenStatus(checks.read, checks.publish, has(WRITE))
                : [{ text: "Read token missing", tone: "warn" }],
            }}
            find={(key) => connections.find((c) => c.key === key)}
            open={managing}
            toggle={setManaging}
            refresh={refresh}
            signedOut={signedOut}
          />
        )}
        {accounts?.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            projects={projects}
            refresh={refresh}
            signedOut={signedOut}
          />
        ))}
        {!accounts && (
          <li>
            <div className="subsText">
              <h3>Other accounts</h3>
              <p role="alert">
                The saved GitHub accounts cannot be read, so work on GitHub has
                stopped. Make <code>MERGEYARD_GITHUB_ACCOUNTS.secret</code> in
                the server’s data folder readable only for its owner, or delete
                it and add the accounts again.
              </p>
            </div>
          </li>
        )}
      </ul>
    </section>
  );
}

/** The server's own app, as one of the accounts. */
function AppRow({
  app,
  check,
  refresh,
  signedOut,
}: {
  app: GitHubAppInfo;
  check: ConnectionChecks["app"];
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const installed = check?.state === "ok";
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(
    !!app.unreadable || check?.state === "warning",
  );
  const [asked, setAsked] = useState(false);
  const name = app.unreadable ? "GitHub App" : app.name;
  const status = app.unreadable
    ? ({ text: "Cannot be read", tone: "warn" } as const)
    : checked(check);
  return (
    <li
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape") return;
        e.stopPropagation();
        setOpen(false);
        opener.current?.focus();
      }}
    >
      <div className="subsText">
        <h3>
          {name}
          <span className="connTag">GitHub App</span>
        </h3>
        <div role="status">
          <p className={"subsState " + (status.tone ?? "")}>{status.text}</p>
        </div>
        <p>For projects without another choice, where the app is installed.</p>
      </div>
      <div className="subsActions">
        <button
          ref={opener}
          aria-label={"Manage · " + name}
          aria-expanded={open}
          onClick={() => {
            setAsked(true);
            setOpen(!open);
          }}
        >
          Manage
        </button>
      </div>
      {open && (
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
      )}
    </li>
  );
}

function Projects({ snapshot, busy, send, refresh }: Props) {
  const title = useId();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const { projects } = snapshot;
  const accounts = snapshot.githubAccounts ?? [];
  const known = snapshot.githubAccess?.projects ?? {};
  useProjectChecks(
    snapshot,
    projects.map((p) => p.repo),
  );
  const times = projects.flatMap((p) => known[p.repo]?.checked ?? []);

  // One answer for all projects that the same account would help. The default
  // one can be the app in some and the user of the tokens in others.
  const offers = new Map<string, { id: string; list: Snapshot["projects"] }>();
  for (const p of projects) {
    const better = known[p.repo]?.better;
    if (typeof better !== "string") continue;
    const name = accountName(snapshot, better, p.repo);
    const offer = offers.get(better + " " + name) ?? { id: better, list: [] };
    offer.list.push(p);
    offers.set(better + " " + name, offer);
  }

  async function checkAll() {
    setError("");
    setChecking(true);
    try {
      await Promise.all([
        // The server looks for a new installation of the app first.
        askCheck("connections/check", { service: "github" }).then(() =>
          checkProjects(),
        ),
        ...accounts.map((a) => askCheck("github-accounts", { id: a.id })),
      ]);
      await refresh();
    } catch {
      setError("Could not check GitHub. Try again.");
    }
    setChecking(false);
  }
  return (
    <section className="subs conns" aria-labelledby={title}>
      <div className="subsHead withAction">
        <div>
          <h2 id={title}>Projects</h2>
          <p>
            Each project works as one account. Its agents commit, push and
            review under that name.
            {times.length > 0 &&
              " Checked " +
                new Date(Math.min(...times) * 1000).toLocaleTimeString([], {
                  timeStyle: "short",
                }) +
                "."}
          </p>
          {error && <p role="alert">{error}</p>}
        </div>
        <button disabled={checking} onClick={() => void checkAll()}>
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
      {[...offers]
        .filter(([, { list }]) => list.length > 1)
        .map(([key, { id, list }]) => (
          <div className="subsNote accountOffer" key={key}>
            {accountName(snapshot, id, list[0].repo)} can do more in{" "}
            {list.map((p) => p.name || p.repo).join(", ")}.
            <button
              disabled={busy}
              onClick={() =>
                void send(
                  "github-projects",
                  { repos: list.map((p) => p.repo), account: id || null },
                  () => {},
                )
              }
            >
              Use it for all {list.length}
            </button>
          </div>
        ))}
      <ul role="list" className="projectAccounts">
        {projects.map((p) => (
          <li key={p.repo}>
            <div className="subsText">
              <h3>{p.name || p.repo}</h3>
              {p.name && <p>{p.repo}</p>}
            </div>
            <ProjectAccount
              repo={p.repo}
              snapshot={snapshot}
              busy={busy}
              send={send}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
