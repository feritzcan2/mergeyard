import { useEffect, useState } from "react";
import type { Snapshot } from "./app";
import { CopyField } from "./CopyField";
import "./company-sign-in.css";

export type Sso = { issuer: string; client: string };
export type Person = {
  id: number;
  name: string;
  account: string;
  /** Nobody has given this person access yet. */
  role: "admin" | "viewer" | null;
  repos: string[];
};
type Send = (path: string, body: unknown, done: () => void) => unknown;

/** On the first page, if the server knows a company to ask. */
export function CompanyButton({
  busy,
  start,
}: {
  busy: boolean;
  start: () => void;
}) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    const asked = new AbortController();
    fetch("/api/v1/sso", { cache: "no-store", signal: asked.signal })
      .then((res) => (res.ok ? res.json() : undefined))
      .then((sso) => setAvailable(!!sso?.available))
      // The code still works.
      .catch(() => {});
    return () => asked.abort();
  }, []);
  return available ? (
    <button type="button" disabled={busy} onClick={start}>
      Sign in with company account
    </button>
  ) : null;
}

/** The settings and the people of the company, for administrators. */
export function CompanySignIn({
  snapshot,
  busy,
  send,
}: {
  snapshot: Snapshot;
  busy: boolean;
  send: Send;
}) {
  const { sso, people = [], projects } = snapshot;
  const [editing, edit] = useState(false);
  // Others cannot reach this computer to sign in.
  if (location.protocol !== "https:") return null;
  return (
    <>
      <article>
        <div>
          <h3>Company sign-in</h3>
          <p>
            {sso
              ? "People sign in with their company account. Whoever is new waits here until you give access."
              : "Let people sign in with their company account. Any service with OpenID Connect works."}
          </p>
          {sso && !editing && <small>{sso.issuer}</small>}
          {editing && (
            <form
              className="companyForm"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                const issuer = data.get("issuer");
                const client = data.get("client");
                if (
                  sso &&
                  (issuer !== sso.issuer || client !== sso.client) &&
                  !confirm(
                    "Everyone who signed in with the earlier settings loses access and has to be given it again. Continue?",
                  )
                )
                  return;
                send(
                  "sso/settings",
                  { issuer, client, secret: data.get("secret") },
                  () => edit(false),
                );
              }}
            >
              <label htmlFor="sso-return">
                Redirect address to register there
              </label>
              <CopyField
                id="sso-return"
                value={location.origin + "/sign-in/return"}
              />
              <label>
                Issuer address
                <input
                  required
                  name="issuer"
                  type="url"
                  placeholder="https://"
                  defaultValue={sso?.issuer}
                />
              </label>
              <label>
                Client ID
                <input
                  required
                  name="client"
                  autoComplete="off"
                  defaultValue={sso?.client}
                />
              </label>
              <label>
                Client secret
                <input
                  required={!sso}
                  name="secret"
                  type="password"
                  autoComplete="off"
                  placeholder={sso ? "Saved. Enter one to replace it" : ""}
                />
              </label>
              <div className="buttons">
                <button className="primary" disabled={busy}>
                  Save and check
                </button>
                <button type="button" onClick={() => edit(false)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
        {!editing && (
          <div className="buttons">
            <button disabled={busy} onClick={() => edit(true)}>
              {sso ? "Change" : "Set up"}
            </button>
            {sso && (
              <button
                disabled={busy}
                onClick={() => {
                  if (
                    confirm(
                      "Turn off company sign-in? Everyone who used it is signed out.",
                    )
                  )
                    send("sso/remove", {}, () => {});
                }}
              >
                Turn off
              </button>
            )}
          </div>
        )}
      </article>
      {sso && (
        <>
          <div className="bar">People</div>
          {people.length ? (
            people.map((person) => (
              <Access
                // What was saved elsewhere replaces what is chosen here.
                key={[person.id, person.role, ...person.repos].join()}
                person={person}
                projects={projects.map((p) => p.repo)}
                busy={busy}
                send={send}
              />
            ))
          ) : (
            <article>
              <p>Nobody has signed in with a company account yet.</p>
            </article>
          )}
        </>
      )}
    </>
  );
}

function Access({
  person,
  projects,
  busy,
  send,
}: {
  person: Person;
  projects: string[];
  busy: boolean;
  send: Send;
}) {
  const [role, setRole] = useState(person.role ?? "viewer");
  const [repos, setRepos] = useState(person.repos);
  const changed =
    role !== person.role ||
    (role === "viewer" &&
      [...repos].sort().join() !== [...person.repos].sort().join());
  return (
    <article aria-label={person.name}>
      <div>
        <h3>{person.name}</h3>
        <small>
          {person.account}
          {!person.role && " · Waiting for access"}
        </small>
        {role === "viewer" && (
          <div className="companyProjects">
            {projects.map((repo) => (
              <label key={repo}>
                <input
                  type="checkbox"
                  checked={repos.includes(repo)}
                  onChange={(e) =>
                    setRepos(
                      e.target.checked
                        ? [...repos, repo]
                        : repos.filter((r) => r !== repo),
                    )
                  }
                />
                {repo}
              </label>
            ))}
          </div>
        )}
      </div>
      <div className="buttons">
        <select
          aria-label={"Role of " + person.name}
          value={role}
          onChange={(e) => setRole(e.target.value as "admin" | "viewer")}
        >
          <option value="viewer">Viewer</option>
          <option value="admin">Administrator</option>
        </select>
        <button
          className="primary"
          disabled={busy || !changed || (role === "viewer" && !repos.length)}
          onClick={() =>
            send(
              "people",
              { id: person.id, role, repos: role === "viewer" ? repos : [] },
              () => {},
            )
          }
        >
          {person.role ? "Save" : "Give access"}
        </button>
        <button
          disabled={busy}
          onClick={() => {
            if (confirm("Remove " + person.name + "?"))
              send("people", { id: person.id, role: null }, () => {});
          }}
        >
          Remove
        </button>
      </div>
    </article>
  );
}
