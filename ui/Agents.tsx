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
};
export type AgentProps = {
  agents: AgentRow[];
  model?: string;
  local?: boolean;
  busy: boolean;
  send: (path: string, data: unknown, done: () => void) => void;
};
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
      {personal ? (
        <small>
          Read only. Each person starts a trial with their own connected account
          on this Mac. The shared agent cannot run under monitoring or draft
          changes.
        </small>
      ) : (
        <>
          <label>
            Draft directories
            <input
              name="paths"
              defaultValue={original?.draftPaths.join(", ")}
              placeholder="src/, tests/"
            />
          </label>
          <small>
            Leave blank for read-only access. Drafts cannot publish code.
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
export function Agents(props: AgentProps) {
  const [edit, set] = useState<AgentRow | "new" | null>(null);
  return (
    <>
      <div className="bar">
        Shared agents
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
      {!edit && !props.agents.length && (
        <article>
          Set a model and expertise once. Choose a different task in each
          workflow step.
        </article>
      )}
      {props.agents.map((a) => {
        const c = config(a);
        return (
          <article key={a.id}>
            <div>
              <h3>
                {a.name} · v{a.version}
              </h3>
              <small>
                {describeAgentModel(c)} ·{" "}
                {c.draftPaths.length
                  ? "Drafts in " + c.draftPaths.join(", ")
                  : "Read only"}
              </small>
              <p>{c.expertise}</p>
            </div>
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
                  { id: a.id, name: a.name, version: a.version, remove: true },
                  () => {},
                )
              }
            >
              Remove
            </button>
          </article>
        );
      })}
    </>
  );
}
