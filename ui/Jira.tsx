import { useId, useState } from "react";
import {
  checked,
  ConnectionRow,
  type Connection,
  type ConnectionChecks,
  type Service,
  type Status,
} from "./ServerConnections";
import type { Graph } from "./Workflow";

const SITE = "MERGEYARD_JIRA_SITE";
const EMAIL = "MERGEYARD_JIRA_EMAIL";
const TOKEN = "MERGEYARD_JIRA_TOKEN";
const KEYS = [SITE, EMAIL, TOKEN];

type Row = { repo: string; graph: string | null };
function watching({ graph }: Row) {
  const triggers = graph ? ((JSON.parse(graph) as Graph).triggers ?? []) : [];
  return triggers.flatMap((t) => (t.on === "jira" ? [t] : []));
}

/** The server's account in Jira, and the projects that it brings work to. */
export function JiraSettings({
  connections,
  checks,
  projects,
  open: openWorkflow,
  refresh,
  signedOut,
}: {
  connections: Connection[];
  checks: ConnectionChecks;
  projects: Row[];
  open: (repo: string) => void;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
}) {
  const title = useId();
  const list = useId();
  const has = (key: string) =>
    !!connections.find((c) => c.key === key)?.configured;
  const saved = KEYS.filter(has).length;
  const fresh = !saved;
  const [open, setOpen] = useState(fresh);
  const used = projects.flatMap((p) =>
    watching(p).map((trigger) => ({ repo: p.repo, trigger })),
  );
  const status: Status = fresh
    ? { text: "Not connected" }
    : saved < KEYS.length
      ? { text: "Site, email address or token missing", tone: "warn" }
      : checked(checks.jira);
  const service: Service = {
    id: "jira",
    name: "Jira Cloud",
    use: "Starts work from labeled issues and comments on them. MergeYard asks Jira itself, so this server needs no public address.",
    note: fresh && (
      <>
        <b>1. Choose an account.</b> Best create one for MergeYard, because
        comments appear under its name. In each Jira project that it works for,
        it must be able to see issues and add comments.
      </>
    ),
    fields: [
      {
        key: SITE,
        label: "Site",
        hint: "The address of your Jira, such as acme.atlassian.net.",
        open: true,
        required: true,
      },
      {
        key: EMAIL,
        label: "Email address",
        hint: "The one that the account signs in with.",
        open: true,
        required: true,
      },
      {
        key: TOKEN,
        label: "API token",
        guide: fresh && (
          <>
            <b>2. Create an API token.</b> Sign in to Atlassian with that
            account, open{" "}
            <a
              href="https://id.atlassian.com/manage-profile/security/api-tokens"
              target="_blank"
              rel="noreferrer"
            >
              API tokens
            </a>{" "}
            and create one. With scopes, it needs <code>read:jira-work</code>,{" "}
            <code>write:jira-work</code> and <code>read:jira-user</code>.
          </>
        ),
        hint: "Tokens expire after a year at most. Enter a new one here before that.",
        required: true,
      },
    ],
    removals: [
      {
        label: "Disconnect",
        keys: KEYS,
        impact:
          "Jira issues start no more work, and comments wait. Workflows keep their Jira triggers.",
      },
    ],
    status: [status],
  };
  return (
    <>
      <section className="subs conns" aria-labelledby={title}>
        <div className="subsHead">
          <h2 id={title}>Connection</h2>
          <p>The token is stored on this server and is never shown again.</p>
        </div>
        <ul role="list">
          <ConnectionRow
            service={service}
            find={(key) => connections.find((c) => c.key === key)}
            open={open}
            toggle={setOpen}
            refresh={refresh}
            signedOut={signedOut}
            autoFocus={!fresh}
          />
        </ul>
      </section>
      <section className="subs" aria-labelledby={list}>
        <div className="subsHead">
          <h2 id={list}>Issues that start work</h2>
          <p>
            Ask Assistant in a project, for example: “Implement issues of the
            Jira project APP with the label ready-for-dev”.
          </p>
        </div>
        {used.length ? (
          <ul role="list">
            {used.map(({ repo, trigger }) => (
              <li key={repo + " " + trigger.id}>
                <div className="subsText">
                  <h3>{repo}</h3>
                  <p>{jiraText(trigger)}</p>
                </div>
                <div className="subsActions">
                  <button
                    aria-label={"Open workflow · " + repo}
                    onClick={() => openWorkflow(repo)}
                  >
                    Open workflow
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="subsNote">No workflow starts from Jira yet.</p>
        )}
      </section>
    </>
  );
}

/** What a Jira trigger looks for, in short. */
export const jiraText = (t: {
  project: string;
  label: string;
  component?: string;
}) => [t.project, t.component, "label " + t.label].filter(Boolean).join(" · ");
