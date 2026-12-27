export type AgentProvider = "claude" | "codex";
export type AgentModel = {
  provider?: AgentProvider;
  model: string;
  effort?: string | null;
};
export const agentProviders: Record<AgentProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
};
/** Claude Code resolves its names to the latest model of each family. */
const claudeModels: Record<string, string> = {
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};
/** One model of a program, as a computer reports it. */
export type OfferedModel = {
  id: string;
  /** What the program uses when nobody chooses. */
  usual?: boolean;
  effort: string;
  efforts: string[];
};
const all = ["low", "medium", "high", "xhigh", "max"];
/** Where no computer has said anything yet. */
export const knownModels: Record<AgentProvider, OfferedModel[]> = {
  claude: Object.keys(claudeModels).map((id) => ({
    id,
    usual: id === "opus",
    effort: "medium",
    efforts: all,
  })),
  codex: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map(
    (id, i) => ({ id, usual: !i, effort: "medium", efforts: all }),
  ),
};
export const efforts: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};
/** The levels of reasoning that a model knows. */
export function levelsOf(offered: OfferedModel[], model: string) {
  const known = offered.find((m) => m.id === model)?.efforts ?? [];
  return Object.keys(efforts).filter(
    (id) => !known.length || known.includes(id),
  );
}
/** The chosen effort, or the usual one of a model that lacks it. Without a
 * choice the agent goes on with `followed`, as long as the model knows that. */
export const fittingEffort = (
  offered: OfferedModel[],
  model: string,
  chosen?: string,
  followed = chosen,
) =>
  !followed || levelsOf(offered, model).includes(followed)
    ? chosen
    : offered.find((m) => m.id === model)?.effort;
/** Agents of earlier versions name another provider or none. The server runs
 * them with Claude Code. */
export const providerOf = (agent?: { provider?: string | null }) =>
  agent?.provider === "codex" ? "codex" : "claude";
/** Codex names its models by their IDs, such as gpt-6.2-sol. */
export const modelName = (model?: string, provider?: AgentProvider) =>
  !model || model === "default"
    ? ""
    : providerOf({ provider }) === "claude"
      ? (claudeModels[model] ?? model)
      : model
          .replace(/^gpt-/, "GPT-")
          .replace(/-([a-z])/g, (_, first) => " " + first.toUpperCase());
/** The server starts with this one too. */
let shared: AgentModel = {
  provider: "claude",
  model: "opus",
  effort: "medium",
};
/** Keeps the default agent of the latest snapshot for what follows it. */
export function followDefault(saved?: AgentModel) {
  if (saved) shared = saved;
}
export const defaultAgent = () => shared;
/** What an agent really uses, with the default agent for what it leaves open.
 * A model and its effort mean nothing to another program. */
export function usedModel(own: AgentModel, fallback = shared): AgentModel {
  const provider = providerOf(own);
  const base = providerOf(fallback) === provider ? fallback : undefined;
  return {
    provider,
    model:
      own.model && own.model !== "default"
        ? own.model
        : (base?.model ?? "default"),
    effort: own.effort ?? base?.effort,
  };
}
export function describeAgentModel(own: AgentModel) {
  const { provider, model, effort } = usedModel(own);
  return [
    agentProviders[providerOf({ provider })],
    modelName(model, provider),
    effort ? (efforts[effort] ?? effort) + " reasoning" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
