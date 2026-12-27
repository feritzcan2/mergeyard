import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  checked,
  ConnectionRow,
  count,
  type Connection,
  type ConnectionChecks,
  type Service,
  type Status,
} from "./ServerConnections";
import {
  ModelChoice,
  type PersonalAccount,
  type PersonalChoice,
} from "./ModelChoice";
import {
  Lapsed,
  replier,
  slackNames,
  type Intake,
  type Link,
} from "./Requests";
import "./slack.css";

const APP = "MERGEYARD_SLACK_APP_TOKEN";
const BOT = "MERGEYARD_SLACK_BOT_TOKEN";

type Channel = { id: string; name: string; private: boolean; member: boolean };
type Person = { id: string; name: string; full: string | null; guest: boolean };
type List<T> = { items: T[]; note: string | null };
// Without a bot token Slack is not asked, and only `create` is there.
type Directory = {
  create: string;
  issue?: string;
  team?: { id: string; name: string | null };
  bot?: string | null;
  missing?: string[];
  channels?: List<Channel>;
  people?: List<Person>;
};
type Contact = { repo: string; login: string; team: string; member: string };
type Props = {
  /** This administrator's device, which owns the subscriptions it lends. */
  device: string;
  connections: Connection[];
  checks: ConnectionChecks;
  slack?: { team: string; state: string };
  links: Link[];
  names: Intake["names"];
  /** The server's default model, once it can be used. */
  model?: string;
  openConnections: () => void;
  contacts: Contact[];
  projects: { repo: string }[];
  busy: boolean;
  send: (
    path: string,
    body: unknown,
    done: () => void,
    conflict: undefined,
    failed: (reason: string) => void,
  ) => void;
  refresh: () => Promise<unknown>;
  signedOut: () => void;
};
type Names = {
  channel: (id: string) => string;
  person: (id: string) => string;
};
const ids = (list: string) =>
  list
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

function useDirectory(key: string, signedOut: () => void) {
  const [directory, setDirectory] = useState<Directory>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);
  const load = useCallback(async (refresh: boolean) => {
    const turn = ++latest.current;
    setLoading(true);
    try {
      const res = await fetch(
        "/api/v1/slack/directory" + (refresh ? "?refresh=true" : ""),
        { credentials: "same-origin" },
      );
      if (turn !== latest.current) return;
      if (res.status === 401) return signedOut();
      if (!res.ok) throw Error();
      const value = await res.json();
      if (turn !== latest.current) return;
      setDirectory(value);
      setFailed(false);
    } catch {
      if (turn === latest.current) setFailed(true);
    } finally {
      if (turn === latest.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load(false);
    return () => {
      latest.current++;
    };
  }, [key]);
  return { directory, failed, loading, reload: () => load(true) };
}

/**
 * Requests and Configuration, side by side. Until Slack is `ready` there is
 * only the page itself. It stays mounted when the tabs appear, so setting up
 * the connection is not interrupted.
 */
export function SlackTabs({
  ready,
  requests,
  choose,
  children,
}: {
  ready: boolean;
  requests: boolean;
  choose: (requests: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const tab = (label: string, target: boolean) => (
    <button
      id={id + target}
      role="tab"
      aria-selected={requests === target}
      aria-controls={id}
      tabIndex={requests === target ? 0 : -1}
      onClick={() => {
        if (requests !== target) choose(target);
      }}
    >
      {label}
    </button>
  );
  return (
    <>
      {ready && (
        <div
          ref={list}
          className="slackTabs"
          role="tablist"
          aria-label="Slack"
          onKeyDown={(e) => {
            const target = { ArrowLeft: 0, Home: 0, ArrowRight: 1, End: 1 }[
              e.key
            ];
            if (target === undefined) return;
            e.preventDefault();
            list.current?.querySelectorAll("button")[target].focus();
            if (requests !== !target) choose(!target);
          }}
        >
          {tab("Requests", true)}
          {tab("Configuration", false)}
        </div>
      )}
      <div
        id={id}
        role={ready ? "tabpanel" : undefined}
        aria-labelledby={ready ? id + requests : undefined}
      >
        {children}
      </div>
    </>
  );
}

/** The server's Slack app, the channels linked to projects, and who gets DMs. */
export function SlackSettings(props: Props) {
  const { connections, checks, slack, links, contacts, projects } = props;
  const has = (key: string) =>
    !!connections.find((c) => c.key === key)?.configured;
  const { directory, failed, loading, reload } = useDirectory(
    [has(BOT), checks.slack?.checked, slack?.team].join(),
    props.signedOut,
  );
  const channels = directory?.channels?.items ?? [];
  const people = directory?.people?.items ?? [];
  const saved = slackNames(props.names);
  const names: Names = {
    channel: (id) => {
      const known = channels.find((c) => c.id === id);
      return known ? "#" + known.name : saved.channel(id);
    },
    person: (id) => people.find((p) => p.id === id)?.name ?? saved.person(id),
  };
  const team = directory?.team?.id || slack?.team || "";
  const problem = failed
    ? "Could not load channels and people from Slack."
    : directory?.issue;
  const shared = { ...props, directory, names, team };
  return (
    <>
      <App {...props} has={has} directory={directory} />
      {has(BOT) && (problem || loading) && (
        <div className="slackNote" role="status">
          <span>{problem ?? "Loading channels and people from Slack…"}</span>
          {problem && (
            <button disabled={loading} onClick={() => void reload()}>
              Try again
            </button>
          )}
        </div>
      )}
      <Lapsed
        links={links}
        names={props.names}
        device={props.device}
        busy={props.busy}
        send={props.send}
      />
      <Channels
        {...shared}
        links={links}
        reload={has(BOT) && !loading ? reload : undefined}
      />
      <Recipients {...shared} contacts={contacts} />
      {!projects.length && (
        <p className="slackNote">
          Add a project before linking channels or people.
        </p>
      )}
    </>
  );
}

function App({
  connections,
  checks,
  slack,
  links,
  refresh,
  signedOut,
  has,
  directory,
}: Props & { has: (key: string) => boolean; directory?: Directory }) {
  const title = useId();
  const fresh = !has(APP) && !has(BOT);
  const [open, setOpen] = useState(fresh);
  function status(): Status {
    if (fresh) return { text: "Not connected" };
    if (!has(APP)) return { text: "App token missing", tone: "warn" };
    if (!has(BOT)) return { text: "Bot token missing", tone: "warn" };
    if (slack?.state === "Connected") {
      const workspace = directory?.team?.name || slack.team;
      return {
        text:
          "Connected" +
          (workspace ? " to " + workspace : "") +
          (directory?.bot ? " as @" + directory.bot : ""),
        tone: "ok",
      };
    }
    if (checks.slack && checks.slack.state !== "ok")
      return checked(checks.slack);
    if (checks.slack)
      return { text: checks.slack.detail + " · Waiting for Socket Mode" };
    if (slack?.state === "Disconnected")
      return {
        text: "Cannot connect. Check both tokens and Socket Mode.",
        tone: "warn",
      };
    return { text: "Connecting…" };
  }
  const missing = directory?.missing ?? [];
  const service: Service = {
    id: "slack",
    name: "Slack app",
    use: "Use a separate Slack app for each MergeYard installation. With a shared app, requests can reach the wrong server.",
    note: fresh && (
      <>
        <b>1. Create the app.</b>{" "}
        {directory ? (
          <a href={directory.create} target="_blank" rel="noreferrer">
            Open Slack’s page for a new app
          </a>
        ) : (
          "Open Slack’s page for a new app"
        )}
        , choose your workspace, then select <b>Next</b> and <b>Create</b>. All
        settings and permissions are filled in.
      </>
    ),
    fields: [
      {
        key: BOT,
        label: "Bot token",
        guide: fresh && (
          <>
            <b>2. Install it.</b> In the app’s menu open{" "}
            <b>OAuth & Permissions</b>, install the app to your workspace and
            copy the <b>Bot User OAuth Token</b>. Your workspace may ask an
            admin to approve it first.
          </>
        ),
        hint: "Starts with xoxb-. In Slack: OAuth & Permissions.",
        required: true,
      },
      {
        key: APP,
        label: "App token",
        guide: fresh && (
          <>
            <b>3. Create an app token.</b> Open <b>Basic Information</b>, go to{" "}
            <b>App-Level Tokens</b> and generate a token with the scope{" "}
            <code>connections:write</code>.
          </>
        ),
        hint: "Starts with xapp-. In Slack: Basic Information, App-Level Tokens.",
        required: true,
      },
    ],
    removals: [
      {
        label: "Disconnect",
        keys: [APP, BOT],
        impact:
          "Slack requests and notifications stop. Active now: " +
          count(links.filter((l) => l.enabled).length, "linked channel") +
          ". Channels stay linked, and the app stays in Slack.",
      },
    ],
    status: [status()],
  };
  return (
    <section className="subs conns" aria-labelledby={title}>
      <div className="subsHead">
        <h2 id={title}>Connection</h2>
        <p>
          Starts requests from Slack and sends notifications. Tokens are stored
          on this server and are never shown again.
        </p>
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
      {missing.length > 0 && (
        <p className="subsNote slackScopes" role="alert">
          The app needs more permissions: {missing.join(", ")}. Add them in
          Slack under OAuth & Permissions, Bot Token Scopes, then reinstall the
          app.{" "}
          <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">
            Open your Slack apps
          </a>
        </p>
      )}
    </section>
  );
}

type Shared = Omit<Props, "names"> & {
  directory?: Directory;
  names: Names;
  team: string;
};

function Channels(props: Shared & { reload?: () => void }) {
  const { links, projects, names, busy, send, reload, team, model } = props;
  const title = useId();
  const silent = links.filter(
    (l) => l.enabled && l.respond && !replier(l, model),
  );
  // "+" adds a channel. Otherwise the channel whose row is open.
  const [open, setOpen] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [error, setError] = useState("");
  const show = (key?: string) => {
    setError("");
    setRemoving(undefined);
    setOpen(key);
  };
  const save = (data: unknown) => {
    setError("");
    send("slack/links", data, () => show(), undefined, setError);
  };
  return (
    <section className="subs conns slackPart" aria-labelledby={title}>
      <div className="subsHead">
        <div>
          <h2 id={title}>Channels</h2>
          <p>
            Mention the app in a linked channel to start a request for its
            project. Everyone in the channel can read the replies.
          </p>
        </div>
        <div className="subsActions">
          {reload && (
            <button onClick={reload} aria-label="Reload channels and people">
              Reload
            </button>
          )}
          <button
            className="primary"
            aria-expanded={open === "+"}
            disabled={busy || !team || !projects.length || open === "+"}
            onClick={() => show("+")}
          >
            Link channel
          </button>
        </div>
      </div>
      {silent.length > 0 && (
        <div className="slackNote" role="status">
          <span>
            The agent cannot reply in{" "}
            {silent.map((l) => names.channel(l.channel)).join(", ")} yet. Edit
            the channel to use your subscription, or add an Anthropic API key
            and a default model in Connections.
          </span>
          <button onClick={props.openConnections}>Open Connections</button>
        </div>
      )}
      <ul role="list">
        {open === "+" && (
          <li>
            <ChannelForm
              {...props}
              error={error}
              save={save}
              close={() => show()}
            />
          </li>
        )}
        {!links.length && open !== "+" && (
          <li>
            <p className="slackEmpty">
              {team
                ? "No channel is linked yet."
                : "Connect Slack to link a channel."}
            </p>
          </li>
        )}
        {links.map((link) => {
          const key = link.team + link.channel;
          const channel = names.channel(link.channel);
          return (
            <li key={key}>
              <div className="subsText">
                <h3>
                  {channel} <span>{link.repo}</span>
                </h3>
                <p
                  className={
                    "subsState " + (link.enabled && !link.lapsed ? "ok" : "")
                  }
                >
                  {!link.enabled
                    ? "Paused"
                    : link.respond && link.lapsed
                      ? "Agent cannot reply, its sign-in has ended"
                      : link.respond
                        ? "Agent replies in Slack"
                        : "Records requests, no replies"}
                </p>
                {!!link.respond && (
                  <p>
                    Model: {replier(link, model) || "Not connected"}
                    {!!link.code && " · Reads this project’s code"}
                  </p>
                )}
                <p>
                  Can ask: {ids(link.requesters).map(names.person).join(", ")}
                </p>
                <p>
                  Can approve:{" "}
                  {ids(link.approvers).map(names.person).join(", ")}
                </p>
              </div>
              <div className="subsActions">
                <button
                  aria-label={"Edit · " + channel}
                  aria-expanded={open === key}
                  disabled={busy}
                  onClick={() => show(open === key ? undefined : key)}
                >
                  Edit
                </button>
                <button
                  aria-label={"Remove · " + channel}
                  disabled={busy}
                  onClick={() => {
                    show();
                    setRemoving(key);
                  }}
                >
                  Remove
                </button>
              </div>
              {open === key && (
                <ChannelForm
                  {...props}
                  link={link}
                  error={error}
                  save={save}
                  close={() => show()}
                />
              )}
              {removing === key && (
                <div className="connForm" role="group" aria-label="Confirm">
                  <p role="status">
                    Mentions in {channel} will no longer start requests, and
                    open requests there stop. Earlier requests stay in Requests.
                  </p>
                  {error && <p role="alert">{error}</p>}
                  <div className="connButtons">
                    <button
                      disabled={busy}
                      onClick={() =>
                        send(
                          "slack/links/remove",
                          { team: link.team, channel: link.channel },
                          () => show(),
                          undefined,
                          setError,
                        )
                      }
                    >
                      Remove channel
                    </button>
                    <button autoFocus disabled={busy} onClick={() => show()}>
                      Keep
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ChannelForm({
  link,
  links,
  projects,
  directory,
  names,
  team,
  model,
  device,
  busy,
  error,
  save,
  close,
}: Shared & {
  link?: Link;
  error: string;
  save: (data: unknown) => void;
  close: () => void;
}) {
  const [chosen, setChosen] = useState<string[]>(link ? [link.channel] : []);
  const [requesters, setRequesters] = useState(ids(link?.requesters ?? ""));
  const [approvers, setApprovers] = useState(ids(link?.approvers ?? ""));
  const [tried, setTried] = useState(false);
  const [respond, setRespond] = useState(!!link?.respond);
  const lent = !!link?.provider && link.owner === device;
  const [agent, setAgent] = useState<PersonalChoice>();
  const [accounts, setAccounts] = useState<PersonalAccount[]>();
  useEffect(() => {
    if (!respond) return;
    const controller = new AbortController();
    // A server without personal subscriptions has no such address.
    fetch("/api/v1/subscriptions", { signal: controller.signal })
      .then(async (r) => (r.ok ? (await r.json()).accounts : []))
      .catch(() => [])
      .then((list: PersonalAccount[]) => {
        if (controller.signal.aborted) return;
        setAccounts(list);
        if (lent && link.provider)
          setAgent({
            provider: link.provider,
            model: link.model ?? "default",
            identity:
              list.find((a) => a.provider === link.provider)?.identity ?? "",
          });
      });
    return () => controller.abort();
  }, [respond]);
  const usable = accounts?.some(
    (a) =>
      a.provider === agent?.provider &&
      a.state === "connected" &&
      a.identity === agent.identity,
  );
  const gap = !chosen.length
    ? "Choose a channel."
    : !requesters.length
      ? "Choose who can ask."
      : !approvers.length
        ? "Choose who can approve."
        : respond && !accounts
          ? "Still loading your subscriptions. Try again."
          : respond && agent && !usable
            ? "Choose a connected subscription or Server API."
            : "";
  const channel = directory?.channels?.items.find((c) => c.id === chosen[0]);
  const joins = !!channel && !channel.private && !channel.member;
  return (
    <form
      className="connForm"
      aria-label={
        link ? "Settings for " + names.channel(link.channel) : "Link channel"
      }
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        setTried(true);
        if (gap) return;
        save({
          repo: link?.repo ?? data.get("repo"),
          team: link?.team ?? team,
          channel: chosen[0],
          requesters: requesters.join(","),
          approvers: approvers.join(","),
          prompt: data.get("prompt"),
          enabled: data.has("enabled"),
          respond,
          code: data.has("code"),
          agent:
            respond && agent
              ? { ...agent, model: agent.model.trim() || "default" }
              : undefined,
          join: joins && data.has("enabled"),
        });
      }}
    >
      {!link && (
        <>
          <Project projects={projects} />
          <Picker
            label="Channel"
            placeholder="Find a channel"
            pattern={/^[CG][A-Z0-9]{5,31}$/}
            options={(directory?.channels?.items ?? []).map((c) => ({
              id: c.id,
              name: "#" + c.name,
              detail: links.some((l) => l.channel === c.id)
                ? "Already linked"
                : c.private
                  ? "Private"
                  : "",
              disabled: links.some((l) => l.channel === c.id),
            }))}
            note={directory?.channels?.note}
            value={chosen}
            change={setChosen}
          />
          <p>
            {joins
              ? "The app joins this channel when you save."
              : "A private channel is listed after someone invites the app to it in Slack."}
          </p>
        </>
      )}
      {(
        [
          ["Who can ask", requesters, setRequesters],
          ["Who can approve", approvers, setApprovers],
        ] as const
      ).map(([label, value, change]) => (
        <Picker
          key={label}
          many
          label={label}
          {...person(directory)}
          value={value}
          change={change}
        />
      ))}
      <div className="connField">
        <label>
          Agent instructions
          <textarea
            name="prompt"
            required
            maxLength={4000}
            defaultValue={
              link?.prompt ??
              "Clarify the scope and acceptance criteria before defining the request."
            }
          />
        </label>
      </div>
      <label className="slackCheck">
        <input
          name="respond"
          type="checkbox"
          checked={respond}
          onChange={(e) => setRespond(e.target.checked)}
        />
        Let the agent reply in Slack
        <small>
          It asks questions and posts a definition with approval buttons.
          Applies to new requests.
        </small>
      </label>
      {respond && (
        <label className="slackCheck slackCode">
          <input
            name="code"
            type="checkbox"
            defaultChecked={!link?.respond || !!link.code}
          />
          Let the agent read this project’s code
          <small>
            It looks up files on the default branch before it asks or defines.
            It cannot change code or run commands. Everyone in the channel can
            read its replies.
          </small>
        </label>
      )}
      {respond && accounts && (
        <div className="slackModel">
          {(accounts.length > 0 || agent) && (
            <ModelChoice
              accounts={accounts}
              value={agent}
              onChange={setAgent}
              disabled={busy}
              purpose="Everyone who can ask here uses this account and its limits, while MergeYard runs on this Mac"
            />
          )}
          {!agent && !model && (
            <p>
              Server API has no Anthropic API key and default model yet
              {accounts.some((a) => a.state === "connected")
                ? ". Choose your subscription, or add them in Connections."
                : ". Add them in Connections."}
            </p>
          )}
          {!!link?.provider && !lent && (
            <p>
              Another administrator’s subscription replies now. Saving replaces
              it with your choice here.
            </p>
          )}
        </div>
      )}
      <label className="slackCheck">
        <input
          name="enabled"
          type="checkbox"
          defaultChecked={link ? !!link.enabled : true}
        />
        Accept requests from this channel
      </label>
      {((tried && gap) || error) && <p role="alert">{gap || error}</p>}
      <div className="connButtons">
        <button className="primary" disabled={busy}>
          {busy ? "Checking with Slack…" : "Save channel"}
        </button>
        <button type="button" disabled={busy} onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Recipients({
  contacts,
  projects,
  directory,
  names,
  team,
  busy,
  send,
}: Shared) {
  const title = useId();
  const [adding, setAdding] = useState(false);
  const [member, setMember] = useState<string[]>([]);
  const [error, setError] = useState("");
  const close = () => {
    setAdding(false);
    setMember([]);
    setError("");
  };
  const post = (data: unknown) => {
    setError("");
    send("slack/contacts", data, close, undefined, setError);
  };
  return (
    <section className="subs conns slackPart" aria-labelledby={title}>
      <div className="subsHead">
        <div>
          <h2 id={title}>Notification recipients</h2>
          <p>
            A workflow’s Slack step sends a direct message to the pull request’s
            author. Link each author’s GitHub account to their Slack account.
          </p>
        </div>
        <div className="subsActions">
          <button
            aria-expanded={adding}
            disabled={busy || !team || !projects.length || adding}
            onClick={() => {
              setError("");
              setAdding(true);
            }}
          >
            Link person
          </button>
        </div>
      </div>
      <ul role="list">
        {adding && (
          <li>
            <form
              className="connForm"
              aria-label="Link person"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                if (!member.length) return setError("Choose a Slack account.");
                post({
                  repo: data.get("repo"),
                  login: String(data.get("login")).trim(),
                  team,
                  member: member[0],
                });
              }}
            >
              <Project projects={projects} />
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
          </li>
        )}
        {!contacts.length && !adding && (
          <li>
            <p className="slackEmpty">No one is linked yet.</p>
          </li>
        )}
        {contacts.map((c) => (
          <li key={c.repo + " " + c.login}>
            <div className="subsText">
              <h3>
                {c.login} → {names.person(c.member)} <span>{c.repo}</span>
              </h3>
            </div>
            <div className="subsActions">
              <button
                aria-label={"Unlink · " + c.login + " · " + c.repo}
                disabled={busy}
                onClick={() => post({ ...c, remove: true })}
              >
                Unlink
              </button>
            </div>
          </li>
        ))}
      </ul>
      {error && !adding && (
        <p className="subsNote" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function Project({ projects }: { projects: { repo: string }[] }) {
  return (
    <div className="connField">
      <label>
        Project
        <select name="repo">
          {projects.map((p) => (
            <option key={p.repo}>{p.repo}</option>
          ))}
        </select>
      </label>
    </div>
  );
}

type Option = { id: string; name: string; detail: string; disabled?: boolean };
const person = (directory?: Directory) => ({
  placeholder: "Find a person",
  pattern: /^[UW][A-Z0-9]{5,31}$/,
  options: (directory?.people?.items ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    detail: [p.full, p.guest && "Guest"].filter(Boolean).join(" · "),
  })),
  note: directory?.people?.note,
});

const SHOWN = 50;
/** Finds by name. An exact ID also works when Slack does not list it. */
function Picker({
  label,
  placeholder,
  pattern,
  options,
  note,
  many,
  value,
  change,
}: {
  label: string;
  placeholder: string;
  pattern: RegExp;
  options: Option[];
  note?: string | null;
  many?: boolean;
  value: string[];
  change: (value: string[]) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const words = query.trim().replace(/^[#@]/, "").toLowerCase();
  const exact = query.trim().toUpperCase();
  const matches = options.filter(
    (o) =>
      !value.includes(o.id) &&
      (o.name + " " + o.detail + " " + o.id).toLowerCase().includes(words),
  );
  if (
    pattern.test(exact) &&
    !value.includes(exact) &&
    !options.some((o) => o.id === exact)
  )
    matches.unshift({ id: exact, name: "Use ID " + exact, detail: "" });
  const nameOf = (item: string) =>
    options.find((o) => o.id === item)?.name ?? item;
  function pick(option?: Option) {
    if (!option || option.disabled) return;
    change(many ? [...value, option.id] : [option.id]);
    setQuery("");
    setOpen(!!many);
    if (many) input.current?.focus();
  }
  const remove = (item: string): ReactNode => (
    <button
      type="button"
      aria-label={"Remove " + nameOf(item) + " · " + label}
      onClick={() => {
        change(value.filter((v) => v !== item));
        requestAnimationFrame(() => input.current?.focus());
      }}
    >
      ×
    </button>
  );
  const full = !many && value.length > 0;
  return (
    <div
      className="connField slackPicker"
      onFocus={(e) => {
        if (e.target === input.current) setOpen(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <label htmlFor={full ? undefined : id}>{label}</label>
      {value.length > 0 && (
        <ul className="slackChosen" aria-label={label + ", chosen"}>
          {value.map((item) => (
            <li key={item}>
              {nameOf(item)}
              {remove(item)}
            </li>
          ))}
        </ul>
      )}
      {!full && (
        <input
          id={id}
          ref={input}
          type="search"
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            // Enter chooses here. It must not save a half-filled form.
            e.preventDefault();
            if (words) pick(matches.find((o) => !o.disabled));
          }}
        />
      )}
      {!full && open && (
        // WebKit does not focus a clicked button, so keep the input focused.
        <div className="slackOptions" onMouseDown={(e) => e.preventDefault()}>
          {matches.slice(0, SHOWN).map((o) => (
            <button
              key={o.id}
              type="button"
              disabled={o.disabled}
              onClick={() => pick(o)}
            >
              {o.name} {o.detail && <small>{o.detail}</small>}
            </button>
          ))}
          {!matches.length && (
            <p>{words ? "No match." : "Slack lists nothing to choose."}</p>
          )}
          {matches.length > SHOWN && <p>Type a name to see more.</p>}
          {note && <p>{note} You can also enter an exact Slack ID.</p>}
        </div>
      )}
    </div>
  );
}
