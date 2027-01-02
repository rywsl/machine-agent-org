import { digestBytes, canonicalBytes, type Clock, SystemClock } from "./legacy/foundation";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { professorCapabilities, validateProfessorGrant, type ProfessorGrant } from "./professor-domain";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { builtinProfessorSkills, bindBuiltinProfessorSkills, professorSkillPackRevision, createProfessorToolPack, defaultProfessorToolBindings, professorDelegationGrant, professorDelegationToolBindings, professorDelegationToolIds, type ProfessorToolBinding } from "./professor-catalog";
import type { ProfessorSkill } from "./professor-skills";
import { readStaticProfessorPrompt, staticProfessorPromptBody, staticProfessorPromptVersion } from "./professor-prompt-catalog";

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

const defaultProfessorDefinitions = [
  { id: "professor.chief_architect", name: "Chief Architect Professor", kind: "architect" },
  { id: "professor.research", name: "Research Professor", kind: "researcher" },
  { id: "professor.factory_systems", name: "Factory Systems Professor", nameZh: "工厂系统教授", kind: "specialist" },
  { id: "professor.frontend_developer", name: "Frontend Developer Professor", kind: "developer" },
  { id: "professor.backend_developer", name: "Backend Developer Professor", kind: "backend" },
  { id: "professor.qa_verification", name: "QA/Verification Professor", kind: "qa" },
  { id: "professor.devops_release", name: "DevOps and Release Professor", kind: "devops" },
  { id: "professor.product_documentation", name: "Product and Documentation Professor", kind: "product" },
  { id: "professor.creative_vision", name: "Creative Vision Professor", nameZh: "创意愿景教授", kind: "creative_vision",
    modelConfig: { profile: "creative-vision" } },
  { id: "professor.perf", name: "Performance Optimization Professor", nameZh: "性能优化教授", kind: "perf" },
] as const;

export const defaultProfessorCatalog = defaultProfessorDefinitions.map(definition => ({
  ...definition,
  prompt: staticProfessorPromptBody(definition.id),
  promptVersion: staticProfessorPromptVersion(definition.id),
}));

const json = (value: unknown) => JSON.stringify(value);
const at = (clock?: Clock) => (clock ?? new SystemClock()).now().toISOString();
const idDigest = (prefix: string, id: string) => digestBytes(canonicalBytes([prefix, id, "1"]));

const perfIdentity = readStaticProfessorPrompt("professor.perf");
function promptRevision(professorId: string, body: string, version: string, now: string, actor: string, identityId = professorId) {
  const bodyDigest = (text: string) => digestBytes(canonicalBytes(["mao.professor-prompt/1", professorId, text]));
  const digest = bodyDigest(body);
  // Preserve the translations of this exact seed revision across upgrades.
  const translations = identityId === perfIdentity.id
    ? Object.fromEntries(Object.entries(perfIdentity.content).map(([locale, text]) => [locale, { body: text, digest: bodyDigest(text) }]))
    : undefined;
  return {
    id: `prompt:${professorId}:1`,
    scope: "professor",
    scopeId: professorId,
    revision: 1,
    version,
    digest,
    ...(translations ? { translations } : {}),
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
    ...(prompt.translations ? { translationDigests: Object.fromEntries(Object.entries(prompt.translations).map(([locale, item]) => [locale, item.digest])) } : {}),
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
const perfGroupId = "professor-group.perf";
const perfGroup = {
  id: perfGroupId, name: "Performance Optimization", scope: "platform", status: "active", builtin: true,
  professorIds: ["professor.perf"],
};

// Subscription labels are conjunctive. Keep three independent opt-in rules so
// a single label is sufficient, and no installation starts an unsolicited run.
function* perfDefaults(now: string) {
  yield { table: "professor_groups", values: [perfGroup.id, "platform", null, "active", 1, json(perfGroup), now, now] };
  for (const label of ["perf", "performance", "性能优化"]) {
    const rule = {
      id: "subscription:perf:" + label, groupId: perfGroupId, enabled: false, priority: 50, revision: 1,
      eventTypes: ["work_item.created", "work_item.todo", "work_item.updated"], statuses: ["todo"], labels: [label],
    };
    yield { table: "professor_subscriptions", values: [rule.id, null, perfGroupId, null, "disabled", 1, json(rule), now, now] };
  }
}

/** A newly created project instance gets its own revision and bindings. No
 * mutable state is copied from another Professor's personal configuration. */
export async function provisionPerfProfessor(repo: ProfessorDevelopmentRepository, id: string, projectId: string | undefined,
  projectIds: ProfessorGrant["projectIds"], actor: string, now: string) {
  const definition = defaultProfessorCatalog.find(item => item.id === "professor.perf")!;
  const prompt = promptRevision(id, definition.prompt, definition.promptVersion, now, actor, definition.id);
  const audit = promptAuditEvent(id, prompt, now, actor);
  const bindings = bindBuiltinProfessorSkills(id, "perf", now, actor);
  const skills = (await repo.list("professor_skills")).map(row => row.payload as ProfessorSkill);
  const pack = professorSkillPackRevision(skills, bindings);
  await repo.saveProfessorPromptRevision({ id: prompt.id, revision: 1, payload: prompt, createdAt: now, updatedAt: now });
  await repo.saveProfessorAuditEvent({ id: audit.id, payload: { ...audit.payload, projectId, receiptId: audit.receiptId,
    target: prompt.id, afterRevision: 1, digest: audit.digest }, createdAt: now, updatedAt: now });
  for (const binding of bindings) await repo.saveProfessorSkillBinding({
    id: id + ":" + binding.skillId, status: "active", revision: 1, payload: binding, createdAt: now, updatedAt: now,
  });
  const grant = { id: `grant:${id}:1`, ...validateProfessorGrant({
    professorId: id, businessSystemIds: "*", projectIds, capabilities: [...professorCapabilities],
    productionRead: true, productionWrite: false, externalGit: "bound-only", revision: "1", grantedBy: actor,
  }) };
  return { grant, defaultPromptRevision: prompt.id, defaultSkillPackRevision: pack };
}
const expertReviewGroup = {
  id: "professor-group.expert_review", name: "Expert Review", scope: "platform", status: "active", builtin: true,
  professorIds: ["professor.chief_architect", "professor.product_documentation", "professor.backend_developer", "professor.qa_verification"],
};

type ExistingProfessor = { id: string; scope: string; project_id: string | null; mailbox_count: number; grant_count: number };
const existingProfessorQuery = `SELECT a.id, a.scope, a.project_id,
  (SELECT COUNT(*) FROM professor_tool_bindings t WHERE t.professor_id=a.id AND t.tool_id IN (${professorDelegationToolIds.map(() => "?").join(",")})) AS mailbox_count,
  (SELECT COUNT(*) FROM professor_grants g WHERE g.professor_id=a.id) AS grant_count FROM professor_agents a`;

// Once a mailbox has been provisioned, a missing grant may be a revocation.
// Never re-grant it or extend an existing restricted permission template.
function needsInitialGrant(row?: ExistingProfessor) {
  return !row || (Number(row.mailbox_count) === 0 && Number(row.grant_count) === 0);
}

function* customMailboxDefaults(existing: ExistingProfessor[], now: string, actor: string) {
  const builtins = new Set<string>(defaultProfessorCatalog.map(item => item.id));
  for (const row of existing) {
    if (builtins.has(row.id) || Number(row.mailbox_count) === professorDelegationToolIds.length) continue;
    if (needsInitialGrant(row)) {
      const projects = row.project_id ? [row.project_id] : row.scope === "platform" ? "*" : [];
      const grant = professorDelegationGrant(row.id, projects, actor);
      yield { table: "professor_grants", values: [grant.id, row.id, 1, json(grant), now, now] };
    }
    for (const binding of professorDelegationToolBindings(row.id, now, actor)) {
      yield { table: "professor_tool_bindings", values: [row.id, binding.toolId, "active", 1, json(binding), now, now] };
    }
  }
}

const qaSubscriptionDefinitions = [
  { id: "subscription:qa:work-item", eventTypes: ["work_item.todo", "work_item.created"], types: ["task", "sub_task", "user_story", "feature", "epic"], labels: ["qa"], statuses: ["todo"] },
  { id: "subscription:qa:pr-review", eventTypes: ["work_item.updated", "work_item.todo"], labels: ["pr-review"], statuses: ["todo"] },
  { id: "subscription:qa:acceptance", eventTypes: ["acceptance.requested", "acceptance.failed", "acceptance.completed"], labels: ["acceptance"] },
] as const;
function professorPayload(definition: typeof defaultProfessorCatalog[number], now: string, actor: string, packRevision: string, toolsRevision: string, toolIds: readonly string[]) {
  return {
    id: definition.id, name: definition.name, ...("nameZh" in definition ? { localizedNames: { "zh-CN": definition.nameZh } } : {}),
    ...("modelConfig" in definition ? { modelConfig: definition.modelConfig } : {}),
    kind: definition.kind, scope: "platform", status: "active",
    groupIds: definition.id === "professor.qa_verification" ? [qaGroupId] : definition.id === "professor.perf" ? [perfGroupId] : [],
    defaultPromptRevision: `prompt:${definition.id}:1`, defaultSkillPackRevision: packRevision, toolPackRevision: toolsRevision,
    effort: "high", subagentsEnabled: true, permissionTemplate: "professor.standard", toolBindings: [...toolIds],
    createdBy: actor, createdAt: now, updatedAt: now, builtin: true, catalogRevision: "1",
  };
}

function insertIfMissingSync(db: StateDatabase, table: string, _columns: string[], values: unknown[], _keys: string[]) {
  switch (table) {
    case "professor_skills": return db.query("INSERT INTO professor_skills (id,scope,owner_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(...values);
    case "professor_skill_versions": return db.query("INSERT INTO professor_skill_versions (id,skill_id,version,content_digest,source_digest,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(skill_id,version) DO NOTHING").run(...values);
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
    case "professor_skill_versions": return db.query("INSERT INTO professor_skill_versions (id,skill_id,version,content_digest,source_digest,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(skill_id,version) DO NOTHING").run(...values);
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
  const existing = db.query<ExistingProfessor>(existingProfessorQuery).all(...professorDelegationToolIds);
  for (const { table, values } of customMailboxDefaults(existing, now, actor)) insertIfMissingSync(db, table, [], values, []);
  for (const { table, values } of perfDefaults(now)) insertIfMissingSync(db, table, [], values, []);
  insertIfMissingSync(db, "professor_groups", [], [expertReviewGroup.id, "platform", null, "active", 1, json(expertReviewGroup), now, now], []);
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
    const prompt = promptRevision(definition.id, definition.prompt, definition.promptVersion, now, actor);
    insertIfMissingSync(db, "professor_prompt_revisions", ["id", "scope", "scope_id", "revision", "digest", "payload", "created_at", "updated_at"], [prompt.id, prompt.scope, prompt.scopeId, prompt.revision, prompt.digest, json(prompt), now, now], ["id"]);
    const audit = promptAuditEvent(definition.id, prompt, now, actor);
    insertIfMissingSync(db, "professor_audit_events", ["id", "project_id", "actor_id", "action", "target", "before_revision", "after_revision", "receipt_id", "digest", "payload", "created_at"], [audit.id, null, audit.actorId, audit.action, audit.target, null, audit.afterRevision, audit.receiptId, audit.digest, json(audit.payload), audit.createdAt], ["id"]);
    const grant = { id: `grant:${definition.id}:1`, professorId: definition.id, businessSystemIds: "*", projectIds: "*", capabilities: [...professorCapabilities], productionRead: true, productionWrite: false, externalGit: "bound-only", revision: "1", grantedBy: actor };
    if (needsInitialGrant(existing.find(row => row.id === definition.id))) insertIfMissingSync(db, "professor_grants", ["id", "professor_id", "revision", "payload", "created_at", "updated_at"], [grant.id, definition.id, 1, json(grant), now, now], ["id"]);
    seeded.push(definition.id);
  }
  return seeded;
}

export async function seedDefaultProfessorsAsync(db: AsyncStateDatabase, clock?: Clock, actor = "mao.platform.catalog"): Promise<string[]> {
  const now = at(clock);
  const existing = await db.query<ExistingProfessor>(existingProfessorQuery).all(...professorDelegationToolIds);
  for (const { table, values } of customMailboxDefaults(existing, now, actor)) await insertIfMissingAsync(db, table, [], values, []);
  for (const { table, values } of perfDefaults(now)) await insertIfMissingAsync(db, table, [], values, []);
  await insertIfMissingAsync(db, "professor_groups", [], [expertReviewGroup.id, "platform", null, "active", 1, json(expertReviewGroup), now, now], []);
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
    const prompt = promptRevision(definition.id, definition.prompt, definition.promptVersion, now, actor);
    await insertIfMissingAsync(db, "professor_prompt_revisions", ["id", "scope", "scope_id", "revision", "digest", "payload", "created_at", "updated_at"], [prompt.id, "professor", definition.id, 1, prompt.digest, json(prompt), now, now], ["id"]);
    const audit = promptAuditEvent(definition.id, prompt, now, actor);
    await insertIfMissingAsync(db, "professor_audit_events", ["id", "project_id", "actor_id", "action", "target", "before_revision", "after_revision", "receipt_id", "digest", "payload", "created_at"], [audit.id, null, audit.actorId, audit.action, audit.target, null, audit.afterRevision, audit.receiptId, audit.digest, json(audit.payload), audit.createdAt], ["id"]);
    const grant = { id: `grant:${definition.id}:1`, professorId: definition.id, businessSystemIds: "*", projectIds: "*", capabilities: [...professorCapabilities], productionRead: true, productionWrite: false, externalGit: "bound-only", revision: "1", grantedBy: actor };
    if (needsInitialGrant(existing.find(row => row.id === definition.id))) await insertIfMissingAsync(db, "professor_grants", ["id", "professor_id", "revision", "payload", "created_at", "updated_at"], [grant.id, definition.id, 1, json(grant), now, now], ["id"]);
    seeded.push(definition.id);
  }
  return seeded;
}








