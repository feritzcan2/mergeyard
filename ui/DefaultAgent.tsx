import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  agentProviders,
  defaultAgent,
  describeAgentModel,
  efforts,
  fittingEffort,
  levelsOf,
  modelName,
  type OfferedModel,
  providerOf,
  type AgentModel,
  type AgentProvider,
} from "./model";
import { AgentMissing, offeredModels, type Computer } from "./Computers";
import "./agents.css";

/** What every agent and Assistant use unless they have their own choice. */
export type DefaultAgent = AgentModel;

type Choice = {
  saved?: DefaultAgent;
  /** The default agent, where not choosing means following it. */
  inherit?: DefaultAgent;
  /** Where the work can run, to say where the program is missing. */
  computers?: Computer[];
  /** Says more about the chosen program than where it is missing. */
  account?: (provider: AgentProvider) => ReactNode;
};
/** The program with its model and reasoning. The fields are named `provider`,
 * `model` and `effort` in their form. */
export function ModelFields({ saved, inherit, computers, account }: Choice) {
  const [provider, setProvider] = useState<AgentProvider>(
    providerOf(saved ?? inherit),
  );
  const offered = offeredModels(provider, computers);
  const same = (choice?: DefaultAgent) =>
    providerOf(choice) === provider ? choice : undefined;
  return (
    <>
      <label>
        Runs with
        <select
          name="provider"
          value={provider}
          onChange={(e) => setProvider(e.target.value as AgentProvider)}
        >
          {Object.entries(agentProviders).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {account ? (
        account(provider)
      ) : (
        <AgentMissing provider={provider} computers={computers} />
      )}
      <ProviderFields
        // A computer can tell its models while the form is open.
        key={provider + offered.map((m) => m.id)}
        provider={provider}
        saved={same(saved)}
        inherit={same(inherit)}
        offered={offered}
      />
    </>
  );
}
function ProviderFields({
  provider,
  saved,
  inherit,
  offered,
}: Choice & { provider: AgentProvider; offered: OfferedModel[] }) {
  const usual = offered.find((m) => m.usual) ?? offered[0];
  const own = saved?.model === "default" ? "" : saved?.model;
  const value = own || (inherit ? "default" : usual.id);
  const listed = value === "default" || offered.some((m) => m.id === value);
  const [model, setModel] = useState(listed ? value : "");
  const used = model === "default" ? inherit?.model : model;
  const [effort, setEffort] = useState(
    saved?.effort ?? (inherit ? "" : usual.effort),
  );
  const levels = levelsOf(offered, used ?? "");
  // Another model can lack the level, and its own usual one always works.
  const choose = (next: string) => {
    setModel(next);
    setEffort(fittingEffort(offered, next, effort) ?? "");
  };
  const follow = (name: string) => "Default agent" + (name && ` (${name})`);
  return (
    <>
      <label>
        Model
        <select
          name={model ? "model" : undefined}
          value={model}
          onChange={(e) => choose(e.target.value)}
        >
          {inherit && (
            <option value="default">
              {follow(modelName(inherit.model, provider))}
            </option>
          )}
          {offered.map(({ id }) => (
            <option key={id} value={id}>
              {modelName(id, provider)}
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
          value={effort}
          onChange={(e) => setEffort(e.target.value)}
        >
          {inherit && (
            <option value="">
              {follow(efforts[inherit.effort ?? ""] ?? "")}
            </option>
          )}
          {levels.map((id) => (
            <option key={id} value={id}>
              {efforts[id]}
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
    provider: data.get("provider") as AgentProvider,
    model: String(data.get("model") ?? "").trim(),
    ...(effort ? { effort } : {}),
  };
}

/** The fields of the default agent, for a form of their own. */
export function DefaultAgentFields({
  saved,
  computers,
  account,
}: Omit<Choice, "inherit">) {
  return (
    <>
      <ModelFields saved={saved} computers={computers} account={account} />
      <small>
        Assistant and Slack use this in every project, and so do agents that run
        with the same program. An agent can still have its own choice under
        Agents, and Assistant below its message field.
      </small>
    </>
  );
}

/** Shows the default agent above the shared ones and changes it. */
export function DefaultAgentBar({
  saved,
  computers,
  busy,
  send,
}: {
  saved?: DefaultAgent;
  computers?: Computer[];
  busy: boolean;
  send: (path: string, body: unknown, done: () => void) => void;
}) {
  const [edit, setEdit] = useState(false);
  if (!edit)
    return (
      <div className="bar agentBar">
        <span>
          Default agent
          <small>{describeAgentModel(saved ?? defaultAgent())}</small>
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
      <DefaultAgentFields saved={saved} computers={computers} />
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

/** Says what the next message to Assistant runs with, and changes it for
 * Assistant alone. */
export function AssistantAgent({
  own,
  fallback = defaultAgent(),
  computers,
  busy,
  send,
}: {
  own?: DefaultAgent;
  fallback?: DefaultAgent;
  computers?: Computer[];
  busy: boolean;
  send: (path: string, body: unknown, done: () => void) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const used = describeAgentModel(own ?? fallback);
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector("select")?.focus();
    const outside = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const save = (choice: DefaultAgent | null) =>
    send("agents/assistant", choice, close);
  return (
    <div
      className="paAgent"
      ref={box}
      onKeyDown={(e) => {
        // Only this closes, not the conversation around it.
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="paModel"
        aria-label={"Assistant model: " + used}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Choose what Assistant runs with"
        onClick={() => setOpen(!open)}
      >
        <span>{used}</span>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
        >
          <path d="m4.5 6.5 3.5 3.5 3.5-3.5" strokeWidth="1.4" />
        </svg>
      </button>
      {open && (
        <form
          className="paModelEdit"
          role="dialog"
          aria-label="Assistant model"
          onSubmit={(e) => {
            e.preventDefault();
            const choice = readModel(e.currentTarget);
            // Nothing of its own is left, so it follows the program too.
            const follows =
              providerOf(choice) === providerOf(fallback) &&
              choice.model === "default" &&
              !choice.effort;
            save(follows ? null : choice);
          }}
        >
          <ModelFields saved={own} inherit={fallback} computers={computers} />
          <small>
            Assistant uses this in every project from the next message on.
            Agents and Slack keep their own choice.
          </small>
          <div className="buttons">
            <button className="primary" disabled={busy}>
              Save
            </button>
            {own && (
              <button type="button" disabled={busy} onClick={() => save(null)}>
                Use default agent
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
