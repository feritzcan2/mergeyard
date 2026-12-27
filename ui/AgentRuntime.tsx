import type { ReactNode } from "react";
import { agentsOf, offeredModels, signedOut, type Computer } from "./Computers";
import {
  agentProviders,
  efforts,
  fittingEffort,
  levelsOf,
  modelName,
  providerOf,
  usedModel,
  type AgentModel,
  type AgentProvider,
} from "./model";
import { ProviderMark } from "./ProviderMark";

/** A cell that shows its value as text and opens a choice when pressed. */
function Pick({
  label,
  title,
  text,
  value,
  options,
  disabled,
  choose,
}: {
  label: string;
  title?: string;
  text: ReactNode;
  value: string;
  options: [string, string][];
  disabled: boolean;
  choose: (value: string) => void;
}) {
  return (
    <span className="agentPick" title={title}>
      <span>{text}</span>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => choose(e.target.value)}
      >
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </span>
  );
}

/** The program, model and reasoning of an agent, each to change in its place. */
export function AgentRuntime({
  name,
  saved,
  fallback,
  computers,
  disabled,
  save,
}: {
  name: string;
  saved: AgentModel;
  fallback: AgentModel;
  computers?: Computer[];
  disabled: boolean;
  save: (next: AgentModel) => void;
}) {
  const provider = providerOf(saved);
  const used = usedModel(saved, fallback);
  const offered = offeredModels(provider, computers);
  // Only an agent of the same program can follow the default agent.
  const canFollow = (id: AgentProvider) => providerOf(fallback) === id;
  const follows = !saved.model || saved.model === "default";
  const told = (computers ?? []).filter(agentsOf);
  const missing = (id: AgentProvider) =>
    told.length > 0 && told.every((c) => !agentsOf(c)!.includes(id));
  const lacks = (id: AgentProvider) => {
    if (missing(id)) return " · Not installed";
    const there = told.filter((c) => agentsOf(c)!.includes(id));
    const closed = there.length > 0 && there.every((c) => signedOut(c, id));
    return closed ? " · Not signed in" : "";
  };
  const change = (next: Partial<AgentModel>) =>
    save({ provider, model: saved.model, effort: saved.effort, ...next });
  const same = "Default agent";

  const models = offered.map(({ id }): [string, string] => [
    id,
    modelName(id, provider),
  ]);
  if (!follows && !offered.some((m) => m.id === saved.model))
    models.push([saved.model, modelName(saved.model, provider)]);
  if (canFollow(provider))
    models.unshift([
      "default",
      `${same} (${modelName(fallback.model, provider)})`,
    ]);
  const levels = levelsOf(offered, used.model);
  if (saved.effort && !levels.includes(saved.effort)) levels.push(saved.effort);
  const reasoning = levels.map((id): [string, string] => [
    id,
    efforts[id] ?? id,
  ]);
  if (canFollow(provider))
    reasoning.unshift([
      "",
      `${same} (${efforts[fallback.effort ?? ""] ?? ""})`,
    ]);

  return (
    <>
      <Pick
        label={"Runtime of " + name}
        text={
          <>
            <ProviderMark provider={provider} />
            {agentProviders[provider]}
          </>
        }
        value={provider}
        options={Object.entries(agentProviders).map(([id, title]) => [
          id,
          title + lacks(id as AgentProvider),
        ])}
        disabled={disabled}
        choose={(id) => {
          const next = id as AgentProvider;
          if (canFollow(next))
            return save({ provider: next, model: "default" });
          const all = offeredModels(next, computers);
          const usual = all.find((m) => m.usual) ?? all[0];
          save({ provider: next, model: usual.id, effort: usual.effort });
        }}
      />
      <Pick
        label={"Model of " + name}
        title={follows ? "Follows the default agent" : saved.model}
        text={modelName(used.model, provider) || "—"}
        value={follows ? "default" : saved.model}
        options={models}
        disabled={disabled}
        choose={(model) =>
          change({
            model,
            effort: fittingEffort(
              offered,
              model === "default" ? fallback.model : model,
              // What it follows can lack in another model too.
              saved.effort ?? undefined,
              used.effort ?? undefined,
            ),
          })
        }
      />
      <Pick
        label={"Reasoning of " + name}
        title={saved.effort ? undefined : "Follows the default agent"}
        text={efforts[used.effort ?? ""] ?? "—"}
        value={saved.effort ?? ""}
        options={reasoning}
        disabled={disabled}
        choose={(effort) => change({ effort: effort || undefined })}
      />
    </>
  );
}
