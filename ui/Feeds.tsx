import { useId, useState } from "react";
import type { Snapshot } from "./app";
import { CopyField } from "./CopyField";
import { Settings } from "./Field";
import { SaveState, useSaving, type Send } from "./saving";

type Project = Snapshot["projects"][number];
type Feed = {
  name: string;
  url: string;
  state: "missing" | "ok" | "rejected" | "skipped";
};

const feedsOf = (p?: Project): Feed[] => JSON.parse(p?.feeds || "[]");
const needs = (feed: Feed) =>
  feed.state === "missing" || feed.state === "rejected";
/** How many private package feeds of a project wait for a token. */
export const feedsNeeding = (p?: Project) => feedsOf(p).filter(needs).length;
/** The variables that belong to a feed, which has its own place. */
export const feedVariables = (p: Project) =>
  feedsOf(p).map((feed) => "NuGetPackageSourceCredentials_" + feed.name);

function host(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
/** Where Azure DevOps creates tokens for the organization of a feed. */
function azureTokens(url: string) {
  const at = host(url);
  const [organization] = at.endsWith(".pkgs.visualstudio.com")
    ? at.split(".")
    : at === "pkgs.dev.azure.com"
      ? new URL(url).pathname.split("/").filter(Boolean)
      : [];
  return (
    organization &&
    "https://dev.azure.com/" + organization + "/_usersSettings/tokens"
  );
}
const states = {
  missing: "Needs a token",
  rejected: "Needs a new token",
  ok: "Token saved",
  skipped: "Used without a token",
};

function FeedToken({
  project: p,
  feed,
  busy,
  send,
}: {
  project: Project;
  feed: Feed;
  busy: boolean;
  send: Send;
}) {
  const [saved, save] = useSaving(send);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState("");
  const [user, setUser] = useState("");
  const at = host(feed.url);
  const azure = azureTokens(feed.url);
  const id = useId();
  const waits = needs(feed);
  const change = (more: object) =>
    save("projects/feed", { repo: p.repo, name: feed.name, ...more }, () => {
      setToken("");
      setUser("");
      setOpen(false);
    });
  return (
    <form
      className="feed"
      aria-label={"Package feed " + feed.name}
      onSubmit={(e) => {
        e.preventDefault();
        void change({ token: token.trim(), user: user.trim() || undefined });
      }}
    >
      <div className="field">
        <span title={feed.url}>{feed.name}</span>
        <div>
          <output className={waits ? "bad" : undefined}>
            {states[feed.state]}
          </output>
          <span className="feedHost">{at}</span>
          {!waits && !open && (
            <button type="button" disabled={busy} onClick={() => setOpen(true)}>
              {feed.state === "ok" ? "Replace" : "Add token"}
            </button>
          )}
          {feed.state === "ok" && !open && (
            <button
              type="button"
              aria-label={"Remove the token of " + feed.name}
              disabled={busy}
              onClick={() => void change({})}
            >
              Remove
            </button>
          )}
        </div>
      </div>
      {(waits || open) && (
        <>
          <div className="field">
            <span>Token</span>
            <div>
              <input
                aria-label={"Token for " + feed.name}
                type="password"
                autoComplete="new-password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
              {!azure && (
                <input
                  aria-label={"User name for " + feed.name}
                  placeholder="User name, if needed"
                  autoCapitalize="off"
                  autoComplete="off"
                  spellCheck={false}
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                />
              )}
              <button disabled={busy || !token.trim()}>
                {busy && token ? "Checking…" : "Check and save"}
              </button>
              {feed.state === "missing" && (
                <button
                  type="button"
                  title="The jobs already have access, or do not need these packages"
                  disabled={busy}
                  onClick={() => void change({ skip: true })}
                >
                  Not needed
                </button>
              )}
              {open && !waits && (
                <button type="button" onClick={() => setOpen(false)}>
                  Cancel
                </button>
              )}
            </div>
          </div>
          <p>
            {feed.state === "rejected" &&
              "The feed does not accept the saved token any more, so jobs wait. "}
            {azure
              ? "A personal access token of Azure DevOps with only Packaging (Read) is enough."
              : "A token that can only read packages is enough."}{" "}
            Every job of this project can read it.
          </p>
          {azure && (
            <div className="field">
              <label htmlFor={id}>Create it at</label>
              <div className="feedLink">
                <CopyField id={id} value={azure} action="Copy link" />
              </div>
            </div>
          )}
        </>
      )}
      <SaveState saved={saved} />
    </form>
  );
}

/** The private package feeds that the project's own files name. Without one
 *  there is nothing to show. */
export function Feeds({
  project,
  busy,
  send,
}: {
  project: Project;
  busy: boolean;
  send: Send;
}) {
  const feeds = feedsOf(project);
  if (!feeds.length) return null;
  return (
    <div className={feedsNeeding(project) ? "feedsWait" : undefined}>
      <Settings title="Private packages">
        <div className="feeds">
          {feeds.map((feed) => (
            <FeedToken
              key={feed.name + feed.url}
              project={project}
              feed={feed}
              busy={busy}
              send={send}
            />
          ))}
        </div>
      </Settings>
    </div>
  );
}
