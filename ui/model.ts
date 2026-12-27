export type AgentProvider = "claude" | "codex";
export type AgentModel = { provider?: AgentProvider; model: string };
export const agentProviders: Record<AgentProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
};
export const describeAgentModel = ({ provider, model }: AgentModel) =>
  agentProviders[provider ?? "claude"] +
  (!model || model === "default" ? "" : " · " + model);
