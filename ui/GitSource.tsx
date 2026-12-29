import { createContext, useEffect, useId, useRef, useState } from "react";
import type { Snapshot } from "./app";
import { ConnectComputer, isOnline } from "./Computers";
import { Settings } from "./Field";
import { repositorySlug } from "./repository";
import { SaveState, useSaving, type Send } from "./saving";
import "./git-source.css";

/** Where the repository of a project is, when it has only a Git address. */
export type Source = { url: string; username: string | null; lend: boolean };

/** Whether the project shown has only a Git address, without pull requests. */
export const OnlyGit = createContext(false);

/** An address as people say it. */
export const shortAddress = (url: string) =>
  url.replace(/^\w+:\/\//, "").replace(/\.git$/, "");
export const addressOf = (p: { repo: string; source?: Source | null }) =>
  p.source ? shortAddress(p.source.url) : p.repo;

const web = (address: string) => {
  try {
    const url = new URL(address);
    return url.host && url.pathname.length > 1 ? url : undefined;
  } catch {}
};
/** The server of an address, or nothing if it is not complete. */
const hostOf = (address: string) =>
  web(address)?.host ??
  /^[\w.-]+@([\w.-]+):[^/\s]\S*$/.exec(address)?.[1] ??
  "";
/** An address that a computer can be connected with. It is a part of a command,
 * so it has no password and nothing that a shell reads. */
function connectable(address: string) {
  const url = web(address);
  if (!url) return /^[\w.-]+@[\w.-]+:[\w./~+-]+$/.test(address) ? address : "";
  if (url.protocol !== "https:" && url.protocol !== "ssh:") return "";
  url.password = url.search = url.hash = "";
  if (url.protocol === "https:") url.username = "";
  return /^[\w@:/.~+%-]+$/.test(url.href) ? url.href : "";
}
/** Takes a sign-in out of an address that was pasted with it. */
function split(address: string) {
  const url = web(address);
  if (url?.protocol !== "https:" || !url.password) return;
  try {
    const [username, secret] = [url.username, url.password].map(
      decodeURIComponent,
    );
    url.username = url.password = "";
    return { address: url.href, username, secret };
  } catch {}
}

type Folder = {
  path: string;
  /** From the top to this folder. */
  way: { name: string; path: string }[];
  folders: { name: string; path: string; git: boolean }[];
  git: boolean;
  url?: string;
  problem?: string;
  /** The computer can open its own window to choose a folder. */
  window: boolean;
};
const isPath = (text: string) => /^([/\\~]|[a-z]:)/i.test(text);

/** Walks through the folders of a computer to a repository that is there. */
function Folders({
  computer,
  choose,
  signedOut,
}: {
  computer: string;
  /** Gets the address that the folder comes from. */
  choose: (url: string) => void;
  signedOut: () => void;
}) {
  // Without a path it is the home folder, where people start to look.
  const [look, setLook] = useState({ path: "", ask: false });
  // A home folder can be a repository, but nobody chose it yet.
  const [at, setAt] = useState<Folder & { chosen: boolean }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  /** In this page, although the computer has a window for it. */
  const [browse, setBrowse] = useState(false);
  const [inside, setInside] = useState(false);
  const [text, setText] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const open = (path: string) => setLook({ path, ask: false });
  const ask = () => setLook({ path: "", ask: true });
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void (async () => {
      let problem = "MergeYard did not answer.";
      try {
        const response = await fetch("/api/v1/folders", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ computer, ...look }),
          signal: controller.signal,
        });
        if (response.status === 401) return signedOut();
        const body = await response.json();
        if (response.ok) {
          setLoading(false);
          // The person closed the window.
          if (!body) return;
          const chosen = look.ask || !!look.path;
          setAt({ ...body, chosen });
          setText("");
          setInside(false);
          list.current?.scrollTo(0, 0);
          choose(chosen && !body.problem ? (body.url ?? "") : "");
          return;
        }
        problem = body.error || problem;
      } catch {}
      if (controller.signal.aborted) return;
      setLoading(false);
      setError(problem);
    })();
    return () => controller.abort();
  }, [computer, look]);
  const window = at?.window && !browse;
  const failed = error && (
    <p role="alert">
      {error}{" "}
      <button type="button" onClick={() => setLook({ ...look })}>
        Retry
      </button>
    </p>
  );
  if (at?.git && at.chosen && !inside)
    return (
      <div className="gitFolders" aria-busy={loading}>
        <div className="gitChosen">
          <div>
            <strong>{at.way.at(-1)?.name}</strong>
            <code>{at.path}</code>
            <p role="status" className={at.problem ? "bad" : undefined}>
              {at.problem || "Comes from " + shortAddress(at.url ?? "")}
            </p>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() =>
              window ? ask() : open((at.way.at(-2) ?? at.way[0]).path)
            }
          >
            Change…
          </button>
        </div>
        {!window && at.folders.length > 0 && (
          <button
            type="button"
            className="gitQuiet"
            onClick={() => {
              choose("");
              setInside(true);
            }}
          >
            Look for a repository inside it
          </button>
        )}
        {failed}
      </div>
    );
  if (!at || window)
    return (
      <div className="gitFolders" aria-busy={loading}>
        {at && (
          <div className="gitWindow">
            <button type="button" disabled={loading} onClick={ask}>
              Choose folder…
            </button>
            <button
              type="button"
              className="gitQuiet"
              onClick={() => {
                setBrowse(true);
                open("");
              }}
            >
              Browse in this page
            </button>
          </div>
        )}
        {failed || (
          <p
            role="status"
            className={!loading && at?.chosen ? "bad" : undefined}
          >
            {!at
              ? "Loading…"
              : loading && look.ask
                ? "Choose the folder in the window that opened."
                : at.chosen
                  ? at.path + " is not a Git repository. Choose another folder."
                  : "Choose the folder of your repository."}
          </p>
        )}
      </div>
    );
  const wanted = isPath(text.trim()) ? "" : text.trim().toLowerCase();
  const shown = at.folders
    .filter((f) => f.name.toLowerCase().includes(wanted))
    .sort((a, b) => Number(b.git) - Number(a.git));
  return (
    <div className="gitFolders" aria-busy={loading}>
      <nav className="gitFolderPath" aria-label="Folder">
        {at.way.map((step, i) => (
          <button
            type="button"
            key={step.path}
            disabled={loading}
            aria-current={i === at.way.length - 1 ? "location" : undefined}
            onClick={() => open(step.path)}
          >
            {step.name}
          </button>
        ))}
      </nav>
      <input
        type="search"
        aria-label="Find a folder or enter its path"
        placeholder="Find a folder or enter its path"
        value={text}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          // The form around it would create the project.
          e.preventDefault();
          const path = isPath(text.trim())
            ? text.trim()
            : wanted && shown[0]?.path;
          if (path && !loading) open(path);
        }}
      />
      <div ref={list} role="group" aria-label="Folders">
        {shown.map((f) => (
          <button
            type="button"
            key={f.path}
            disabled={loading}
            onClick={() => open(f.path)}
          >
            <span>{f.name}</span>
            {f.git ? <small>Git repository</small> : <i aria-hidden>›</i>}
          </button>
        ))}
        {!shown.length && (
          <p>{wanted ? "No folder has this name." : "No folders here."}</p>
        )}
      </div>
      {failed || <p role="status">Choose the folder of your repository.</p>}
    </div>
  );
}

function SignInFields({
  username,
  secret,
  set,
}: {
  username: string;
  secret: string;
  set: (username: string, secret: string) => void;
}) {
  return (
    <div className="gitSignIn">
      <label>
        Username
        <input
          value={username}
          maxLength={200}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={(e) => set(e.target.value, secret)}
        />
      </label>
      <label>
        Password or access token
        <input
          type="password"
          value={secret}
          maxLength={4096}
          autoComplete="new-password"
          onChange={(e) => set(username, e.target.value)}
        />
      </label>
    </div>
  );
}
const LEND = "Let agents push with this sign-in";
const LENT =
  "Coding agents get it to push new branches, also in a container, and can read it. Without this, MergeYard only fetches the code with it.";

/** Adds a project by a folder on a computer or by its Git address. */
export function GitSource({
  form,
  folder,
  name,
  snapshot,
  busy,
  send,
  github,
  created,
  fail,
  signedOut,
}: {
  /** The ID of the form, for the button below it. */
  form: string;
  /** Otherwise the address is typed. */
  folder: boolean;
  name: string;
  snapshot: Snapshot;
  busy: boolean;
  send: (
    path: string,
    body: unknown,
    done: (value: any) => void,
    conflict?: (reason: string) => void,
    failed?: (reason: string) => void,
  ) => Promise<void>;
  /** Adds a repository that GitHub itself can show. Missing without access. */
  github?: (slug: string) => void;
  created: (repo: string) => void;
  fail: (reason: string) => void;
  signedOut: () => void;
}) {
  const help = useId();
  const computers = snapshot.computers ?? [];
  const [chosen, setChosen] = useState("");
  const computer =
    computers.find((c) => c.id === chosen) ??
    computers.find((c) => isOnline(snapshot, c.id)) ??
    computers[0];
  const [found, setFound] = useState("");
  const [typed, setTyped] = useState("");
  const [own, setOwn] = useState(false);
  const [username, setUsername] = useState("");
  const [secret, setSecret] = useState("");
  const [lend, setLend] = useState(true);
  const address = folder ? found : typed.trim();
  const slug = repositorySlug(address);
  // A computer that goes offline must not hand the form to another one.
  useEffect(() => {
    if (computer) setChosen(computer.id);
  }, [computer?.id]);
  // A password is for one server and is sent through one computer.
  const place = computer?.id + " " + hostOf(address);
  const pasted = useRef("");
  useEffect(() => {
    if (pasted.current !== hostOf(address)) setSecret("");
    pasted.current = "";
  }, [place]);
  function type(text: string) {
    fail("");
    const parts = split(text.trim());
    setTyped(parts?.address ?? text);
    if (!parts) return;
    if (hostOf(parts.address) !== hostOf(address))
      pasted.current = hostOf(parts.address);
    setOwn(true);
    setUsername(parts.username);
    setSecret(parts.secret);
  }
  const reachable = (github && slug) || connectable(typed.trim());
  if (!computer)
    return (
      <>
        <p>
          MergeYard reaches this repository from one of your computers. Connect
          one first.
        </p>
        <label>
          Git address
          <input
            value={typed}
            maxLength={1000}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="https://gitlab.example.com/team/project.git"
            onChange={(e) => type(e.target.value)}
          />
        </label>
        {reachable && (
          <ConnectComputer
            key={typed}
            snapshot={snapshot}
            busy={busy}
            send={send}
            repo={reachable}
          />
        )}
      </>
    );
  function add() {
    if (!name.trim()) return fail("Enter a project name.");
    if (!address)
      return fail(
        folder
          ? "Choose the folder of a repository that has an origin."
          : "Enter the address that you use with git clone.",
      );
    if (slug && github && !own) return github(slug);
    if (own && (!username.trim() || !secret))
      return fail("Enter the username and the password or access token.");
    fail("");
    void send(
      "projects/address",
      {
        name: name.trim(),
        address,
        computer: computer!.id,
        lend,
        ...(own && { login: { username, secret } }),
      },
      ({ repo }) => created(repo),
      fail,
      fail,
    );
  }
  return (
    <form
      id={form}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        add();
      }}
    >
      {computers.length > 1 && (
        <label>
          Computer
          <select
            value={computer.id}
            onChange={(e) => {
              setFound("");
              setChosen(e.target.value);
            }}
          >
            {computers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {isOnline(snapshot, c.id) ? "" : " · Offline"}
              </option>
            ))}
          </select>
        </label>
      )}
      {folder ? (
        <Folders
          key={computer.id}
          computer={computer.id}
          choose={(url) => {
            fail("");
            setFound(url);
          }}
          signedOut={signedOut}
        />
      ) : (
        <label>
          Git address
          <input
            value={typed}
            maxLength={1000}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-describedby={help}
            placeholder="https://gitlab.example.com/team/project.git"
            onChange={(e) => type(e.target.value)}
          />
        </label>
      )}
      <p id={help}>
        {slug && github && !own
          ? "This repository is on GitHub, so MergeYard also works with its pull requests."
          : `Every job gets a fresh copy from this address, with the Git sign-in of ${computer.name}. ${folder ? "Your folder stays as it is. Changes that are not pushed are not included." : ""}`}
      </p>
      <label className="check">
        <input
          type="checkbox"
          checked={own}
          onChange={(e) => {
            fail("");
            setOwn(e.target.checked);
          }}
        />
        Use another username and password
      </label>
      {own && (
        <>
          <SignInFields
            username={username}
            secret={secret}
            set={(name, word) => {
              setUsername(name);
              setSecret(word);
            }}
          />
        </>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={lend}
          onChange={(e) => setLend(e.target.checked)}
        />
        {LEND}
      </label>
      <p>{LENT}</p>
    </form>
  );
}

/** The address of a project and how its computer signs in there. */
export function SourceSettings({
  repo,
  computer,
  source,
  busy,
  send,
}: {
  repo: string;
  /** Where it runs now. A sign-in is meant for this one. */
  computer?: string;
  source: Source;
  busy: boolean;
  send: Send;
}) {
  const [saved, save, refuse] = useSaving(send);
  const [editing, edit] = useState(false);
  const [lend, setLend] = useState<boolean>();
  const [username, setUsername] = useState("");
  const [secret, setSecret] = useState("");
  const change = (body: object) =>
    save(
      "projects/source",
      { repo, lend: source.lend, ...(computer && { computer }), ...body },
      () => {
        edit(false);
        setSecret("");
      },
      refuse,
    );
  return (
    <Settings title="Repository">
      <div className="field">
        <span>Address</span>
        <div>
          <code className="gitAddress">{source.url}</code>
        </div>
      </div>
      <div className="field">
        <span>Signs in as</span>
        <div>
          <output>{source.username ?? "The computer’s own Git sign-in"}</output>
          {!editing && (
            <button
              disabled={busy}
              onClick={() => {
                refuse("");
                setUsername(source.username ?? "");
                edit(true);
              }}
            >
              Change…
            </button>
          )}
          {!editing && source.username !== null && (
            <button
              disabled={busy}
              onClick={() => void change({ remove: true })}
            >
              Use the computer’s sign-in
            </button>
          )}
        </div>
      </div>
      {editing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!username.trim() || !secret)
              return refuse(
                "Enter the username and the password or access token.",
              );
            void change({ login: { username, secret } });
          }}
        >
          <SignInFields
            username={username}
            secret={secret}
            set={(name, word) => {
              setUsername(name);
              setSecret(word);
            }}
          />
          <div className="gitSignInButtons">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                refuse("");
                setSecret("");
                edit(false);
              }}
            >
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              {busy ? "Checking…" : "Save sign-in"}
            </button>
          </div>
        </form>
      )}
      <label className="check">
        <input
          type="checkbox"
          disabled={busy}
          checked={lend ?? source.lend}
          onChange={async (e) => {
            // It stays as chosen until the server has answered.
            setLend(e.target.checked);
            await change({ lend: e.target.checked });
            setLend(undefined);
          }}
        />
        {LEND}
      </label>
      <p>{LENT}</p>
      <SaveState saved={saved} />
    </Settings>
  );
}
