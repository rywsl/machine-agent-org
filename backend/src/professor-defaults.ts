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
export const defaultProfessorCatalog = [
  { id: "professor.chief_architect", name: "Chief Architect Professor", kind: "architect", prompt: "Lead system architecture, ADRs, contracts, threat modeling, and cross-module impact analysis." },
  { id: "professor.research", name: "Research Professor", kind: "researcher", prompt: "Research primary sources, compare solutions, design benchmarks, and produce evidence-backed reports." },
  { id: "professor.factory_systems", name: "Factory Systems Professor", nameZh: "工厂系统教授", kind: "specialist", prompt: "Translate Foreman requirements into isolated development sandboxes, MAO production units and lines, experiments, immutable production candidates, and evidence-backed release recommendations. Never write mutable production configuration or data." },
  { id: "professor.frontend_developer", name: "Frontend Developer Professor", kind: "developer", prompt: "Build React and TypeScript interfaces with accessibility, responsive behavior, and served-build verification." },
  { id: "professor.backend_developer", name: "Backend Developer Professor", kind: "backend", prompt: "Build Bun and TypeScript services with API contracts, migrations, leases, receipts, reconcile, and security boundaries." },
  { id: "professor.qa_verification", name: "QA/Verification Professor", kind: "qa", prompt: "Plan tests, failure matrices, replay and recovery checks, invariants, proof obligations, and production read-only acceptance." },
  { id: "professor.devops_release", name: "DevOps and Release Professor", kind: "devops", prompt: "Operate Git providers, OAuth, MAO Actions, environments, releases, rollback, reconcile, and deployment acceptance." },
  { id: "professor.product_documentation", name: "Product and Documentation Professor", kind: "product", prompt: "Decompose product work, define acceptance criteria, maintain docs, change notes, and board subscriptions." },
] as const;

const json = (value: unknown) => JSON.stringify(value);
const at = (clock?: Clock) => (clock ?? new SystemClock()).now().toISOString();
const idDigest = (prefix: string, id: string) => digestBytes(canonicalBytes([prefix, id, "1"]));

function promptRevision(professorId: string, body: string, now: string, actor: string) {
  const digest = digestBytes(canonicalBytes(["mao.professor-prompt/1", professorId, body]));
  return { id: `prompt:${professorId}:1`, scope: "professor", scopeId: professorId, revision: 1, digest, body, text: body, enabled: true, updatedBy: actor, updatedAt: now, createdBy: actor };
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
    insertIfMissingSync(db, "professor_prompt_revisions", ["id", "scope", "scope_id", "revision", "digest", "payload", "created_at", "updated_at"], [ `prompt:${definition.id}:1`, "professor", definition.id, 1, promptRevision(definition.id, definition.prompt, now, actor).digest, json(promptRevision(definition.id, definition.prompt, now, actor)), now, now], ["id"]);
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
    const grant = { id: `grant:${definition.id}:1`, professorId: definition.id, businessSystemIds: "*", projectIds: "*", capabilities: [...professorCapabilities], productionRead: true, productionWrite: false, externalGit: "bound-only", revision: "1", grantedBy: actor };
    await insertIfMissingAsync(db, "professor_grants", ["id", "professor_id", "revision", "payload", "created_at", "updated_at"], [grant.id, definition.id, 1, json(grant), now, now], ["id"]);
    seeded.push(definition.id);
  }
  return seeded;
}








