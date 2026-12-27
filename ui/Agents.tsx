import { useState } from "react";
import { ModelFields, readModel, type DefaultAgent } from "./DefaultAgent";
import { defaultAgent, type AgentModel } from "./model";
import type { Computer } from "./Computers";
import { AgentRuntime } from "./AgentRuntime";
import { templates } from "./templates";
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
};
export type AgentProps = {
  agents: AgentRow[];
  /** The default agent. It fills in what an agent does not choose. */
  fallback?: DefaultAgent;
  computers?: Computer[];
  /** Slack is connected. Its built-in agent exists only then. */
  slack?: boolean;
  busy: boolean;
  /** `quick` saves at once what changes no workflow. */
  send: (
    path: string,
    data: unknown,
    done: () => void,
    quick?: boolean,
  ) => void;
  runs?: AgentRun[];
  /** The agent that the Assistant is asked about, and the way to choose it. */
  chosen?: string;
  choose?: (name?: string) => void;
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
export function ago(seconds: number) {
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
/** The server compares agent names the same way. */
export const agentNamed = (agents: AgentRow[], name: string) =>
  agents.find((a) => a.name.toLowerCase() === name.toLowerCase());
export function AgentEditor({
  agents,
  current,
  fallback,
  computers,
  slack,
  busy,
  send,
  close,
  template,
}: {
  current?: AgentRow;
  /** The built-in template that fills a new agent. */
  template?: string;
  close: (name?: string) => void;
} & AgentProps) {
  const original = current && config(current);
  const [start, setStart] = useState(template ?? "");
  const source = templates.agents.find((t) => t.name === start);
  // The built-in agents exist from the start. A template brings back one that
  // was removed or renamed.
  const missing = templates.agents.filter(
    (t) => !agentNamed(agents, t.name) && (slack || !t.integration),
  );
  return (
    <form
      className="agentEdit"
      // The row that opens it can be far below.
      ref={(form) => form?.scrollIntoView({ block: "nearest" })}
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const read = (key: string) => String(data.get(key) || "").trim();
        const agent: AgentConfig = {
          ...readModel(e.currentTarget),
          expertise: read("expertise"),
        };
        const name = read("name");
        send(
          "agents",
          { id: current?.id, version: current?.version ?? 0, name, agent },
          () => close(name),
        );
      }}
    >
      {!current && missing.length > 0 && (
        <label>
          Template
          <select
            value={start}
            onChange={(e) => {
              const next = templates.agents.find(
                (t) => t.name === e.target.value,
              );
              const { elements } = e.currentTarget.form!;
              const field = (key: string) =>
                elements.namedItem(key) as HTMLInputElement;
              setStart(e.target.value);
              field("name").value = next?.name ?? "";
              field("expertise").value = next?.expertise ?? "";
            }}
          >
            <option value="">Blank</option>
            {missing.map((t) => (
              <option key={t.name} value={t.name}>
                {t.name}
              </option>
            ))}
          </select>
          {source && <small>{source.about} You can edit everything.</small>}
        </label>
      )}
      <label>
        Agent name
        <input
          name="name"
          required
          maxLength={100}
          defaultValue={current?.name ?? source?.name}
        />
      </label>
      <ModelFields
        saved={original}
        inherit={fallback ?? defaultAgent()}
        computers={computers}
      />
      <label>
        Expertise
        <textarea
          name="expertise"
          required
          maxLength={8000}
          rows={4}
          defaultValue={original?.expertise ?? source?.expertise}
          placeholder="What should this agent know across tasks?"
        />
      </label>
      <small>
        Works with all its tools on the project’s computer, with that user’s
        rights and sign-in. What it may do on GitHub depends on its step.
      </small>
      <div className="buttons">
        <button className="primary" disabled={busy}>
          {current ? "Save agent" : "Create agent"}
        </button>
        <button type="button" onClick={() => close()}>
          Cancel
        </button>
      </div>
    </form>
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
          <span>Runtime</span>
          <span>Model</span>
          <span>Reasoning</span>
          <span>Last active</span>
          <span className="agentRuns">Runs</span>
          <span />
        </li>
        {!edit && !count && (
          <li className="agentNone">
            No agents yet. Describe the expertise once. Choose a different task
            in each workflow step.
          </li>
        )}
        {props.agents.map((a) => {
          const c = config(a);
          const use = seen.get(a.name);
          const chosen = props.chosen === a.name;
          return (
            <li key={a.id} className={chosen ? "chosen" : undefined}>
              <div className="agentName">
                <span className={tint(a.name)} aria-hidden="true">
                  <Bot />
                </span>
                <h3>
                  {props.choose ? (
                    <button
                      className="pick"
                      aria-pressed={chosen}
                      title="Ask Assistant about this agent"
                      onClick={() =>
                        props.choose?.(chosen ? undefined : a.name)
                      }
                    >
                      {a.name}
                    </button>
                  ) : (
                    a.name
                  )}
                  <span> · v{a.version}</span>
                </h3>
                <button
                  className="agentText"
                  title={c.expertise}
                  disabled={!!edit}
                  onClick={() => set(a)}
                >
                  <span>{c.expertise}</span>
                </button>
              </div>
              <span>
                <b className={"agentStatus" + (use?.busy ? " on" : "")}>
                  {use?.busy ? "Working" : "Idle"}
                </b>
              </span>
              <AgentRuntime
                name={a.name}
                saved={c}
                fallback={props.fallback ?? defaultAgent()}
                computers={props.computers}
                disabled={props.busy || !!edit}
                save={(next) =>
                  props.send(
                    "agents",
                    {
                      id: a.id,
                      name: a.name,
                      version: a.version,
                      agent: { ...next, expertise: c.expertise },
                    },
                    () => {},
                    true,
                  )
                }
              />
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
