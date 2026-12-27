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
/** Claude Code resolves these names to the latest model of each family. */
export const models: Record<string, string> = {
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};
export const efforts: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};
export const modelName = (model?: string) =>
  !model || model === "default" ? "" : (models[model] ?? model);
export const describeAgentModel = ({ provider, model, effort }: AgentModel) =>
  [
    agentProviders[provider ?? "claude"],
    modelName(model),
    effort ? (efforts[effort] ?? effort) + " reasoning" : "",
  ]
    .filter(Boolean)
    .join(" · ");
