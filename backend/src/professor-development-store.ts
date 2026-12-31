import type { AsyncStateDatabase, StateDatabase } from "./state-database";

/** Additive persistence schema for the Professor and development orchestration domains. */
export const professorDevelopmentSchema = `
  CREATE TABLE IF NOT EXISTS professor_agents (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_groups (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_grants (id TEXT PRIMARY KEY, professor_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_prompt_revisions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, revision INTEGER NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_runs (id TEXT PRIMARY KEY, professor_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_messages (id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skills (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skill_bindings (professor_id TEXT NOT NULL, skill_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (professor_id, skill_id));
  CREATE TABLE IF NOT EXISTS development_work_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, item_type TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS development_work_item_events (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, event_type TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_subscriptions (id TEXT PRIMARY KEY, professor_id TEXT, group_id TEXT, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS development_work_item_claims (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, subscription_id TEXT NOT NULL, claim_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, lease_until TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_repositories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, provider TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_environments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, environment_kind));
  CREATE TABLE IF NOT EXISTS mao_action_definitions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mao_action_runs (id TEXT PRIMARY KEY, definition_id TEXT NOT NULL, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS expert_meetings (id TEXT PRIMARY KEY, project_id TEXT, work_item_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS expert_meeting_forks (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, professor_id TEXT NOT NULL, fork_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS professor_agents_scope ON professor_agents(scope, project_id, status);
  CREATE INDEX IF NOT EXISTS professor_runs_owner ON professor_runs(professor_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS development_work_items_project ON development_work_items(project_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS development_claims_item ON development_work_item_claims(work_item_id, status, lease_until);
  CREATE INDEX IF NOT EXISTS project_repositories_project ON project_repositories(project_id, purpose, status);
  CREATE INDEX IF NOT EXISTS mao_action_runs_project ON mao_action_runs(project_id, environment_kind, status, updated_at);
  CREATE INDEX IF NOT EXISTS expert_meetings_work_item ON expert_meetings(work_item_id, status);
`;

type Row = { id: string; payload: string; revision?: number; status?: string; created_at?: string; updated_at?: string; [key: string]: unknown };
const encode = (value: unknown) => JSON.stringify(value ?? {});
const decode = <T>(value: string): T => JSON.parse(value) as T;
const now = () => new Date().toISOString();
const tables = new Set([
  "professor_agents", "professor_groups", "professor_grants", "professor_prompt_revisions", "professor_runs", "professor_messages",
  "professor_skills", "professor_skill_bindings", "development_work_items", "development_work_item_events", "professor_subscriptions",
  "development_work_item_claims", "project_repositories", "project_environments", "mao_action_definitions", "mao_action_runs",
  "expert_meetings", "expert_meeting_forks",
]);
function tableName(table: string) { if (!tables.has(table)) throw new Error("PROFESSOR_DEVELOPMENT_TABLE_INVALID"); return table; }

export type PersistedEntity = { id: string; status?: string; revision?: number; payload: Record<string, unknown>; createdAt?: string; updatedAt?: string };

export class ProfessorDevelopmentRepository {
  constructor(private readonly db: StateDatabase | AsyncStateDatabase) {}
  private asyncOrValue<T>(value: T | Promise<T>): Promise<T> { return value instanceof Promise ? value : value; }
  async save(table: string, input: PersistedEntity, extra: Record<string, unknown> = {}): Promise<PersistedEntity> {
    const name = tableName(table); const at = input.updatedAt ?? now(); const created = input.createdAt ?? at;
    const row = { id: input.id, status: input.status ?? "active", revision: input.revision ?? 1, payload: encode(input.payload), created_at: created, updated_at: at, ...extra };
    const columns = Object.keys(row); const values = columns.map(key => row[key as keyof typeof row]);
    const placeholders = columns.map(() => "?").join(",");
    const updates = columns.filter(key => key !== "id" && key !== "created_at").map(key => `${key}=excluded.${key}`).join(",");
    const sql = `INSERT INTO ${name} (${columns.join(",")}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`;
    await this.asyncOrValue(this.db.query(sql).run(...values) as any);
    return input;
  }
  async get<T extends Record<string, unknown> = Record<string, unknown>>(table: string, id: string): Promise<(PersistedEntity & T) | undefined> {
    const name = tableName(table); const row = await this.asyncOrValue(this.db.query<Row>(`SELECT * FROM ${name} WHERE id=?`).get(id) as any);
    if (!row) return undefined;
    return { id: row.id, status: row.status, revision: row.revision, payload: decode<T>(row.payload), createdAt: row.created_at, updatedAt: row.updated_at } as PersistedEntity & T;
  }
  async list<T extends Record<string, unknown> = Record<string, unknown>>(table: string, where = "1=1", params: readonly unknown[] = []): Promise<Array<PersistedEntity & T>> {
    const name = tableName(table); const rows = await this.asyncOrValue(this.db.query<Row>(`SELECT * FROM ${name} WHERE ${where} ORDER BY updated_at DESC,id DESC`).all(...params) as any);
    return rows.map(row => ({ id: row.id, status: row.status, revision: row.revision, payload: decode<T>(row.payload), createdAt: row.created_at, updatedAt: row.updated_at })) as Array<PersistedEntity & T>;
  }
  async remove(table: string, id: string): Promise<boolean> { const name = tableName(table); const result = await this.asyncOrValue(this.db.query(`DELETE FROM ${name} WHERE id=?`).run(id) as any); return Number(result.changes ?? 0) > 0; }
  async saveProfessorAgent(entity: PersistedEntity) { return this.save("professor_agents", entity, { scope: String(entity.payload.scope ?? "platform"), project_id: entity.payload.projectId ?? null }); }
  async saveProfessorGrant(entity: PersistedEntity) { return this.save("professor_grants", entity, { professor_id: String(entity.payload.professorId ?? "") }); }
  async saveProfessorRun(entity: PersistedEntity) { return this.save("professor_runs", entity, { professor_id: String(entity.payload.professorId ?? "") }); }
  async saveProfessorMessage(entity: PersistedEntity) {
    const at = entity.updatedAt ?? now(); const created = entity.createdAt ?? at;
    await this.asyncOrValue(this.db.query(`INSERT INTO professor_messages(id,sender_id,recipient_id,status,payload,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET sender_id=excluded.sender_id,recipient_id=excluded.recipient_id,status=excluded.status,payload=excluded.payload,updated_at=excluded.updated_at`)
      .run(entity.id, String(entity.payload.senderId ?? ""), String(entity.payload.recipientId ?? ""), entity.status ?? "active", encode(entity.payload), created, at) as any);
    return entity;
  }
  async saveProfessorSkill(entity: PersistedEntity) { return this.save("professor_skills", entity, { scope: String(entity.payload.scope ?? "personal"), owner_id: entity.payload.ownerProfessorId ?? null }); }
  async saveWorkItem(entity: PersistedEntity) { return this.save("development_work_items", entity, { project_id: String(entity.payload.projectId ?? ""), parent_id: entity.payload.parentId ?? null, item_type: String(entity.payload.type ?? "task") }); }
  async saveRepository(entity: PersistedEntity) { return this.save("project_repositories", entity, { project_id: String(entity.payload.projectId ?? ""), provider: String(entity.payload.provider ?? ""), purpose: String(entity.payload.purpose ?? "other") }); }
  async saveEnvironment(entity: PersistedEntity) { return this.save("project_environments", entity, { project_id: String(entity.payload.projectId ?? ""), environment_kind: String(entity.payload.kind ?? "development") }); }
  async saveActionDefinition(entity: PersistedEntity) { return this.save("mao_action_definitions", entity, { project_id: String(entity.payload.projectId ?? ""), environment_kind: String(entity.payload.environment ?? "development") }); }
  async saveActionRun(entity: PersistedEntity) { return this.save("mao_action_runs", entity, { project_id: String(entity.payload.projectId ?? ""), definition_id: String(entity.payload.definitionId ?? ""), environment_kind: String(entity.payload.environment ?? "development") }); }
  async saveExpertMeeting(entity: PersistedEntity) { return this.save("expert_meetings", entity, { project_id: entity.payload.projectId ?? null, work_item_id: entity.payload.workItemId ?? null }); }
}

export function professorDevelopmentRepository(db: StateDatabase | AsyncStateDatabase) { return new ProfessorDevelopmentRepository(db); }
