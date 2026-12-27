import { useState } from "react";
import {
  agentProviders,
  describeAgentModel,
  type AgentModel,
  type AgentProvider,
} from "./ModelChoice";
import "./agents.css";

export type AgentRow = {
  id: string;
  name: string;
  version: number;
  body: string;
  canUndo?: number;
};
export type AgentConfig = AgentModel & {
  expertise: string;
  draftPaths: string[];
  fullRepository?: boolean;
};
export const canDraft = (c: AgentConfig) =>
  !!c.fullRepository || c.draftPaths.length > 0;
export const describeAccess = (c: AgentConfig) =>
  c.fullRepository
    ? "Can change the full repository"
    : c.draftPaths.length
      ? "Can change " + c.draftPaths.join(", ")
      : "Read only";
export type AgentProps = {
  agents: AgentRow[];
  model?: string;
  local?: boolean;
  busy: boolean;
  send: (path: string, data: unknown, done: () => void) => void;
  runs?: AgentRun[];
  projects?: { repo: string; workflow: number; graph: string | null }[];
};
type AgentRun = {
  repo: string;
  step: string | null;
  version: number | null;
  state: string;
  created: number;
};
const working = ["Queued", "Preparing", "Reviewing", "Sending"];
function ago(seconds: number) {
  const span = Math.max(0, Date.now() / 1000 - seconds);
  const units: [number, string][] = [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ];
  for (const [size, word] of units) {
    const n = Math.floor(span / size);
    if (n >= 1) return n + " " + word + (n === 1 ? "" : "s") + " ago";
  }
  return "Just now";
}
// Recent runs of each agent, found through the steps of saved workflows.
function activity(props: AgentProps) {
  const owner = new Map<string, string>();
  for (const p of props.projects ?? []) {
    if (!p.graph) continue;
    try {
      for (const step of JSON.parse(p.graph).steps ?? [])
        if (step?.identity?.name)
          owner.set(
            p.repo + "\n" + p.workflow + "\n" + step.id,
            step.identity.name,
          );
    } catch {}
  }
  const seen = new Map<string, { runs: number; last: number; busy: boolean }>();
  for (const r of props.runs ?? []) {
    const name = r.step && owner.get(r.repo + "\n" + r.version + "\n" + r.step);
    if (!name) continue;
    const entry = seen.get(name) ?? { runs: 0, last: 0, busy: false };
    entry.runs++;
    entry.last = Math.max(entry.last, r.created);
    entry.busy ||= working.includes(r.state);
    seen.set(name, entry);
  }
  return seen;
}
export function config(a: AgentRow): AgentConfig {
  return JSON.parse(a.body);
}
export function AgentEditor({
  current,
  model,
  local,
  busy,
  send,
  close,
}: { current?: AgentRow; close: (name?: string) => void } & Omit<
  AgentProps,
  "agents"
>) {
  const original = current && config(current);
  const initial = original?.provider ?? "server";
  const [provider, setProvider] = useState<AgentProvider>(initial);
  const personal = provider !== "server";
  // Codex can only review for now.
  const writes = provider !== "codex";
  const [access, setAccess] = useState(
    original?.fullRepository
      ? "full"
      : original?.draftPaths.length
        ? "limit"
        : "none",
  );
  return (
    <form
      className="agentEdit"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const read = (key: string) => String(data.get(key) || "").trim();
        const agent: AgentConfig = {
          provider,
          model: read("model"),
          expertise: read("expertise"),
          draftPaths: read("paths")
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
            .map((x) => (x.endsWith("/") ? x : x + "/")),
          ...(writes && access === "full" ? { fullRepository: true } : {}),
        };
        const name = read("name");
        send(
          "agents",
          { id: current?.id, version: current?.version ?? 0, name, agent },
          () => close(name),
        );
      }}
    >
      <label>
        Agent name
        <input
          name="name"
          required
          maxLength={100}
          defaultValue={current?.name}
        />
      </label>
      <label>
        Provider
        <select
          name="provider"
          value={provider}
          onChange={(e) => setProvider(e.target.value as AgentProvider)}
        >
          {Object.entries(agentProviders).map(([id, label]) => (
            <option key={id} value={id} disabled={!local && id !== "server"}>
              {label}
              {!local && id !== "server" ? " · local Mac only" : ""}
            </option>
          ))}
        </select>
      </label>
      {personal ? (
        <PersonalModel
          key={provider}
          provider={provider}
          original={provider === initial ? original?.model : undefined}
        />
      ) : (
        <label>
          Model ID
          <input
            name="model"
            required
            maxLength={128}
            defaultValue={
              initial === "server" ? (original?.model ?? model) : model
            }
          />
        </label>
      )}
      <label>
        Expertise
        <textarea
          name="expertise"
          required
          maxLength={8000}
          rows={4}
          defaultValue={original?.expertise}
          placeholder="What should this agent know across tasks?"
        />
      </label>
      {!writes ? (
        <small>Read only. Use your connected account for manual trials.</small>
      ) : (
        <>
          <label>
            Code access
            <select value={access} onChange={(e) => setAccess(e.target.value)}>
              <option value="none">Read only</option>
              <option value="limit">Selected directories</option>
              <option value="full">Full repository</option>
            </select>
          </label>
          {access === "limit" && (
            <label>
              Directories it may change
              <input
                name="paths"
                required
                defaultValue={original?.draftPaths.join(", ")}
                placeholder="src/, tests/"
              />
            </label>
          )}
          <small>
            {personal
              ? "Reviews use your account on this Mac. To write code, Claude Code runs with all its tools in the project VM and needs its own sign-in under Accounts. Project draft access still applies. The agent never receives the GitHub token."
              : "Project draft access still applies. The agent never receives the GitHub token or the model key."}
          </small>
        </>
      )}
      <div className="buttons">
        <button className="primary" disabled={busy || (personal && !local)}>
          {current ? "Save agent" : "Create agent"}
        </button>
        <button type="button" onClick={() => close()}>
          Cancel
        </button>
      </div>
    </form>
  );
}
function PersonalModel({
  provider,
  original = "default",
}: {
  provider: "claude" | "codex";
  original?: string;
}) {
  const claude = provider === "claude";
  const preset = original === "default" || (claude && original === "opus");
  const [selection, select] = useState(preset ? original : "");
  return (
    <>
      <label>
        Model
        <select
          name={selection ? "model" : undefined}
          value={selection}
          onChange={(e) => select(e.target.value)}
        >
          <option value="default">
            {claude ? "Claude Code" : "Codex"} default
          </option>
          {claude && <option value="opus">Opus</option>}
          <option value="">Other model ID</option>
        </select>
      </label>
      {!selection && (
        <label>
          Model ID
          <input
            name="model"
            required
            maxLength={80}
            autoCapitalize="off"
            spellCheck={false}
            pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"
            defaultValue={preset ? "" : original}
          />
        </label>
      )}
    </>
  );
}

function tint(name: string) {
  let sum = 0;
  for (const ch of name) sum = (sum * 31 + ch.charCodeAt(0)) >>> 0;
  return "agentFace t" + (sum % 6);
}
const bot =
  "M12 3v4m-1-4h2M4 10a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2ZM2 12v3m20-3v3M9 12v2m6-2v2";
function Bot() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={bot} />
    </svg>
  );
}
function Burst() {
  return (
    <svg
      className="agentBurst"
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth="2.45"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M2.5 10 21 15M4 6l15 12M9 3l6 18m0-18L9 21M20 6 3.5 17M21 10 3 14" />
    </svg>
  );
}

export function Agents(props: AgentProps) {
  const [edit, set] = useState<AgentRow | "new" | null>(null);
  const count = props.agents.length;
  const seen = activity(props);
  return (
    <>
      <div className="bar agentBar">
        <span>
          <Bot />
          Shared agents
          {count > 0 && <small>{count}</small>}
        </span>
        <button disabled={!!edit} onClick={() => set("new")}>
          New agent
        </button>
      </div>
      {edit && (
        <AgentEditor
          {...props}
          current={edit === "new" ? undefined : edit}
          close={() => set(null)}
        />
      )}
      <ul className="agentList" role="list">
        <li className="agentCols" aria-hidden="true">
          <span>Agent</span>
          <span>Status</span>
          <span>Access</span>
          <span>Runtime</span>
          <span>Model</span>
          <span>Last active</span>
          <span className="agentRuns">Runs</span>
          <span />
        </li>
        {!edit && !count && (
          <li className="agentNone">
            No agents yet. Set a model and expertise once. Choose a different
            task in each workflow step.
          </li>
        )}
        {props.agents.map((a) => {
          const c = config(a);
          const model = describeAgentModel(c);
          const access = describeAccess(c);
          const runtime =
            c.provider === "claude"
              ? "Claude Code"
              : c.provider === "codex"
                ? "Codex"
                : "Server API";
          const use = seen.get(a.name);
          return (
            <li key={a.id}>
              <div className="agentName">
                <span className={tint(a.name)} aria-hidden="true">
                  <Bot />
                </span>
                <h3>
                  {a.name}
                  <span> · v{a.version}</span>
                </h3>
                <p title={c.expertise}>{c.expertise}</p>
              </div>
              <span>
                <b className={"agentStatus" + (use?.busy ? " on" : "")}>
                  {use?.busy ? "Working" : "Idle"}
                </b>
              </span>
              <span title={access}>{access}</span>
              <span className="agentModel" title={model} aria-label={model}>
                {(c.provider === "claude" || /^claude/i.test(c.model)) && (
                  <Burst />
                )}
                {runtime}
              </span>
              <span title={c.model}>
                {!c.model || c.model === "default" ? "—" : c.model}
              </span>
              <span>{use ? ago(use.last) : "—"}</span>
              <span className="agentRuns">{use?.runs ?? 0}</span>
              <div className="agentActions">
                <button disabled={!!edit} onClick={() => set(a)}>
                  Edit
                </button>
                {!!a.canUndo && (
                  <button
                    disabled={props.busy || !!edit}
                    onClick={() =>
                      props.send(
                        "library/previous",
                        { kind: "agent", key: a.id, version: a.version },
                        () => {},
                      )
                    }
                  >
                    Restore previous agent
                  </button>
                )}
                <button
                  disabled={props.busy || !!edit}
                  onClick={() =>
                    props.send(
                      "agents",
                      {
                        id: a.id,
                        name: a.name,
                        version: a.version,
                        remove: true,
                      },
                      () => {},
                    )
                  }
                >
                  Remove
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
