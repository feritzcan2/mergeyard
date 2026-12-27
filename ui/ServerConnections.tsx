import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import "./subscriptions.css";
import "./server-connections.css";

export type Connection = {
  key: string;
  label: string;
  configured: boolean;
  managed: boolean;
  model: string | null;
};
type Field = {
  key: string;
  label: string;
  hint: string;
  /** Shown above the field while the service is set up step by step. */
  guide?: ReactNode;
  source?: string;
  required?: boolean;
};
type Removal = { label: string; keys: string[]; impact: string };
export type Status = { text: string; tone?: "ok" | "warn" };
type Check = {
  state: "ok" | "warning" | "rejected" | "unavailable";
  detail: string;
  checked: number;
};
export type ConnectionChecks = Partial<
  Record<"read" | "publish" | "anthropic" | "slack" | "newrelic", Check>
>;
type Change = { key: string; value: string | null };
type Model = { id: string; name: string };
export type Service = {
  id: "github" | "anthropic" | "slack" | "newrelic";
  name: string;
  use: string;
  note?: ReactNode;
  fields: Field[];
  removals: Removal[];
  status: Status[];
};
type Props = {
  connections: Connection[];
  checks: ConnectionChecks;
  projects: { enabled: number; publish: number }[];
  refresh: () => Promise<unknown>;
  signedOut: () => void;
};

const MODEL = "MERGEYARD_MODEL";
const READ = "MERGEYARD_GITHUB_TOKEN";
const WRITE = "MERGEYARD_GITHUB_WRITE_TOKEN";
const ANTHROPIC = "MERGEYARD_ANTHROPIC_KEY";
const NEW_RELIC = "MERGEYARD_NEW_RELIC_KEY";
export const count = (n: number, noun: string) =>
  n + " " + noun + (n === 1 ? "" : "s");

// The server forgets a result once the value changes or it restarts.
export function checked(check?: Check): Status {
  if (!check) return { text: "Saved, not checked" };
  const at = new Date(check.checked * 1000);
  const when =
    at.toDateString() === new Date().toDateString()
      ? at.toLocaleTimeString([], { timeStyle: "short" })
      : at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return {
    text: check.detail + " · Checked " + when,
    tone: check.state === "ok" ? "ok" : "warn",
  };
}

/** Every service that the server can hold credentials for. */
export function serverServices(
  connections: Connection[],
  checks: ConnectionChecks,
  projects: Props["projects"],
): Service[] {
  const find = (key: string) => connections.find((c) => c.key === key);
  const has = (key: string) => !!find(key)?.configured;
  const model = find(MODEL)?.model;
  return [
    {
      id: "github",
      name: "GitHub",
      use: "Reads pull requests and code. Publishing is optional.",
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
          hint: "Separate token with write access to Pull requests, and to Contents for publishing drafts. The check confirms the account, not write access. Each project and workflow must also allow publishing.",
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
            count(projects.filter((p) => p.publish).length, "project") +
            ".",
        },
      ],
      status: [
        has(READ)
          ? checked(checks.read)
          : has(WRITE)
            ? { text: "Read token missing", tone: "warn" }
            : { text: "Not connected · Public repositories only" },
        ...(has(WRITE)
          ? [
              {
                ...checked(checks.publish),
                text: "Publishing · " + checked(checks.publish).text,
              },
            ]
          : []),
      ],
    },
    {
      id: "anthropic",
      name: "Anthropic API",
      use: "Runs automated reviews and Assistant through the server.",
      fields: [
        {
          key: ANTHROPIC,
          label: "API key",
          hint: "Usage is billed to this key’s account, separately from a Claude subscription.",
          source: "https://platform.claude.com/settings/keys",
          required: true,
        },
        {
          key: MODEL,
          label: "Default model",
          hint: "Used by Assistant and by agents without their own model.",
        },
      ],
      removals: [
        {
          label: "Disconnect",
          keys: [ANTHROPIC, MODEL],
          impact:
            "Reviews and Assistant requests that use the server API stop working. Personal subscriptions are not affected.",
        },
      ],
      status: has(ANTHROPIC)
        ? [
            checked(checks.anthropic),
            model
              ? { text: "Default model · " + model }
              : { text: "No default model", tone: "warn" },
          ]
        : [{ text: "Not connected" }],
    },
    {
      id: "newrelic",
      name: "New Relic",
      use: "Optional. Checks production data in workflows.",
      fields: [
        {
          key: NEW_RELIC,
          label: "User API key",
          hint: "Use a dedicated user with read-only access. The account and region are set in each workflow check.",
          source: "https://one.newrelic.com/api-keys",
          required: true,
        },
      ],
      removals: [
        {
          label: "Disconnect",
          keys: [NEW_RELIC],
          impact: "Workflow steps that query New Relic will be blocked.",
        },
      ],
      status: [
        has(NEW_RELIC) ? checked(checks.newrelic) : { text: "Not connected" },
      ],
    },
  ];
}

export function ServerConnections({
  connections,
  checks,
  projects,
  refresh,
  signedOut,
}: Props) {
  const title = useId();
  const [open, setOpen] = useState<string>();
  const find = (key: string) => connections.find((c) => c.key === key);
  const services = serverServices(connections, checks, projects);

  return (
    <section className="subs conns" aria-labelledby={title}>
      <div className="subsHead">
        <h2 id={title}>Server connections</h2>
        <p>
          Used by all projects on this server. Credentials are stored in
          owner-only files here and are never shown again.
        </p>
      </div>
      <ul role="list">
        {services.map((service) => (
          <ConnectionRow
            key={service.name}
            service={service}
            find={find}
            open={open === service.name}
            toggle={(show) => setOpen(show ? service.name : undefined)}
            refresh={refresh}
            signedOut={signedOut}
          />
        ))}
      </ul>
    </section>
  );
}

export function ConnectionRow({
  service,
  find,
  open,
  toggle,
  refresh,
  signedOut,
  autoFocus = true,
}: {
  service: Service;
  find: (key: string) => Connection | undefined;
  open: boolean;
  toggle: (open: boolean) => void;
  refresh: Props["refresh"];
  signedOut: () => void;
  autoFocus?: boolean;
}) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<Removal>();
  // Changes the service could not confirm because it did not answer.
  const [unchecked, setUnchecked] = useState<Change[]>();
  const [models, setModels] = useState<Model[]>();
  const [note, setNote] = useState("");
  const { name, fields } = service;
  const editable = fields.filter((f) => !find(f.key)?.managed);
  const configured = fields.some((f) => find(f.key)?.configured);
  // Slack answers only for both tokens together.
  const checkable =
    service.id === "slack"
      ? fields.every((f) => find(f.key)?.configured)
      : fields.some((f) => f.key !== MODEL && find(f.key)?.configured);
  const savedModel = find(MODEL)?.model ?? "";
  const [model, setModel] = useState(savedModel);
  const removals = service.removals
    .map((r) => ({
      ...r,
      keys: r.keys.filter((k) => find(k)?.configured && !find(k)?.managed),
    }))
    .filter((r) => r.keys.length);

  // Opening the Anthropic form lists the models its saved key can use.
  useEffect(() => {
    if (!open) return;
    setModel(savedModel);
    if (service.id !== "anthropic" || !checkable) return;
    let live = true;
    void ask({}).then((reply) => {
      if (live && reply?.models) setModels(reply.models);
      if (live) void refresh().catch(() => {});
    });
    return () => {
      live = false;
    };
  }, [open]);

  function clear() {
    setError("");
    setNote("");
    setUnchecked(undefined);
  }
  function close() {
    clear();
    setModels(undefined);
    setRemoving(undefined);
    toggle(false);
    // After a save the button is still disabled until the next render.
    requestAnimationFrame(() => opener.current?.focus());
  }

  // Undefined when there was no usable answer; the reason is then on screen.
  async function ask(values: Record<string, string | null>): Promise<
    | {
        state: "checked" | "rejected" | "unavailable";
        message?: string;
        models?: Model[] | null;
      }
    | undefined
  > {
    try {
      const response = await fetch("/api/v1/connections/check", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ service: service.id, values }),
      });
      if (response.status === 401) {
        signedOut();
        return;
      }
      const reply = await response.json().catch(() => null);
      if (response.ok && reply) return reply;
      setError(reply?.error || "Could not check " + name + ". Try again.");
    } catch {
      setError(
        "MergeYard did not answer. Check that it is running and try again.",
      );
    }
  }

  async function checkNow() {
    clear();
    setBusy(true);
    // The result, good or bad, comes back with the refreshed status.
    await ask({});
    await refresh().catch(() => {});
    setBusy(false);
  }

  async function save(changes: Change[], form: HTMLFormElement) {
    clear();
    setBusy(true);
    const reply = await ask(
      Object.fromEntries(changes.map((c) => [c.key, c.value])),
    );
    if (reply?.state === "checked") await refresh().catch(() => {});
    setBusy(false);
    if (!reply) return;
    if (reply.state !== "checked") {
      setError((reply.message ?? "") + " Nothing was saved.");
      if (reply.state === "unavailable") setUnchecked(changes);
      if (reply.models) setModels(reply.models);
      return;
    }
    // A first key makes the model list available, so stay for that choice.
    if (
      reply.models?.length &&
      !model &&
      !changes.some((c) => c.key === MODEL)
    ) {
      form.reset();
      setModels(reply.models);
      setNote("Key saved. Choose a default model.");
    } else close();
  }

  // Stores values without contacting the service, one at a time.
  async function apply(changes: Change[]) {
    clear();
    setBusy(true);
    let problem = "";
    for (const change of changes) {
      const label = fields.find((f) => f.key === change.key)?.label;
      try {
        const response = await fetch("/api/v1/connections", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(change),
        });
        if (response.status === 401) return signedOut();
        if (response.ok) continue;
        problem =
          response.status === 400
            ? label + " contains spaces or unsupported characters."
            : response.status === 409
              ? label + " is managed by the server environment."
              : "Could not update " + label + ". Try again.";
      } catch {
        problem =
          "MergeYard did not answer. Check that it is running and try again.";
      }
      break;
    }
    await refresh().catch(() => {});
    setBusy(false);
    if (problem) setError(problem);
    else close();
  }

  function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const changes = editable.flatMap((f) => {
      if (f.key === MODEL)
        return model.trim() === savedModel
          ? []
          : [{ key: f.key, value: model.trim() || null }];
      const value = String(data.get(f.key) ?? "").trim();
      return value ? [{ key: f.key, value }] : [];
    });
    if (changes.length) void save(changes, form);
    else setError("Enter a new value to save.");
  }

  return (
    <li aria-busy={busy}>
      <div className="subsText">
        <h3>{name}</h3>
        <div role="status">
          {service.status.map((status, i) => (
            <p key={i} className={"subsState " + (status.tone ?? "")}>
              {status.text}
            </p>
          ))}
        </div>
        <p>{service.use}</p>
        {!open && error && <p role="alert">{error}</p>}
      </div>
      <div className="subsActions">
        {!editable.length && <small>Managed by server environment</small>}
        {checkable && !open && (
          <button
            aria-label={"Check · " + name}
            disabled={busy}
            onClick={() => void checkNow()}
          >
            {busy ? "Checking…" : "Check"}
          </button>
        )}
        {editable.length > 0 && (
          <button
            ref={opener}
            aria-label={(configured ? "Manage" : "Connect") + " · " + name}
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            disabled={busy}
            onClick={() => {
              if (open) return close();
              clear();
              toggle(true);
            }}
          >
            {configured ? "Manage" : "Connect"}
          </button>
        )}
      </div>
      {open && (
        <form
          id={id}
          className="connForm"
          aria-label={name + " connection"}
          onInput={() => setUnchecked(undefined)}
          onSubmit={(e) => {
            e.preventDefault();
            submit(e.currentTarget);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !busy) {
              e.stopPropagation();
              close();
            }
          }}
        >
          {service.note && <p className="connGuide">{service.note}</p>}
          {fields.map((f) => {
            const current = find(f.key);
            const input = id + f.key;
            return (
              <div key={f.key} className="connField">
                {f.guide && <p className="connGuide">{f.guide}</p>}
                <label htmlFor={input}>{f.label}</label>
                {current?.managed ? (
                  <p id={input}>
                    Managed by server environment
                    {current.model ? " · " + current.model : ""}
                  </p>
                ) : (
                  <>
                    {f.key === MODEL ? (
                      models?.length ? (
                        <select
                          id={input}
                          value={model}
                          aria-describedby={input + "-hint"}
                          onChange={(e) => setModel(e.target.value)}
                        >
                          <option value="">No default model</option>
                          {model && !models.some((m) => m.id === model) && (
                            <option value={model}>{model}</option>
                          )}
                          {models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name === m.id ? m.id : m.name + " · " + m.id}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id={input}
                          value={model}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="Save the key first to choose from a list"
                          aria-describedby={input + "-hint"}
                          onChange={(e) => setModel(e.target.value)}
                        />
                      )
                    ) : (
                      <input
                        id={input}
                        name={f.key}
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        autoFocus={autoFocus && f === editable[0]}
                        required={f.required && !current?.configured}
                        placeholder={
                          current?.configured
                            ? "Saved. Enter a new value to replace it"
                            : undefined
                        }
                        aria-describedby={input + "-hint"}
                      />
                    )}
                    <p id={input + "-hint"}>
                      {f.hint}
                      {f.source && (
                        <>
                          {" "}
                          Create it at <code>{f.source}</code>
                        </>
                      )}
                    </p>
                  </>
                )}
              </div>
            );
          })}
          {note && <p role="status">{note}</p>}
          {error && <p role="alert">{error}</p>}
          {removing ? (
            <div className="connRemove" role="group" aria-label="Confirm">
              <p role="status">{removing.impact}</p>
              <div className="connButtons">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void apply(
                      removing.keys.map((key) => ({ key, value: null })),
                    )
                  }
                >
                  {removing.label}
                </button>
                <button
                  type="button"
                  autoFocus
                  disabled={busy}
                  onClick={() => setRemoving(undefined)}
                >
                  Keep
                </button>
              </div>
            </div>
          ) : (
            <div className="connButtons">
              <button className="primary" disabled={busy}>
                {busy ? "Checking…" : "Save and check"}
              </button>
              {unchecked && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void apply(unchecked)}
                >
                  Save without checking
                </button>
              )}
              <button type="button" disabled={busy} onClick={close}>
                Cancel
              </button>
              <span />
              {removals.map((r) => (
                <button
                  key={r.label}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setRemoving(r);
                  }}
                >
                  {r.label}…
                </button>
              ))}
            </div>
          )}
        </form>
      )}
    </li>
  );
}
