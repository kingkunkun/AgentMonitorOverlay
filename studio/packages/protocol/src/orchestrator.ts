export interface OrchestratorRole {
  model: string;
  effort: string;
}

export interface OrchestratorOptions {
  planner: OrchestratorRole;
  executor: OrchestratorRole;
}

export const CARBON_NEON_ORCHESTRATOR = "agentglass-orchestrator-carbon-neon";

export function orchestratorDefaults(model: string | undefined): OrchestratorOptions | undefined {
  switch (model) {
    case "gemini-pro-orchestrator-neon":
      return { planner: { model: "gemini-4-neon", effort: "high" }, executor: { model: "gemini-4-hydrogen", effort: "high" } };
    case "gemini-pro-orchestrator":
      return { planner: { model: "gemini-4-carbon", effort: "high" }, executor: { model: "gemini-4-hydrogen", effort: "high" } };
    case CARBON_NEON_ORCHESTRATOR:
      return { planner: { model: "gemini-4-carbon", effort: "high" }, executor: { model: "gemini-4-neon", effort: "high" } };
  }
}

export function readOrchestratorOptions(value: unknown, model: string | undefined): OrchestratorOptions | undefined {
  function role(value: unknown): OrchestratorRole | undefined {
    if (!value || typeof value !== "object") return;
    const { model, effort } = value as Partial<OrchestratorRole>;
    if (typeof model === "string" && /^[\w.:[\]/-]{1,100}$/.test(model) && typeof effort === "string" && /^[\w-]{1,30}$/.test(effort)) return { model, effort };
  }
  const preset = orchestratorDefaults(model);
  if (!preset || !value || typeof value !== "object") return;
  const pair = value as Partial<OrchestratorOptions>;
  const planner = role(pair.planner), executor = role(pair.executor);
  if (model === CARBON_NEON_ORCHESTRATOR && (planner?.model !== preset.planner.model || executor?.model !== preset.executor.model)) return;
  if (planner && executor) return { planner, executor };
}
