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

type Folder = {
  path: string;
  parent?: string;
  folders: { name: string; path: string; git: boolean }[];
  git: boolean;
  url?: string;
  problem?: string;
};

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
  const [path, setPath] = useState("");
  const [at, setAt] = useState<Folder>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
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
          body: JSON.stringify({ computer, path }),
          signal: controller.signal,
        });
        if (response.status === 401) return signedOut();
        const body = await response.json();
        if (response.ok) {
          setAt(body);
          setLoading(false);
          list.current?.scrollTo(0, 0);
          choose(body.url && !body.problem ? body.url : "");
          return;
        }
        problem = body.error || problem;
      } catch {}
      if (controller.signal.aborted) return;
      setLoading(false);
      setError(problem);
    })();
    return () => controller.abort();
  }, [computer, path, attempt]);
  return (
    <div className="gitFolders" aria-busy={loading}>
      <div className="gitFolderPath">
        <button
          type="button"
          aria-label="Parent folder"
          disabled={loading || !at?.parent}
          onClick={() => setPath(at!.parent!)}
        >
          ↑
        </button>
        <code>{at?.path ?? "Loading…"}</code>
      </div>
      <div ref={list} role="group" aria-label="Folders">
        {at?.folders.map((f) => (
          <button
            type="button"
            key={f.path}
            disabled={loading}
            onClick={() => setPath(f.path)}
          >
            <span>{f.name}</span>
            {f.git && <small>Git repository</small>}
          </button>
        ))}
        {at && !at.folders.length && <p>No folders here.</p>}
      </div>
      {error ? (
        <p role="alert">
          {error}{" "}
          <button type="button" onClick={() => setAttempt(attempt + 1)}>
            Retry
          </button>
        </p>
      ) : (
        <p role="status" className={at?.problem ? "bad" : undefined}>
          {at?.problem ||
            (at?.url
              ? "Comes from " + shortAddress(at.url)
              : "Open the folder of your repository.")}
        </p>
      )}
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
  "Agents can then read it. Without this, MergeYard uses it only to fetch the code, and agents push only where the computer itself is signed in.";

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
  const [lend, setLend] = useState(false);
  const address = folder ? found : typed.trim();
  const slug = repositorySlug(address);
  if (!computer)
    return (
      <>
        <p>
          MergeYard reaches this repository from one of your computers. Connect
          one first.
        </p>
        <ConnectComputer snapshot={snapshot} busy={busy} send={send} />
      </>
    );
  function add() {
    if (!name.trim()) return fail("Enter a project name.");
    if (!address)
      return fail(
        folder
          ? "Open the folder of a repository that has an origin."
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
        ...(own && { login: { username, secret }, lend }),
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
            onChange={(e) => {
              fail("");
              setTyped(e.target.value);
            }}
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
          <label className="check">
            <input
              type="checkbox"
              checked={lend}
              onChange={(e) => setLend(e.target.checked)}
            />
            {LEND}
          </label>
          <p>{LENT}</p>
        </>
      )}
    </form>
  );
}

/** The address of a project and how its computer signs in there. */
export function SourceSettings({
  repo,
  source,
  busy,
  send,
}: {
  repo: string;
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
      { repo, lend: source.lend, ...body },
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
