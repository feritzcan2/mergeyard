import { useState } from "react";
import {
  agentProviders,
  describeAgentModel,
  efforts,
  modelName,
  models,
  type AgentModel,
} from "./model";
import "./agents.css";

/** What every agent and Assistant use unless an agent has its own choice. */
export type DefaultAgent = Pick<AgentModel, "model" | "effort">;

/** Selected where the default agent has no choice of its own yet. */
const preset = { model: "opus", effort: "medium" };

/** Model and reasoning fields, named `model` and `effort` in their form. */
export function ModelFields({
  saved,
  inherit,
}: {
  saved?: DefaultAgent;
  /** The default agent, where not choosing means following it. */
  inherit?: DefaultAgent;
}) {
  const own = saved?.model === "default" ? "" : saved?.model;
  const value = own || (inherit ? "default" : preset.model);
  const listed = value === "default" || value in models;
  const [model, setModel] = useState(listed ? value : "");
  const follow = (name: string) => "Default agent" + (name && ` (${name})`);
  return (
    <>
      <label>
        Model
        <select
          name={model ? "model" : undefined}
          value={model}
          onChange={(e) => setModel(e.target.value)}
        >
          {inherit && (
            <option value="default">{follow(modelName(inherit.model))}</option>
          )}
          {Object.entries(models).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
          <option value="">Other model ID</option>
        </select>
      </label>
      {!model && (
        <label>
          Model ID
          <input
            name="model"
            required
            maxLength={80}
            autoCapitalize="off"
            spellCheck={false}
            pattern="[a-zA-Z0-9][a-zA-Z0-9._:\-]*"
            defaultValue={listed ? "" : value}
          />
        </label>
      )}
      <label>
        Reasoning
        <select
          name="effort"
          defaultValue={saved?.effort ?? (inherit ? "" : preset.effort)}
        >
          {inherit && (
            <option value="">
              {follow(efforts[inherit.effort ?? ""] ?? "")}
            </option>
          )}
          {Object.entries(efforts).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}
export function readModel(form: HTMLFormElement): DefaultAgent {
  const data = new FormData(form);
  const effort = String(data.get("effort") ?? "");
  return {
    model: String(data.get("model") ?? "").trim(),
    ...(effort ? { effort } : {}),
  };
}

/** The fields of the default agent, for a form of their own. */
export function DefaultAgentFields({ saved }: { saved?: DefaultAgent }) {
  return (
    <>
      <label>
        Agent
        <select defaultValue="claude">
          <option value="claude">{agentProviders.claude}</option>
          <option value="codex" disabled>
            {agentProviders.codex} · Coming next
          </option>
        </select>
      </label>
      <ModelFields saved={saved} />
      <small>
        Agents, Assistant and Slack use this in every project. An agent can
        still have its own model and reasoning under Agents.
      </small>
    </>
  );
}

/** Shows the default agent above the shared ones and changes it. */
export function DefaultAgentBar({
  saved,
  busy,
  send,
}: {
  saved?: DefaultAgent;
  busy: boolean;
  send: (path: string, body: unknown, done: () => void) => void;
}) {
  const [edit, setEdit] = useState(false);
  if (!edit)
    return (
      <div className="bar agentBar">
        <span>
          Default agent
          <small>{describeAgentModel(saved ?? { model: "default" })}</small>
        </span>
        <button onClick={() => setEdit(true)}>Change default</button>
      </div>
    );
  return (
    <form
      className="agentEdit"
      aria-label="Default agent"
      onSubmit={(e) => {
        e.preventDefault();
        send("agents/default", readModel(e.currentTarget), () =>
          setEdit(false),
        );
      }}
    >
      <DefaultAgentFields saved={saved} />
      <div className="buttons">
        <button className="primary" disabled={busy}>
          Save default
        </button>
        <button type="button" onClick={() => setEdit(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}
