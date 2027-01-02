import { canonicalBytes, canonicalJson, clockTimestamp, digestBytes, SystemClock } from "./legacy/foundation";
import type { ProfessorExecutionIntent } from "./professor-execution-policy";
import type { PlatformLocale } from "./platform-settings";

export const professorAgentKinds = ["developer", "researcher", "architect", "backend", "qa", "devops", "product", "perf", "specialist", "creative_vision", "custom"] as const;
export type ProfessorAgentKind = typeof professorAgentKinds[number];
export const professorScopes = ["platform", "organization", "project"] as const;
export type ProfessorScope = typeof professorScopes[number];
export const professorStatuses = ["provisioned", "active", "paused", "disabled", "retired"] as const;
export type ProfessorStatus = typeof professorStatuses[number];
const professorClock = new SystemClock();

export const legacyProfessorIdAliases: Readonly<Record<string, string>> = {
  "professor.chief-architect": "professor.chief_architect",
  "professor.frontend-developer": "professor.frontend_developer",
  "professor.backend-developer": "professor.backend_developer",
  "professor.devops-release": "professor.devops_release",
  "professor.product-documentation": "professor.product_documentation",
};
export function canonicalProfessorId(id: string): string { return legacyProfessorIdAliases[id] ?? id; }

export const professorCapabilities = [
  "platform.read",
  "production.read",
  "project.read",
  "project.write",
  "repository.read",
  "repository.write",
  "development.execute",
  "test.execute",
  "production.propose",
  "professor.message",
  "professor.meeting",
  "skill.manage",
  "prompt.manage",
  "subagent.spawn",
] as const;
export type ProfessorCapability = typeof professorCapabilities[number];

export type ProfessorAgent = {
  id: string;
  name: string;
  kind: ProfessorAgentKind;
  status: ProfessorStatus;
  scope: ProfessorScope;
  projectId?: string;
  groupIds: string[];
  defaultPromptRevision: string;
  defaultSkillPackRevision: string;
  localizedNames?: Record<string, string>;
  /** Optional host-selected model profile. Provider and model remain unset until
   * a deployment explicitly binds them. */
  modelConfig?: {
    profile: string;
    provider?: string;
    model?: string;
    effort?: string;
    subagentsEnabled?: boolean;
  };
  toolPackRevision?: string;
  toolBindings?: string[];
  effort: string;
  subagentsEnabled: boolean;
  permissionTemplate: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type ProfessorGrant = {
  professorId: string;
  businessSystemIds: string[] | "*";
  projectIds: string[] | "*";
  capabilities: ProfessorCapability[];
  productionRead: boolean;
  productionWrite: false;
  externalGit: "bound-only" | "foreman-approved";
  revision: string;
  grantedBy: string;
  expiresAt?: string;
};

export type PromptLayerScope = "global" | "group" | "professor" | "project" | "repository" | "work-item";
export type PromptLayer = {
  id: string;
  scope: PromptLayerScope;
  scopeId?: string;
  body: string;
  digest: string;
  /** Human-readable immutable prompt version, separate from storage revision. */
  version?: string;
  revision: number;
  enabled: boolean;
  updatedBy: string;
  updatedAt: string;
  /** Durable audit receipt written when this revision was authored. */
  auditReceiptId?: string;
};

export type ProfessorRunSnapshot = {
  professorId: string;
  promptLocale?: PlatformLocale;
  taskId?: string;
  promptDigest: string;
  /** Exact prompt revisions that produced promptDigest, in effective order. */
  promptLayerIds?: string[];
  promptLayerRevisions?: string[];
  promptLayerVersions?: string[];
  skillDigests: string[];
  /** Immutable version IDs used to derive skillDigests for this run. */
  skillVersionIds?: string[];
  /** Provenance digests for the pinned skill versions. */
  skillProvenanceDigests?: string[];
  /** Exact host-owned tool bindings active for this run. */
  toolBindingIds?: string[];
  /** Digest of the host-owned tool pack used for this run. */
  toolPackRevision?: string;
  permissionDigest: string;
  effort: string;
  executionIntent?: ProfessorExecutionIntent;
  subagentsEnabled?: boolean;
  allowAutonomousEscalation?: boolean;
  effortSelection?: "highest_available" | "highest_without_subagent_tier" | "configured";
  executionPolicyRevision?: string;
  executionPolicyReason?: string;
  codeRevisions: Record<string, string>;
  workItemId?: string;
  claimId?: string;
  humanLockSnapshotDigest?: string;
  humanLockIds?: string[];
  workItemRevision?: string;
  environmentRevision?: string;
  createdAt: string;
  snapshotDigest: string;
};

const kindSet = new Set<string>(professorAgentKinds);
const scopeSet = new Set<string>(professorScopes);
const statusSet = new Set<string>(professorStatuses);
const capabilitySet = new Set<string>(professorCapabilities);
const promptRanks: Record<PromptLayerScope, number> = {
  global: 0,
  group: 1,
  professor: 2,
  project: 3,
  repository: 4,
  "work-item": 5,
};

function nonEmpty(value: unknown, field: string, max = 512): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) throw new Error(`PROFESSOR_${field.toUpperCase()}_INVALID`);
  return value.trim();
}

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) throw new Error(`PROFESSOR_${field.toUpperCase()}_INVALID`);
  return [...new Set(value.map(item => String(item).trim()))].sort();
}

function orderedStringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) throw new Error(`PROFESSOR_${field.toUpperCase()}_INVALID`);
  return value.map(item => String(item).trim());
}

export function validateProfessorAgent(agent: ProfessorAgent): ProfessorAgent {
  nonEmpty(agent.id, "id");
  nonEmpty(agent.name, "name");
  if (!kindSet.has(agent.kind) || !scopeSet.has(agent.scope) || !statusSet.has(agent.status)) throw new Error("PROFESSOR_AGENT_INVALID");
  if (agent.scope === "project" && !agent.projectId) throw new Error("PROFESSOR_PROJECT_SCOPE_REQUIRED");
  if (agent.scope !== "project" && agent.projectId !== undefined) throw new Error("PROFESSOR_PROJECT_SCOPE_INVALID");
  stringList(agent.groupIds, "groups");
  if (agent.modelConfig !== undefined) {
    nonEmpty(agent.modelConfig.profile, "model_profile", 128);
    if (agent.modelConfig.provider !== undefined) nonEmpty(agent.modelConfig.provider, "model_provider", 256);
    if (agent.modelConfig.model !== undefined) nonEmpty(agent.modelConfig.model, "model", 256);
    if (agent.modelConfig.effort !== undefined) nonEmpty(agent.modelConfig.effort, "model_effort", 128);
    if (agent.modelConfig.subagentsEnabled !== undefined && typeof agent.modelConfig.subagentsEnabled !== "boolean") throw new Error("PROFESSOR_MODEL_SUBAGENTS_INVALID");
  }
  nonEmpty(agent.defaultPromptRevision, "prompt_revision");
  nonEmpty(agent.defaultSkillPackRevision, "skill_pack_revision");
  nonEmpty(agent.effort, "effort", 128);
  nonEmpty(agent.permissionTemplate, "permission_template");
  nonEmpty(agent.createdBy, "created_by");
  nonEmpty(agent.createdAt, "created_at", 64);
  nonEmpty(agent.updatedAt, "updated_at", 64);
  if (typeof agent.subagentsEnabled !== "boolean") throw new Error("PROFESSOR_SUBAGENTS_INVALID");
  return { ...agent, groupIds: stringList(agent.groupIds, "groups") };
}

export function validateProfessorGrant(grant: ProfessorGrant): ProfessorGrant {
  nonEmpty(grant.professorId, "professor_id");
  if (grant.businessSystemIds !== "*") stringList(grant.businessSystemIds, "business_systems");
  if (grant.projectIds !== "*") stringList(grant.projectIds, "projects");
  if (!Array.isArray(grant.capabilities) || grant.capabilities.some(capability => !capabilitySet.has(capability))) throw new Error("PROFESSOR_CAPABILITIES_INVALID");
  if (grant.productionWrite !== false || typeof grant.productionRead !== "boolean") throw new Error("PROFESSOR_PRODUCTION_WRITE_FORBIDDEN");
  if (grant.externalGit !== "bound-only" && grant.externalGit !== "foreman-approved") throw new Error("PROFESSOR_EXTERNAL_GIT_INVALID");
  nonEmpty(grant.revision, "revision");
  nonEmpty(grant.grantedBy, "granted_by");
  if (grant.expiresAt !== undefined) nonEmpty(grant.expiresAt, "expires_at", 64);
  return {
    ...grant,
    businessSystemIds: grant.businessSystemIds === "*" ? "*" : stringList(grant.businessSystemIds, "business_systems"),
    projectIds: grant.projectIds === "*" ? "*" : stringList(grant.projectIds, "projects"),
    capabilities: [...new Set(grant.capabilities)].sort() as ProfessorCapability[],
  };
}

export function professorCan(grant: ProfessorGrant, capability: ProfessorCapability, scope: { businessSystemId?: string; projectId?: string } = {}): boolean {
  validateProfessorGrant(grant);
  if (!grant.capabilities.includes(capability)) return false;
  if (capability === "production.read" && !grant.productionRead) return false;
  if (capability === "repository.write" && grant.externalGit === "bound-only" && !scope.projectId) return false;
  if (grant.businessSystemIds !== "*" && scope.businessSystemId && !grant.businessSystemIds.includes(scope.businessSystemId)) return false;
  if (grant.projectIds !== "*" && scope.projectId && !grant.projectIds.includes(scope.projectId)) return false;
  return true;
}

export function assertProfessorProductionWriteDenied(grant: ProfessorGrant): never {
  validateProfessorGrant(grant);
  throw new Error("PROFESSOR_PRODUCTION_WRITE_FORBIDDEN");
}

export function transitionProfessorStatus(current: ProfessorStatus, next: ProfessorStatus): ProfessorStatus {
  if (!statusSet.has(current) || !statusSet.has(next)) throw new Error("PROFESSOR_STATUS_INVALID");
  if (current === next) return current;
  const allowed: Record<ProfessorStatus, readonly ProfessorStatus[]> = {
    provisioned: ["active", "disabled", "retired"],
    active: ["paused", "disabled", "retired"],
    paused: ["active", "disabled", "retired"],
    disabled: ["active", "retired"],
    retired: [],
  };
  if (!allowed[current].includes(next)) throw new Error("PROFESSOR_STATUS_TRANSITION_INVALID");
  return next;
}

export function resolveProfessorPrompt(layers: readonly PromptLayer[], now = clockTimestamp(professorClock)): { body: string; digest: string; layers: PromptLayer[] } {
  const selected = layers.filter(layer => layer.enabled).map(layer => ({
    ...layer,
    body: nonEmpty(layer.body, "prompt_body", 200_000),
    digest: nonEmpty(layer.digest, "prompt_digest", 128),
    updatedBy: nonEmpty(layer.updatedBy, "prompt_updated_by"),
    updatedAt: nonEmpty(layer.updatedAt || now, "prompt_updated_at", 64),
    ...(layer.version === undefined ? {} : { version: nonEmpty(layer.version, "prompt_version", 64) }),
    ...(layer.auditReceiptId === undefined ? {} : { auditReceiptId: nonEmpty(layer.auditReceiptId, "prompt_audit_receipt", 256) }),
    revision: Number.isSafeInteger(layer.revision) && layer.revision >= 0 ? layer.revision : (() => { throw new Error("PROFESSOR_PROMPT_REVISION_INVALID"); })(),
  })).sort((a, b) => promptRanks[a.scope] - promptRanks[b.scope] || a.id.localeCompare(b.id) || a.revision - b.revision);
  // A scope/id represents one effective override. Keep only the newest enabled
  // revision so a stale row cannot silently duplicate prompt text in a run.
  const latest = new Map<string, typeof selected[number]>();
  for (const layer of selected) {
    const key = `${layer.scope}:${layer.scopeId ?? layer.id}`;
    const previous = latest.get(key);
    if (!previous || layer.revision >= previous.revision) latest.set(key, layer);
  }
  const effective = [...latest.values()].sort((a, b) => promptRanks[a.scope] - promptRanks[b.scope] || a.id.localeCompare(b.id) || a.revision - b.revision);
  const body = effective.map(layer => layer.body).join("\n\n");
  return { body, digest: digestBytes(canonicalBytes({ layers: effective.map(layer => ({ id: layer.id, scope: layer.scope, ...(layer.scopeId ? { scopeId: layer.scopeId } : {}), digest: layer.digest, revision: layer.revision, ...(layer.version ? { version: layer.version } : {}) })), body })), layers: effective };
}

export function createProfessorRunSnapshot(input: Omit<ProfessorRunSnapshot, "snapshotDigest">): ProfessorRunSnapshot {
  const professorId = nonEmpty(input.professorId, "professor_id");
  const promptDigest = nonEmpty(input.promptDigest, "prompt_digest", 128);
  const permissionDigest = nonEmpty(input.permissionDigest, "permission_digest", 128);
  const effort = nonEmpty(input.effort, "effort", 128);
  const skillDigests = stringList(input.skillDigests, "skill_digests");
  const skillVersionIds = input.skillVersionIds === undefined ? undefined : stringList(input.skillVersionIds, "skill_version_ids");
  const skillProvenanceDigests = input.skillProvenanceDigests === undefined ? undefined : stringList(input.skillProvenanceDigests, "skill_provenance_digests");
  const codeRevisions = Object.fromEntries(Object.entries(input.codeRevisions).sort(([a], [b]) => a.localeCompare(b)));
  const snapshot = {
    professorId,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    promptDigest,
    ...(input.promptLocale ? { promptLocale: input.promptLocale } : {}),
    ...(input.promptLayerIds ? { promptLayerIds: orderedStringList(input.promptLayerIds, "prompt_layer_ids") } : {}),
    ...(input.promptLayerRevisions ? { promptLayerRevisions: orderedStringList(input.promptLayerRevisions, "prompt_layer_revisions") } : {}),
    ...(input.promptLayerVersions ? { promptLayerVersions: orderedStringList(input.promptLayerVersions, "prompt_layer_versions") } : {}),
    skillDigests,
    ...(skillVersionIds ? { skillVersionIds } : {}),
    ...(skillProvenanceDigests ? { skillProvenanceDigests } : {}),
    ...(input.toolBindingIds ? { toolBindingIds: orderedStringList(input.toolBindingIds, "tool_binding_ids") } : {}),
    ...(input.toolPackRevision ? { toolPackRevision: nonEmpty(input.toolPackRevision, "tool_pack_revision", 256) } : {}),
    permissionDigest,
    effort,
    ...(input.executionIntent ? { executionIntent: input.executionIntent } : {}),
    ...(input.subagentsEnabled === undefined ? {} : { subagentsEnabled: input.subagentsEnabled }),
    ...(input.allowAutonomousEscalation === undefined ? {} : { allowAutonomousEscalation: input.allowAutonomousEscalation }),
    ...(input.effortSelection ? { effortSelection: input.effortSelection } : {}),
    ...(input.executionPolicyRevision ? { executionPolicyRevision: nonEmpty(input.executionPolicyRevision, "execution_policy_revision", 128) } : {}),
    ...(input.executionPolicyReason ? { executionPolicyReason: nonEmpty(input.executionPolicyReason, "execution_policy_reason", 2000) } : {}),
    codeRevisions,
    ...(input.workItemId ? { workItemId: input.workItemId } : {}),
    ...(input.claimId ? { claimId: input.claimId } : {}),
    ...(input.humanLockSnapshotDigest ? { humanLockSnapshotDigest: input.humanLockSnapshotDigest } : {}),
    ...(input.humanLockIds ? { humanLockIds: stringList(input.humanLockIds, "human_lock_ids") } : {}),
    ...(input.workItemRevision ? { workItemRevision: input.workItemRevision } : {}),
    ...(input.environmentRevision ? { environmentRevision: input.environmentRevision } : {}),
    createdAt: input.createdAt,
  };
  return { ...snapshot, snapshotDigest: digestBytes(canonicalBytes(snapshot)) };
}

export function snapshotMatches(left: ProfessorRunSnapshot, right: ProfessorRunSnapshot): boolean {
  return left.snapshotDigest === right.snapshotDigest && canonicalJson(left) === canonicalJson(right);
}



/** Normalize a Professor command and require an explicit kind (or legacy role). */
export function normalizeProfessorAgentPayload(
  input: Record<string, unknown>,
  defaults: { id: string; actorId: string; now: string; existing?: Partial<ProfessorAgent> },
): ProfessorAgent {
  const existing = defaults.existing;
  const id = canonicalProfessorId(nonEmpty(defaults.id || input.id, "id"));
  const rawKind = input.kind ?? input.role ?? existing?.kind;
  if (typeof rawKind !== "string" || !kindSet.has(rawKind)) throw new Error("PROFESSOR_KIND_REQUIRED");
  const scope = (input.scope ?? existing?.scope ?? "platform") as ProfessorScope;
  const status = (input.status ?? existing?.status ?? "provisioned") as ProfessorStatus;
  const rawGroups = input.groupIds ?? input.group_ids ?? existing?.groupIds ?? [];
  const projectId = input.projectId ?? input.project_id ?? existing?.projectId;
  const createdAt = typeof input.createdAt === "string" ? input.createdAt : existing?.createdAt ?? defaults.now;
  const candidate: ProfessorAgent = {
    id,
    name: nonEmpty(input.name ?? existing?.name ?? id, "name"),
    kind: rawKind as ProfessorAgentKind,
    status,
    scope,
    ...(typeof projectId === "string" && projectId.trim() ? { projectId: projectId.trim() } : {}),
    groupIds: Array.isArray(rawGroups) ? rawGroups as string[] : [],
    defaultPromptRevision: nonEmpty(input.defaultPromptRevision ?? input.default_prompt_revision ?? existing?.defaultPromptRevision ?? `prompt:${id}:1`, "prompt_revision"),
    defaultSkillPackRevision: nonEmpty(input.defaultSkillPackRevision ?? input.default_skill_pack_revision ?? existing?.defaultSkillPackRevision ?? `skillpack:${id}:1`, "skill_pack_revision"),
    ...(input.localizedNames && typeof input.localizedNames === "object" && !Array.isArray(input.localizedNames)
      ? { localizedNames: Object.fromEntries(Object.entries(input.localizedNames).filter(([key, value]) => typeof key === "string" && typeof value === "string")) }
      : existing?.localizedNames ? { localizedNames: existing.localizedNames } : {}),
    ...(input.modelConfig && typeof input.modelConfig === "object" && !Array.isArray(input.modelConfig)
      ? { modelConfig: {
        ...input.modelConfig as NonNullable<ProfessorAgent["modelConfig"]>,
        profile: nonEmpty((input.modelConfig as Record<string, unknown>).profile ?? existing?.modelConfig?.profile ?? `professor:${id}`, "model_profile", 128),
      } }
      : existing?.modelConfig ? { modelConfig: existing.modelConfig } : {}),
    effort: nonEmpty(input.effort ?? existing?.effort ?? "high", "effort", 128),
    subagentsEnabled: typeof input.subagentsEnabled === "boolean" ? input.subagentsEnabled : existing?.subagentsEnabled ?? true,
    permissionTemplate: nonEmpty(input.permissionTemplate ?? input.permission_template ?? existing?.permissionTemplate ?? "professor.standard", "permission_template"),
    ...(typeof (input.toolPackRevision ?? existing?.toolPackRevision) === "string" ? { toolPackRevision: String(input.toolPackRevision ?? existing?.toolPackRevision) } : {}),
    ...(Array.isArray(input.toolBindings ?? existing?.toolBindings) ? { toolBindings: [...new Set((input.toolBindings ?? existing?.toolBindings) as string[])] } : {}),
    createdBy: nonEmpty(input.createdBy ?? input.created_by ?? existing?.createdBy ?? defaults.actorId, "created_by"),
    createdAt,
    updatedAt: defaults.now,
  };
  return validateProfessorAgent(candidate);
}

