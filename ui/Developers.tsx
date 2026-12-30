import { useId, useState } from "react";
import { ago } from "./Agents";
import { slackNames, type Intake } from "./Requests";
import type { Connection, ConnectionChecks } from "./ServerConnections";
import {
  BOT,
  Candidates,
  finderOf,
  person,
  Picker,
  useDirectory,
  type Contact,
  type Helper,
  type Search,
} from "./Slack";
import "./developers.css";

/** Somebody who opened a pull request, or who was linked in Slack. */
export type Developer = {
  account: number;
  login: string;
  bot: number;
  enabled: number;
  /** When they opened their newest pull request. */
  opened: number | null;
};
const proofs: Record<string, string> = {
  email: "same e-mail address",
  profile: "the Slack profile names this GitHub user",
  name: "same full name, and nobody else has it",
};
/** From here on, looking for somebody takes longer than typing. */
const SEARCHED = 10;

/** The developers of all projects: for whom automation starts, and who they
 *  are in Slack. */
export function Developers({
  developers,
  only,
  skipped,
  contacts,
  searches,
  helpers,
  agents,
  connections,
  checks,
  slack,
  names: known,
  openRun,
  busy,
  send,
  signedOut,
}: {
  developers: Developer[];
  /** Automation starts only for those who are on. */
  only: boolean;
  /** The pull requests of those who are off start with their switch. */
  skipped: { author: string | null; reason: string }[];
  contacts: Contact[];
  searches: Search[];
  helpers: Helper[];
  agents: { id: string; name: string }[];
  connections: Connection[];
  checks: ConnectionChecks;
  slack?: { team: string; state: string };
  names: Intake["names"];
  openRun: (id: number) => void;
  busy: boolean;
  send: (
    path: string,
    body: unknown,
    done: () => void,
    conflict: undefined,
    failed: (reason: string) => void,
  ) => Promise<void>;
  signedOut: () => void;
}) {
  const title = useId();
  const connected = !!connections.find((c) => c.key === BOT)?.configured;
  const { directory } = useDirectory(
    [connected, checks.slack?.checked, slack?.team].join(),
    signedOut,
  );
  const saved = slackNames(known);
  const nameOf = (id: string) =>
    directory?.people?.items.find((p) => p.id === id)?.name ?? saved.person(id);
  const team = directory?.team?.id || slack?.team || "";
  const finder = finderOf(helpers, agents);

  const [find, setFind] = useState("");
  // The GitHub username that the form starts with.
  const [adding, setAdding] = useState<string>();
  const [member, setMember] = useState<string[]>([]);
  const [error, setError] = useState("");
  const close = () => {
    setAdding(undefined);
    setMember([]);
    setError("");
  };
  const add = (login: string) => {
    close();
    setAdding(login);
  };
  const post = (data: unknown, path = "slack/contacts") => {
    setError("");
    return send(path, data, close, undefined, setError);
  };
  // A choice stays as made until the server has answered.
  const [made, setMade] = useState<{ of: string; value: boolean }>();
  const choose = async (of: string, value: boolean) => {
    setMade({ of, value });
    await (of
      ? post({ login: of, enabled: value }, "developers")
      : post({ only: value }, "developers/chosen"));
    setMade(undefined);
  };

  const words = find.trim().toLowerCase();
  const shown = developers.filter((d) => d.login.toLowerCase().includes(words));
  const nobody = only && !developers.some((d) => d.enabled);
  const form = (login: string) => (
    <form
      key={"link " + login}
      className="connForm"
      aria-label="Link person"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        if (!member.length) return setError("Choose a Slack account.");
        post({
          login: login || String(data.get("login")).trim(),
          team,
          member: member[0],
        });
      }}
    >
      {!login && (
        <div className="connField">
          <label>
            GitHub username
            <input
              name="login"
              required
              maxLength={39}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </label>
        </div>
      )}
      <Picker
        label="Slack account"
        {...person(directory)}
        value={member}
        change={setMember}
      />
      <p>Make sure both accounts belong to the same person.</p>
      {error && <p role="alert">{error}</p>}
      <div className="connButtons">
        <button className="primary" disabled={busy}>
          {busy ? "Checking…" : "Link accounts"}
        </button>
        <button type="button" disabled={busy} onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );

  function row(d: Developer) {
    const same = (x: { login: string }) =>
      x.login.toLowerCase() === d.login.toLowerCase();
    const contact = contacts.find(same);
    const search = contact ? undefined : searches.find(same);
    const waiting = skipped.filter(
      (p) => p.reason === "developer" && p.author === d.login,
    ).length;
    const facts = [
      d.opened && "Last pull request " + ago(d.opened).toLowerCase(),
      only &&
        !d.enabled &&
        waiting > 0 &&
        "Turning on starts " +
          waiting +
          (waiting === 1 ? " open pull request" : " open pull requests"),
    ].filter(Boolean);
    const run = contact?.run ?? search?.run;
    return (
      <li key={d.login}>
        <div className="subsText">
          <h3>
            {d.login} {!!d.bot && <span>Bot</span>}
          </h3>
          {facts.length > 0 && <p>{facts.join(" · ")}</p>}
          {contact && (
            <p title={contact.reason ?? undefined}>
              Slack: <b>{nameOf(contact.member)}</b>
              {" · "}
              {contact.proof === null
                ? "Linked by hand"
                : "Found by the agent · " + (proofs[contact.proof ?? ""] ?? "")}
            </p>
          )}
          {search && (
            <>
              <p>
                Slack:{" "}
                {search.state === "Searching"
                  ? "Looking for them…"
                  : search.state === "Unsure"
                    ? "Not certain"
                    : "The search did not work"}
              </p>
              {search.detail && <p>{search.detail}</p>}
              <Candidates
                search={search}
                person={nameOf}
                busy={busy || !team}
                choose={(member) => post({ login: d.login, team, member })}
              />
            </>
          )}
          {adding === d.login && form(d.login)}
        </div>
        <div className="subsActions">
          {run != null && (
            <button onClick={() => openRun(run)}>Run #{run}</button>
          )}
          {contact && (
            <button
              aria-label={"Unlink · " + d.login}
              disabled={busy}
              onClick={() =>
                post({
                  login: contact.login,
                  team: contact.team,
                  member: contact.member,
                  remove: true,
                })
              }
            >
              Unlink
            </button>
          )}
          {search && search.state !== "Searching" && finder && (
            <button
              title="The next message to them starts a new search."
              disabled={busy}
              onClick={() => post({ login: d.login }, "slack/searches/again")}
            >
              Look again
            </button>
          )}
          {!contact && !d.bot && search?.state !== "Searching" && team && (
            <button
              aria-label={"Link Slack · " + d.login}
              disabled={busy || adding !== undefined}
              onClick={() => add(d.login)}
            >
              Link Slack
            </button>
          )}
          {only && (
            <label className="developerSwitch">
              <input
                type="checkbox"
                role="switch"
                aria-label={d.login}
                checked={made?.of === d.login ? made.value : !!d.enabled}
                disabled={busy}
                onChange={(e) => void choose(d.login, e.target.checked)}
              />
              {d.enabled ? "On" : "Off"}
            </label>
          )}
        </div>
      </li>
    );
  }

  return (
    <section
      className="subs conns slackPart developers"
      aria-labelledby={title}
    >
      <div className="subsHead">
        <div>
          <h2 id={title}>Developers</h2>
          <p>
            Everyone who opens a pull request in a watched project is added
            here. The list counts for every project.
          </p>
        </div>
        <div className="subsActions">
          <button
            aria-expanded={adding === ""}
            disabled={busy || !team || adding !== undefined}
            title={team ? undefined : "Connect Slack first."}
            onClick={() => add("")}
          >
            Link person
          </button>
        </div>
      </div>
      <div className="developerChoices">
        <div className="connField">
          <label>
            Start automation for
            <select
              value={(made?.of === "" ? made.value : only) ? "only" : "all"}
              disabled={busy}
              onChange={(e) => void choose("", e.target.value === "only")}
            >
              <option value="all">Everyone</option>
              <option value="only">Only developers that are on</option>
            </select>
          </label>
          <small>
            {only
              ? "New developers start off. Turning one off lets running work finish. Work that you start by hand or from Slack does not depend on it."
              : "Pull requests of every developer start the workflow of their project."}
          </small>
        </div>
        {(connected || !!team) && (
          <div className="connField">
            <label>
              Finds people in Slack
              <select
                value={finder?.id ?? ""}
                disabled={busy}
                onChange={(e) =>
                  post({ agent: e.target.value || null }, "slack/finder")
                }
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
                <option value="">Nobody</option>
              </select>
            </label>
            <small>
              {finder
                ? "Looks for a developer before the first message to them and saves the link here, only with proof. Runs on the project’s computer."
                : "Authors who are not linked get no messages."}
            </small>
          </div>
        )}
      </div>
      {nobody && (
        <p className="subsNote" role="alert">
          Every developer is off, so no pull request starts automation.
        </p>
      )}
      {error && adding === undefined && (
        <p className="subsNote" role="alert">
          {error}
        </p>
      )}
      {developers.length >= SEARCHED && (
        <div className="developerSearch">
          <input
            type="search"
            aria-label="Find a developer"
            placeholder="Find a developer"
            value={find}
            onChange={(e) => setFind(e.target.value)}
          />
        </div>
      )}
      <ul role="list">
        {adding === "" && <li>{form("")}</li>}
        {shown.map(row)}
        {!shown.length && adding === undefined && (
          <li>
            <p className="slackEmpty">
              {developers.length
                ? "No developer matches."
                : "Nobody has opened a pull request yet."}
            </p>
          </li>
        )}
      </ul>
    </section>
  );
}
