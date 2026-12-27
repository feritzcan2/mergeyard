import { useEffect, useId, useState } from "react";
import "./model-choice.css";

type Provider = "claude" | "codex";
export type AgentProvider = "server" | Provider;
export type AgentModel = { provider?: AgentProvider; model: string };
export const agentProviders: Record<AgentProvider, string> = {
  server: "Server API",
  claude: "Claude subscription (Claude Code)",
  codex: "ChatGPT subscription (Codex)",
};
export const describeAgentModel = ({ provider, model }: AgentModel) =>
  agentProviders[provider ?? "server"] + " · " + model;

export type PersonalChoice = {
  provider: Provider;
  model: string;
  identity: string;
};
export type PersonalAccount = {
  provider: Provider;
  identity?: string;
  state: string;
  email?: string;
  plan?: string;
  problem?: string;
};
type Props = {
  accounts: PersonalAccount[];
  value: PersonalChoice | undefined;
  onChange: (value: PersonalChoice | undefined) => void;
  disabled?: boolean;
  locked?: boolean;
  /** What the account is used for, when that is not a single request. */
  purpose?: string;
};

const names: Record<Provider, string> = {
  claude: "Claude Code",
  codex: "ChatGPT via Codex",
};
const providers: Provider[] = ["claude", "codex"];

// Reuse one explicit choice for chat and manual PR trials in this tab.
// No credentials, account names or conversation content go in storage.
const sourceKey = "mergeyard.personalSource";
function remembered(): PersonalChoice | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(sourceKey) || "null");
    if (
      providers.includes(saved?.provider) &&
      typeof saved.model === "string" &&
      typeof saved.identity === "string"
    )
      return {
        provider: saved.provider,
        model: saved.model,
        identity: saved.identity,
      };
  } catch {}
}
export function useModelChoice(device: string | undefined, active: boolean) {
  const [value, setValue] = useState(remembered);
  const [data, setData] = useState<{
    device: string;
    items: PersonalAccount[];
  }>();
  const accounts = device && data?.device === device ? data.items : [];
  function loaded(items: PersonalAccount[]) {
    if (device) setData({ device, items });
  }
  useEffect(() => {
    if (!device || !active) return;
    let live = true;
    const controller = new AbortController();
    let timer: number | undefined;
    async function read() {
      try {
        const response = await fetch("/api/v1/subscriptions", {
          credentials: "same-origin",
          signal: controller.signal,
        });
        const list = response.ok ? (await response.json()).accounts : [];
        if (!live) return;
        const items: PersonalAccount[] = Array.isArray(list) ? list : [];
        loaded(items);
        if (items.some((a) => a.state === "busy"))
          timer = window.setTimeout(read, 2500);
      } catch {
        if (live) loaded([]);
      }
    }
    void read();
    return () => {
      live = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, device]);
  function onChange(next?: PersonalChoice) {
    setValue(next);
    try {
      if (next) sessionStorage.setItem(sourceKey, JSON.stringify(next));
      else sessionStorage.removeItem(sourceKey);
    } catch {}
  }
  const personal = value && {
    ...value,
    model: value.model.trim() || "default",
  };
  const ready =
    !personal ||
    (accounts.some(
      (a) =>
        a.provider === personal.provider &&
        a.state === "connected" &&
        a.identity === personal.identity,
    ) &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(personal.model));
  const source = {
    personal,
    ready,
    loaded,
    field: (disabled: boolean) =>
      accounts.length || value ? (
        <ModelChoice
          accounts={accounts}
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      ) : null,
  };
  // Keep the tab's general chat selection separate from a step's mandatory
  // source. The account ID is only included with this user's manual request.
  function forAgent(config?: AgentModel) {
    const provider = config?.provider;
    if (!provider || provider === "server") return source;
    const account = accounts.find(
      (a) => a.provider === provider && a.state === "connected" && a.identity,
    );
    const identity =
      value?.provider === provider ? value.identity : account?.identity;
    const choice = { provider, model: config.model, identity: identity ?? "" };
    const ready = !!identity && identity === account?.identity;
    return {
      personal: ready ? choice : undefined,
      ready,
      field: (disabled: boolean) => (
        <ModelChoice
          locked
          accounts={accounts}
          value={choice}
          disabled={disabled}
          onChange={(next) => {
            if (next && value?.provider === provider)
              onChange({ ...value, identity: next.identity });
          }}
        />
      ),
    };
  }
  return { ...source, forAgent };
}
export type ModelSource = ReturnType<typeof useModelChoice>;

// Who answers: the server's API key, or a personal subscription on this Mac.
// A choice whose account is gone stays as it is, with a warning.
export function ModelChoice({
  accounts,
  value,
  onChange,
  disabled,
  locked,
  purpose = "Sent as a personal request from this Mac only",
}: Props) {
  const id = useId();
  const usable = (provider: Provider) =>
    accounts.find(
      (a) => a.provider === provider && a.state === "connected" && a.identity,
    );
  const current = value && usable(value.provider);
  const same = !!value && current?.identity === value.identity;
  const who = [current?.email, current?.plan].filter(Boolean).join(" · ");

  function choose(provider: string) {
    if (!provider) return onChange(undefined);
    const account = usable(provider as Provider);
    if (!account?.identity) return;
    onChange({
      provider: account.provider,
      model: "default",
      identity: account.identity,
    });
  }

  return (
    <div className="modelChoice" role="group" aria-label="Model source">
      <div className="mcFields">
        <label htmlFor={id + "p"}>{locked ? "Required by agent" : "Use"}</label>
        <select
          id={id + "p"}
          value={value?.provider ?? ""}
          disabled={disabled || locked}
          aria-describedby={value ? id + "n" : undefined}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">Server API</option>
          {providers.map((provider) => {
            const ready = !!usable(provider);
            return (
              <option
                key={provider}
                value={provider}
                disabled={!ready && value?.provider !== provider}
              >
                {names[provider]}
                {ready ? "" : " · not connected"}
              </option>
            );
          })}
        </select>
        {value && (
          <div className="mcPair">
            <label htmlFor={id + "m"}>Model</label>
            <input
              id={id + "m"}
              className="mcModel"
              type="text"
              value={value.model}
              disabled={disabled || locked}
              placeholder="default"
              maxLength={80}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              title="“default” uses the model the official program picks"
              onChange={(e) => onChange({ ...value, model: e.target.value })}
              onBlur={(e) => {
                const model = e.target.value.trim() || "default";
                if (model !== value.model) onChange({ ...value, model });
              }}
            />
          </div>
        )}
      </div>
      {value &&
        value.model.trim() &&
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value.model.trim()) && (
          <p role="alert" className="mcNote warn">
            Enter a model ID starting with a letter or number. Only letters,
            numbers, dots, dashes and underscores are allowed.
          </p>
        )}
      {value &&
        (same ? (
          <p id={id + "n"} className="mcNote">
            {purpose}
            {who ? ", using " + who : ""}.
          </p>
        ) : current?.identity ? (
          <p id={id + "n"} className="mcNote warn" role="alert">
            {names[value.provider]} is now signed in
            {current.email ? " as " + current.email : " with another account"}.
            Your choice still names the earlier account.{" "}
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                current.identity &&
                onChange({ ...value, identity: current.identity })
              }
            >
              Use current account
            </button>
          </p>
        ) : (
          <p id={id + "n"} className="mcNote warn" role="alert">
            {names[value.provider]} is not connected on this Mac. Reconnect it
            under Personal subscriptions
            {locked ? "." : ", or choose another source."}
          </p>
        ))}
    </div>
  );
}
