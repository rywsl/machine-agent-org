import { thinkingCapabilities, thinkingOptionsWithoutSubagents } from "./thinking-capabilities";

export const professorExecutionIntents = ["complex_work", "ordinary_delegation", "simple_work"] as const;
export type ProfessorExecutionIntent = typeof professorExecutionIntents[number];

export const professorExecutionPolicyRevision = "professor-execution-policy/1";

export type ProfessorExecutionPolicy = {
  intent: ProfessorExecutionIntent;
  effort: string;
  subagentsEnabled: boolean;
  allowAutonomousEscalation: boolean;
  effortSelection: "highest_available" | "highest_without_subagent_tier" | "configured";
  reason: string;
  revision: string;
};

const effortRank = new Map([
  ["disabled", 0], ["none", 0], ["off", 0], ["minimal", 1], ["low", 2], ["medium", 3],
  ["high", 4], ["xhigh", 5], ["max", 6], ["ultra", 7], ["on", 3],
]);

const highest = (options: readonly string[], excludeUltra: boolean): string | undefined => {
  const usable = options.filter(value => typeof value === "string" && value.trim() && (!excludeUltra || value !== "ultra"));
  return [...usable].sort((a, b) => (effortRank.get(b) ?? -1) - (effortRank.get(a) ?? -1) || b.localeCompare(a))[0];
};

export function highestProfessorEffort(options: readonly string[], excludeUltra = false, fallback = "high"): string {
  return highest(options, excludeUltra) ?? fallback;
}

export function classifyProfessorExecution(input: {
  intent?: unknown;
  source?: unknown;
  task?: unknown;
  workItemType?: unknown;
  workItemId?: unknown;
}): ProfessorExecutionIntent {
  if (typeof input.intent === "string" && professorExecutionIntents.includes(input.intent as ProfessorExecutionIntent)) {
    return input.intent as ProfessorExecutionIntent;
  }
  const source = typeof input.source === "string" ? input.source.toLowerCase() : "";
  if (source === "work-item") return "complex_work";
  const type = typeof input.workItemType === "string" ? input.workItemType.toLowerCase().replaceAll("-", "_") : "";
  if (["epic", "feature", "user_story", "task", "sub_task"].includes(type) || typeof input.workItemId === "string") return "complex_work";
  if (source === "foreman" || source === "professor" || source === "delegation" || source === "consultation") return "ordinary_delegation";
  const task = typeof input.task === "string" ? input.task.toLowerCase() : "";
  // An explicit request for a small/direct answer is allowed to stay in the
  // configured-effort mode even when the surrounding prose contains a broad
  // implementation verb. Structured work-item facts above remain authoritative
  // and still force complex execution.
  if (/\b(simple|trivial|quick|one[- ]step|direct answer|lookup|explain|consult|advice|question|review only)\b/.test(task)
    || /(简单|简易|直接回答|快速|一步|查询|解释|咨询|建议|问题|仅评审)/.test(task)) return "simple_work";
  // Work-item transformations are complex even when the task arrives as
  // natural-language board terminology.  Keep the English word-boundary
  // checks for stable API prompts and add explicit CJK markers because `\b`
  // does not delimit Chinese text reliably.
  if (/\b(epic|feature|user[ _-]?story|sub[ _-]?task|dashboard|kanban|board|implement|implementation|convert|conversion|transform|refactor|multi[- ]?step|experiment|pipeline)\b/.test(task)
    || /(看板|史诗|特性|用户故事|子任务|任务转化|工作项转化|实现|转化)/.test(task)) return "complex_work";
  return "ordinary_delegation";
}

export function resolveProfessorExecutionPolicy(input: {
  intent?: unknown;
  source?: unknown;
  task?: unknown;
  workItemType?: unknown;
  workItemId?: unknown;
  configuredEffort?: unknown;
  professorSubagentsEnabled?: unknown;
  harnessTarget?: { runtime?: unknown; model?: unknown; base_url?: unknown; execution_mode?: unknown; image?: unknown; transport?: unknown };
  harnessOptions?: readonly string[];
  /** Host capability metadata for the effort tiers available without subagents. */
  harnessNoSubagentOptions?: readonly string[];
}): ProfessorExecutionPolicy {
  const intent = classifyProfessorExecution(input);
  const configuredEffort = typeof input.configuredEffort === "string" && input.configuredEffort.trim() ? input.configuredEffort.trim() : "high";
  const capabilities = !input.harnessOptions && input.harnessTarget ? thinkingCapabilities(input.harnessTarget) : undefined;
  const options = input.harnessOptions ?? capabilities?.options ?? [];
  const subagentsEnabled = intent === "complex_work" && input.professorSubagentsEnabled !== false;
  const selection = subagentsEnabled ? "highest_available" : intent === "simple_work" ? "configured" : "highest_without_subagent_tier";
  const compatible = subagentsEnabled ? options : input.harnessNoSubagentOptions ?? capabilities?.noSubagentOptions
    ?? thinkingOptionsWithoutSubagents(input.harnessTarget?.runtime, options);
  if (options.length && !compatible.length) throw new Error("PROFESSOR_NO_COMPATIBLE_EFFORT");
  const fallback = subagentsEnabled || thinkingOptionsWithoutSubagents(input.harnessTarget?.runtime, [configuredEffort]).length
    ? configuredEffort : "high";
  const effort = selection === "configured" && compatible.includes(configuredEffort)
    ? configuredEffort : highestProfessorEffort(compatible, false, fallback);
  const reason = intent === "complex_work"
    ? "Complex implementation or work-item transformation defaults to the highest available effort with subagents when the Professor binding permits it."
    : intent === "ordinary_delegation"
      ? "Ordinary Foreman or Professor delegation defaults to the highest available consultation effort without subagents."
      : "Simple work may be completed directly with the configured effort and without subagents by default.";
  return {
    intent,
    effort,
    subagentsEnabled,
    allowAutonomousEscalation: input.professorSubagentsEnabled !== false,
    effortSelection: selection,
    reason,
    revision: professorExecutionPolicyRevision,
  };
}
