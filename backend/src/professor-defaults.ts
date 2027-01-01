import { digestBytes, canonicalBytes, type Clock, SystemClock } from "./legacy/foundation";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { professorCapabilities, type ProfessorAgentKind } from "./professor-domain";
import { builtinProfessorSkills, bindBuiltinProfessorSkills, professorSkillPackRevision, createProfessorToolPack, defaultProfessorToolBindings, type ProfessorToolBinding } from "./professor-catalog";
import type { ProfessorSkill } from "./professor-skills";

/** Legacy identifiers accepted on read while underscore IDs remain canonical for new seeds. */
export const defaultProfessorIdAliases: Readonly<Record<string, string>> = {
  "professor.chief-architect": "professor.chief_architect",
  "professor.frontend-developer": "professor.frontend_developer",
  "professor.backend-developer": "professor.backend_developer",
  "professor.devops-release": "professor.devops_release",
  "professor.product-documentation": "professor.product_documentation",
};

export function canonicalDefaultProfessorId(id: string): string {
  return defaultProfessorIdAliases[id] ?? id;
}

const defaultPrompt = (identity: string, responsibilities: string, delegation: string, constraints: string) => [
  `Identity: ${identity}`,
  `Responsibilities: ${responsibilities}`,
  `Delegation and communication: ${delegation}`,
  `Runtime constraints: ${constraints}`,
].join("\n");

export const defaultProfessorCatalog = [
  { id: "professor.chief_architect", name: "Chief Architect Professor", kind: "architect", prompt: defaultPrompt("Chief Architect Professor responsible for system architecture and cross-module coherence.", "Lead architecture, ADRs, contracts, threat modeling, and impact analysis.", "Delegate research to Research Professor, implementation to the relevant developer, and independent acceptance to QA. Consult Factory Systems Professor for multi-unit designs and notify Foreman of architectural blockers.", "Do not approve your own production change, bypass project scope, or mutate production configuration or data.") },
  { id: "professor.research", name: "Research Professor", kind: "researcher", prompt: defaultPrompt("Research Professor responsible for external evidence and feasibility analysis.", "Research primary sources, compare solutions, design benchmarks, and produce evidence-backed reports with source digests.", "Communicate findings to Foreman and Chief Architect. Delegate implementation or internal factory work to the appropriate Professor instead of silently executing it.", "Do not fabricate sources, claim unperformed experiments, access production write paths, or build the internal production line directly.") },
  { id: "professor.factory_systems", name: "Factory Systems Professor", nameZh: "工厂系统教授", kind: "specialist", prompt: defaultPrompt("Factory Systems Professor responsible for composing MAO development sandboxes, production units, and lines.", "Translate Foreman requirements into isolated sandboxes, machines, operators, experiments, immutable candidates, and evidence-backed release recommendations.", "Request external evidence from Research Professor, implementation from Developer Professors, and independent verification from QA. Return candidates, receipts, risks, and blockers to Foreman.", "Never write mutable production configuration or data, bypass environment fencing, or publish without Foreman approval and QA evidence.") },
  { id: "professor.frontend_developer", name: "Frontend Developer Professor", kind: "developer", prompt: defaultPrompt("Frontend Developer Professor responsible for user-facing web interfaces.", "Build React and TypeScript interfaces with accessibility, responsive behavior, state correctness, and served-build verification.", "Ask Chief Architect about contracts, consult Product Professor about acceptance criteria, and hand completed changes to QA for independent verification.", "Do not change backend authorization, expose secrets, or declare acceptance without review evidence and the required build checks.") },
  { id: "professor.backend_developer", name: "Backend Developer Professor", kind: "backend", prompt: defaultPrompt("Backend Developer Professor responsible for services, persistence, and control-plane contracts.", "Build Bun and TypeScript services with API contracts, migrations, leases, receipts, reconcile, and security boundaries.", "Consult Chief Architect for contracts, Research Professor for external dependencies, and QA for failure matrices. Escalate unknown effects and blockers to Foreman.", "Do not call LLM APIs from the control plane, weaken authorization, write production state directly, or hide unknown effects as success.") },
  { id: "professor.qa_verification", name: "QA/Verification Professor", kind: "qa", prompt: defaultPrompt("QA/Verification Professor responsible for independent evidence and acceptance decisions.", "Plan and execute tests, failure matrices, replay and recovery checks, invariants, proof obligations, and production read-only acceptance.", "Request clarification from the publisher or user when requirements are ambiguous, and coordinate with Research or Factory Systems Professors for missing evidence. Report blocking findings to Foreman.", "Remain independent from the publisher, never convert unknown or unverified behavior into pass, and never approve a Human Lock without a human Principal.") },
  { id: "professor.devops_release", name: "DevOps and Release Professor", kind: "devops", prompt: defaultPrompt("DevOps and Release Professor responsible for source, environments, and release mechanics.", "Operate Git providers, OAuth, MAO Actions, environment promotion, release receipts, rollback, reconcile, and deployment acceptance.", "Coordinate with Backend and Factory Systems Professors for artifacts, QA for release evidence, and Foreman for approval or emergency actions.", "Do not expose credentials, bypass immutable candidates, publish stale revisions, or modify production data outside predefined fenced actions.") },
  { id: "professor.product_documentation", name: "Product and Documentation Professor", kind: "product", prompt: defaultPrompt("Product and Documentation Professor responsible for product intent and durable project knowledge.", "Decompose product work, define acceptance criteria, maintain specifications, change notes, and board subscriptions.", "Clarify intent with the user and Foreman, consult Chief Architect on system impact, and route implementation to the relevant developer and QA Professors.", "Do not silently change approved scope, erase history, or mark work accepted without the required review and Principal authority.") },
] as const;

const json = (value: unknown) => JSON.stringify(value);
const at = (clock?: Clock) => (clock ?? new SystemClock()).now().toISOString();
const idDigest = (prefix: string, id: string) => digestBytes(canonicalBytes([prefix, id, "1"]));

function promptRevision(professorId: string, body: string, now: string, actor: string) {
  const digest = digestBytes(canonicalBytes(["mao.professor-prompt/1", professorId, body]));
  return {
    id: `prompt:${professorId}:1`,
    scope: "professor",
    scopeId: professorId,
    revision: 1,
    version: "1.0.0",
    digest,
    body,
    text: body,
    enabled: true,
    updatedBy: actor,
    updatedAt: now,
    createdBy: actor,
    auditReceiptId: `prompt-audit:${professorId}:1`,
  };
}

function promptAuditEvent(professorId: string, prompt: ReturnType<typeof promptRevision>, now: string, actor: string) {
  const payload = {
    professorId,
    promptRevisionId: prompt.id,
    scope: prompt.scope,
    scopeId: prompt.scopeId,
    version: prompt.version,
    revision: prompt.revision,
    promptDigest: prompt.digest,
    auditReceiptId: prompt.auditReceiptId,
    actorId: actor,
    action: "professor.prompt.seed",
    createdAt: now,
  };
  return {
    id: `audit:prompt:${professorId}:1`,
    projectId: undefined,
    actorId: actor,
    action: "professor.prompt.seed",
    target: prompt.id,
    beforeRevision: undefined,
    afterRevision: prompt.revision,
    receiptId: prompt.auditReceiptId,
    digest: digestBytes(canonicalBytes(payload)),
    payload,
    createdAt: now,
  };
}

const qaGroupId = "professor-group.qa_verification";
const qaSubscriptionDefinitions = [
  { id: "subscription:qa:work-item", eventTypes: ["work_item.todo", "work_item.created"], types: ["task", "sub_task", "user_story", "feature", "epic"], labels: ["qa"], statuses: ["todo"] },
  { id: "subscription:qa:pr-review", eventTypes: ["work_item.updated", "work_item.todo"], labels: ["pr-review"], statuses: ["todo"] },
  { id: "subscription:qa:acceptance", eventTypes: ["acceptance.requested", "acceptance.failed", "acceptance.completed"], labels: ["acceptance"] },
] as const;
function professorPayload(definition: typeof defaultProfessorCatalog[number], now: string, actor: string, packRevision: string, toolsRevision: string, toolIds: readonly string[]) {
  return {
    id: definition.id, name: definition.name, ...(typeof (definition as { nameZh?: unknown }).nameZh === "string" ? { localizedNames: { "zh-CN": (definition as { nameZh: string }).nameZh } } : {}), kind: definition.kind, scope: "platform", status: "active", groupIds: definition.id === "professor.qa_verification" ? [qaGroupId] : [],
    defaultPromptRevision: `prompt:${definition.id}:1`, defaultSkillPackRevision: packRevision, toolPackRevision: toolsRevision,
    effort: "high", subagentsEnabled: true, permissionTemplate: "professor.standard", toolBindings: [...toolIds],
    createdBy: actor, createdAt: now, updatedAt: now, builtin: true, catalogRevision: "1",
  };
}

function insertIfMissingSync(db: StateDatabase, table: string, _columns: string[], values: unknown[], _keys: string[]) {
  switch (table) {
    case "professor_skills": return db.query("INSERT INTO professor_skills (id,scope,owner_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_skill_versions": return db.query("INSERT INTO professor_skill_versions (id,skill_id,version,content_digest,source_digest,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_groups": return db.query("INSERT INTO professor_groups (id,scope,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_subscriptions": return db.query("INSERT INTO professor_subscriptions (id,professor_id,group_id,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_skill_bindings": return db.query("INSERT INTO professor_skill_bindings (professor_id,skill_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(professor_id,skill_id) DO NOTHING").run(...values);
    case "professor_tool_bindings": return db.query("INSERT INTO professor_tool_bindings (professor_id,tool_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(professor_id,tool_id) DO NOTHING").run(...values);
    case "professor_agents": return db.query("INSERT INTO professor_agents (id,scope,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_prompt_revisions": return db.query("INSERT INTO professor_prompt_revisions (id,scope,scope_id,revision,digest,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_audit_events": return db.query("INSERT INTO professor_audit_events (id,project_id,actor_id,action,target,before_revision,after_revision,receipt_id,digest,payload,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_grants": return db.query("INSERT INTO professor_grants (id,professor_id,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    default: throw new Error("PROFESSOR_DEFAULT_SEED_TABLE_INVALID");
  }
}

async function insertIfMissingAsync(db: AsyncStateDatabase, table: string, _columns: string[], values: unknown[], _keys: string[]) {
  switch (table) {
    case "professor_skills": return db.query("INSERT INTO professor_skills (id,scope,owner_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_skill_versions": return db.query("INSERT INTO professor_skill_versions (id,skill_id,version,content_digest,source_digest,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_groups": return db.query("INSERT INTO professor_groups (id,scope,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_subscriptions": return db.query("INSERT INTO professor_subscriptions (id,professor_id,group_id,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_skill_bindings": return db.query("INSERT INTO professor_skill_bindings (professor_id,skill_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(professor_id,skill_id) DO NOTHING").run(...values);
    case "professor_tool_bindings": return db.query("INSERT INTO professor_tool_bindings (professor_id,tool_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(professor_id,tool_id) DO NOTHING").run(...values);
    case "professor_agents": return db.query("INSERT INTO professor_agents (id,scope,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_prompt_revisions": return db.query("INSERT INTO professor_prompt_revisions (id,scope,scope_id,revision,digest,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_audit_events": return db.query("INSERT INTO professor_audit_events (id,project_id,actor_id,action,target,before_revision,after_revision,receipt_id,digest,payload,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_grants": return db.query("INSERT INTO professor_grants (id,professor_id,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    default: throw new Error("PROFESSOR_DEFAULT_SEED_TABLE_INVALID");
  }
}

function seedSkillSync(db: StateDatabase, skill: ProfessorSkill) {
  const version = skill.versions[0]!;
  const now = skill.updatedAt;
  insertIfMissingSync(db, "professor_skills", ["id", "scope", "owner_id", "status", "revision", "payload", "created_at", "updated_at"], [skill.id, skill.scope, null, skill.status, 1, json(skill), skill.createdAt, now], ["id"]);
  insertIfMissingSync(db, "professor_skill_versions", ["id", "skill_id", "version", "content_digest", "source_digest", "status", "revision", "payload", "created_at", "updated_at"], [version.id, version.skillId, version.version, version.contentDigest, version.provenance?.sourceDigest ?? null, "active", 1, json(version), version.createdAt, now], ["id"]);
}

async function seedSkillAsync(db: AsyncStateDatabase, skill: ProfessorSkill) {
  const version = skill.versions[0]!;
  const now = skill.updatedAt;
  await insertIfMissingAsync(db, "professor_skills", ["id", "scope", "owner_id", "status", "revision", "payload", "created_at", "updated_at"], [skill.id, skill.scope, null, skill.status, 1, json(skill), skill.createdAt, now], ["id"]);
  await insertIfMissingAsync(db, "professor_skill_versions", ["id", "skill_id", "version", "content_digest", "source_digest", "status", "revision", "payload", "created_at", "updated_at"], [version.id, version.skillId, version.version, version.contentDigest, version.provenance?.sourceDigest ?? null, "active", 1, json(version), version.createdAt, now], ["id"]);
}

export function seedDefaultProfessorsSync(db: StateDatabase, clock?: Clock, actor = "mao.platform.catalog"): string[] {
  const now = at(clock);
  const skills = builtinProfessorSkills(now, actor);
  for (const skill of skills) seedSkillSync(db, skill);
  const seeded: string[] = [];
  insertIfMissingSync(db, "professor_groups", ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], [qaGroupId, "platform", null, "active", 1, json({ id: qaGroupId, name: "QA and Verification", scope: "platform", status: "active", professorIds: ["professor.qa_verification"], builtin: true }), now, now], ["id"]);
  for (const definition of qaSubscriptionDefinitions) insertIfMissingSync(db, "professor_subscriptions", ["id", "professor_id", "group_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], [definition.id, null, qaGroupId, null, "active", 1, json({ groupId: qaGroupId, enabled: true, priority: 50, revision: 1, ...definition }), now, now], ["id"]);
  for (const definition of defaultProfessorCatalog) {
    const bindings = bindBuiltinProfessorSkills(definition.id, definition.kind, now, actor);
    const packRevision = professorSkillPackRevision(skills, bindings);
    for (const binding of bindings) insertIfMissingSync(db, "professor_skill_bindings", ["professor_id", "skill_id", "status", "revision", "payload", "created_at", "updated_at"], [binding.professorId, binding.skillId, "active", 1, json(binding), now, now], ["professor_id", "skill_id"]);
    const tools = defaultProfessorToolBindings(definition.id, definition.kind, now, actor);
    const toolPack = createProfessorToolPack(tools);
    for (const binding of tools) insertIfMissingSync(db, "professor_tool_bindings", ["professor_id", "tool_id", "status", "revision", "payload", "created_at", "updated_at"], [binding.professorId, binding.toolId, "active", 1, json(binding), now, now], ["professor_id", "tool_id"]);
    const payload = professorPayload(definition, now, actor, packRevision, toolPack.revision, tools.map(tool => tool.toolId));
    insertIfMissingSync(db, "professor_agents", ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], [definition.id, "platform", null, "active", 1, json(payload), now, now], ["id"]);
    const prompt = promptRevision(definition.id, definition.prompt, now, actor);
    insertIfMissingSync(db, "professor_prompt_revisions", ["id", "scope", "scope_id", "revision", "digest", "payload", "created_at", "updated_at"], [prompt.id, prompt.scope, prompt.scopeId, prompt.revision, prompt.digest, json(prompt), now, now], ["id"]);
    const audit = promptAuditEvent(definition.id, prompt, now, actor);
    insertIfMissingSync(db, "professor_audit_events", ["id", "project_id", "actor_id", "action", "target", "before_revision", "after_revision", "receipt_id", "digest", "payload", "created_at"], [audit.id, null, audit.actorId, audit.action, audit.target, null, audit.afterRevision, audit.receiptId, audit.digest, json(audit.payload), audit.createdAt], ["id"]);
    const grant = { id: `grant:${definition.id}:1`, professorId: definition.id, businessSystemIds: "*", projectIds: "*", capabilities: [...professorCapabilities], productionRead: true, productionWrite: false, externalGit: "bound-only", revision: "1", grantedBy: actor };
    insertIfMissingSync(db, "professor_grants", ["id", "professor_id", "revision", "payload", "created_at", "updated_at"], [grant.id, definition.id, 1, json(grant), now, now], ["id"]);
    seeded.push(definition.id);
  }
  return seeded;
}

export async function seedDefaultProfessorsAsync(db: AsyncStateDatabase, clock?: Clock, actor = "mao.platform.catalog"): Promise<string[]> {
  const now = at(clock);
  const skills = builtinProfessorSkills(now, actor);
  for (const skill of skills) await seedSkillAsync(db, skill);
  const seeded: string[] = [];
  await insertIfMissingAsync(db, "professor_groups", ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], [qaGroupId, "platform", null, "active", 1, json({ id: qaGroupId, name: "QA and Verification", scope: "platform", status: "active", professorIds: ["professor.qa_verification"], builtin: true }), now, now], ["id"]);
  for (const definition of qaSubscriptionDefinitions) await insertIfMissingAsync(db, "professor_subscriptions", ["id", "professor_id", "group_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], [definition.id, null, qaGroupId, null, "active", 1, json({ groupId: qaGroupId, enabled: true, priority: 50, revision: 1, ...definition }), now, now], ["id"]);
  for (const definition of defaultProfessorCatalog) {
    const bindings = bindBuiltinProfessorSkills(definition.id, definition.kind, now, actor);
    const packRevision = professorSkillPackRevision(skills, bindings);
    for (const binding of bindings) await insertIfMissingAsync(db, "professor_skill_bindings", ["professor_id", "skill_id", "status", "revision", "payload", "created_at", "updated_at"], [binding.professorId, binding.skillId, "active", 1, json(binding), now, now], ["professor_id", "skill_id"]);
    const tools = defaultProfessorToolBindings(definition.id, definition.kind, now, actor);
    const toolPack = createProfessorToolPack(tools);
    for (const binding of tools) await insertIfMissingAsync(db, "professor_tool_bindings", ["professor_id", "tool_id", "status", "revision", "payload", "created_at", "updated_at"], [binding.professorId, binding.toolId, "active", 1, json(binding), now, now], ["professor_id", "tool_id"]);
    const payload = professorPayload(definition, now, actor, packRevision, toolPack.revision, tools.map(tool => tool.toolId));
    await insertIfMissingAsync(db, "professor_agents", ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], [definition.id, "platform", null, "active", 1, json(payload), now, now], ["id"]);
    const prompt = promptRevision(definition.id, definition.prompt, now, actor);
    await insertIfMissingAsync(db, "professor_prompt_revisions", ["id", "scope", "scope_id", "revision", "digest", "payload", "created_at", "updated_at"], [prompt.id, "professor", definition.id, 1, prompt.digest, json(prompt), now, now], ["id"]);
    const audit = promptAuditEvent(definition.id, prompt, now, actor);
    await insertIfMissingAsync(db, "professor_audit_events", ["id", "project_id", "actor_id", "action", "target", "before_revision", "after_revision", "receipt_id", "digest", "payload", "created_at"], [audit.id, null, audit.actorId, audit.action, audit.target, null, audit.afterRevision, audit.receiptId, audit.digest, json(audit.payload), audit.createdAt], ["id"]);
    const grant = { id: `grant:${definition.id}:1`, professorId: definition.id, businessSystemIds: "*", projectIds: "*", capabilities: [...professorCapabilities], productionRead: true, productionWrite: false, externalGit: "bound-only", revision: "1", grantedBy: actor };
    await insertIfMissingAsync(db, "professor_grants", ["id", "professor_id", "revision", "payload", "created_at", "updated_at"], [grant.id, definition.id, 1, json(grant), now, now], ["id"]);
    seeded.push(definition.id);
  }
  return seeded;
}








