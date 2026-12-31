import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";

/** Additive persistence schema for Professor and development orchestration. */
export const professorDevelopmentSchema = `
  CREATE TABLE IF NOT EXISTS professor_agents (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_groups (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_grants (id TEXT PRIMARY KEY, professor_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_prompt_revisions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, revision INTEGER NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_runs (id TEXT PRIMARY KEY, professor_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_run_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_messages (id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skills (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_skill_bindings (professor_id TEXT NOT NULL, skill_id TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (professor_id, skill_id));
  CREATE TABLE IF NOT EXISTS development_work_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, item_type TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS development_work_item_events (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, event_type TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS professor_subscriptions (id TEXT PRIMARY KEY, professor_id TEXT, group_id TEXT, project_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS development_work_item_claims (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, subscription_id TEXT NOT NULL, claim_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, lease_until TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_repositories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, provider TEXT NOT NULL, purpose TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_repository_auth (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL UNIQUE, auth_kind TEXT NOT NULL, status TEXT NOT NULL, state_hash TEXT, cookie_hash TEXT, verifier_ref TEXT, vault_ref TEXT, expires_at INTEGER, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_environments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, environment_kind));
  CREATE TABLE IF NOT EXISTS mao_action_definitions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mao_action_runs (id TEXT PRIMARY KEY, definition_id TEXT NOT NULL, project_id TEXT NOT NULL, environment_kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mao_action_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS expert_meetings (id TEXT PRIMARY KEY, project_id TEXT, work_item_id TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS expert_meeting_forks (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, professor_id TEXT NOT NULL, fork_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS professor_agents_scope ON professor_agents(scope, project_id, status);
  CREATE INDEX IF NOT EXISTS professor_runs_owner ON professor_runs(professor_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS professor_run_events_run ON professor_run_events(run_id, created_at, id);
  CREATE INDEX IF NOT EXISTS development_work_items_project ON development_work_items(project_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS development_claims_item ON development_work_item_claims(work_item_id, status, lease_until);
  CREATE INDEX IF NOT EXISTS project_repositories_project ON project_repositories(project_id, purpose, status);
  CREATE INDEX IF NOT EXISTS mao_action_runs_project ON mao_action_runs(project_id, environment_kind, status, updated_at);
  CREATE INDEX IF NOT EXISTS mao_action_events_run ON mao_action_events(run_id, created_at, id);
  CREATE INDEX IF NOT EXISTS expert_meetings_work_item ON expert_meetings(work_item_id, status);
`;

type Row = { id?: string; payload: string; revision?: number; status?: string; created_at?: string; updated_at?: string; [key: string]: unknown };
const encode = (value: unknown) => JSON.stringify(value ?? {});
const decode = <T>(value: string): T => JSON.parse(value) as T;
const defaultClock = new SystemClock();

const tableConfigs = {
  professor_agents: { columns: ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_groups: { columns: ["id", "scope", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_grants: { columns: ["id", "professor_id", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_prompt_revisions: { columns: ["id", "scope", "scope_id", "revision", "digest", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_runs: { columns: ["id", "professor_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_run_events: { columns: ["id", "run_id", "event_type", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  professor_messages: { columns: ["id", "sender_id", "recipient_id", "status", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skills: { columns: ["id", "scope", "owner_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  professor_skill_bindings: { columns: ["professor_id", "skill_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["professor_id", "skill_id"], sort: "updated_at" },
  development_work_items: { columns: ["id", "project_id", "parent_id", "item_type", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  development_work_item_events: { columns: ["id", "work_item_id", "event_type", "revision", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  professor_subscriptions: { columns: ["id", "professor_id", "group_id", "project_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  development_work_item_claims: { columns: ["id", "work_item_id", "subscription_id", "claim_key", "status", "lease_until", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  project_repositories: { columns: ["id", "project_id", "provider", "purpose", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  project_repository_auth: { columns: ["id", "repository_id", "auth_kind", "status", "state_hash", "cookie_hash", "verifier_ref", "vault_ref", "expires_at", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  project_environments: { columns: ["id", "project_id", "environment_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  mao_action_definitions: { columns: ["id", "project_id", "environment_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  mao_action_runs: { columns: ["id", "definition_id", "project_id", "environment_kind", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  mao_action_events: { columns: ["id", "run_id", "event_type", "payload", "created_at"], keys: ["id"], sort: "created_at" },
  expert_meetings: { columns: ["id", "project_id", "work_item_id", "status", "revision", "payload", "created_at", "updated_at"], keys: ["id"], sort: "updated_at" },
  expert_meeting_forks: { columns: ["id", "meeting_id", "professor_id", "fork_digest", "payload", "created_at"], keys: ["id"], sort: "created_at" },
} as const;
type TableName = keyof typeof tableConfigs;
const tableName = (table: string): TableName => {
  if (!(table in tableConfigs)) throw new Error("PROFESSOR_DEVELOPMENT_TABLE_INVALID");
  return table as TableName;
};

export type PersistedEntity = { id: string; status?: string; revision?: number; payload: Record<string, unknown>; createdAt?: string; updatedAt?: string };
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";
}

export class ProfessorDevelopmentRepository {
  constructor(private readonly db: StateDatabase | AsyncStateDatabase, private readonly options: { clock?: Clock; uuid?: () => string } = {}) {}
  /** Explicitly supports both legacy sync providers and Promise-only providers. */
  private async resolve<T>(value: T | Promise<T>): Promise<T> {
    return isPromiseLike(value) ? await value : value;
  }
  private rowValues(table: TableName, input: PersistedEntity, extra: Record<string, unknown>) {
    const at = input.updatedAt ?? (this.options.clock ?? defaultClock).now().toISOString();
    const created = input.createdAt ?? at;
    const row: Record<string, unknown> = {
      id: input.id,
      status: input.status ?? "active",
      revision: input.revision ?? 1,
      payload: encode(input.payload),
      created_at: created,
      updated_at: at,
      ...extra,
    };
    const config = tableConfigs[table];
    const missing = config.columns.filter(column => row[column] === undefined && !["status", "revision", "updated_at"].includes(column));
    if (missing.length) throw new Error(`PROFESSOR_DEVELOPMENT_FIELD_REQUIRED:${table}:${missing.join(",")}`);
    return { config, row };
  }
  async save(table: string, input: PersistedEntity, extra: Record<string, unknown> = {}): Promise<PersistedEntity> {
    const safeTable = tableName(table); const { config, row } = this.rowValues(safeTable, input, extra);
    const columns = config.columns;
    const placeholders = columns.map(() => "?").join(",");
    const keyColumns = config.keys as readonly string[];
    const updates = columns.filter(column => !keyColumns.includes(column) && column !== "created_at").map(column => `${column}=excluded.${column}`).join(",");
    const conflict = config.keys.join(",");
    const sql = `INSERT INTO ${safeTable} (${columns.join(",")}) VALUES (${placeholders}) ON CONFLICT(${conflict}) DO UPDATE SET ${updates}`;
    await this.resolve(this.db.query(sql).run(...columns.map(column => row[column])) as any);
    return input;
  }
  private mapRow<T extends Record<string, unknown>>(row: Row): PersistedEntity & T {
    return { id: row.id ?? "", status: row.status, revision: row.revision, payload: decode<T>(row.payload), createdAt: row.created_at, updatedAt: row.updated_at } as PersistedEntity & T;
  }
  async get<T extends Record<string, unknown> = Record<string, unknown>>(table: string, id: string): Promise<(PersistedEntity & T) | undefined> {
    const safeTable = tableName(table); const config = tableConfigs[safeTable];
    if (config.keys.length !== 1) throw new Error(`PROFESSOR_DEVELOPMENT_COMPOSITE_KEY_REQUIRED:${safeTable}`);
    const safeColumn = identifier(config.keys[0]);
    const row = await this.resolve(this.db.query<Row>(`SELECT * FROM ${safeTable} WHERE ${safeColumn}=?`).get(id) as any);
    return row ? this.mapRow<T>(row) : undefined;
  }
  async list<T extends Record<string, unknown> = Record<string, unknown>>(table: string, where = "1=1", params: readonly unknown[] = []): Promise<Array<PersistedEntity & T>> {
    const safeTable = tableName(table); const config = tableConfigs[safeTable];
    const safeSort = identifier(config.sort);
    const safeKeys = config.keys.map(key => `${identifier(key)} DESC`).join(",");
    const rows = await this.resolve(this.db.query<Row>(`SELECT * FROM ${safeTable} WHERE ${where} ORDER BY ${safeSort} DESC,${safeKeys}`).all(...params) as any) as Row[];
    return rows.map(row => this.mapRow<T>(row));
  }
  async remove(table: string, id: string): Promise<boolean> {
    const safeTable = tableName(table); const config = tableConfigs[safeTable];
    if (config.keys.length !== 1) throw new Error(`PROFESSOR_DEVELOPMENT_COMPOSITE_KEY_REQUIRED:${safeTable}`);
    const safeColumn = identifier(config.keys[0]);
    const result = await this.resolve(this.db.query(`DELETE FROM ${safeTable} WHERE ${safeColumn}=?`).run(id) as any);
    return Number(result?.changes ?? 0) > 0;
  }
  async saveProfessorAgent(entity: PersistedEntity) { return this.save("professor_agents", entity, { scope: String(entity.payload.scope ?? "platform"), project_id: entity.payload.projectId ?? null }); }
  async saveProfessorGroup(entity: PersistedEntity) { return this.save("professor_groups", entity, { scope: String(entity.payload.scope ?? "platform"), project_id: entity.payload.projectId ?? null }); }
  async saveProfessorGrant(entity: PersistedEntity) { return this.save("professor_grants", entity, { professor_id: String(entity.payload.professorId ?? "") }); }
  async saveProfessorPromptRevision(entity: PersistedEntity) { return this.save("professor_prompt_revisions", entity, { scope: String(entity.payload.scope ?? "global"), scope_id: entity.payload.scopeId ?? null, digest: String(entity.payload.digest ?? "") }); }
  async saveProfessorRun(entity: PersistedEntity) { return this.save("professor_runs", entity, { professor_id: String(entity.payload.professorId ?? "") }); }
  async saveProfessorRunEvent(entity: PersistedEntity) { return this.save("professor_run_events", entity, { run_id: String(entity.payload.runId ?? ""), event_type: String(entity.payload.eventType ?? "") }); }
  async saveProfessorMessage(entity: PersistedEntity) { return this.save("professor_messages", entity, { sender_id: String(entity.payload.senderId ?? ""), recipient_id: String(entity.payload.recipientId ?? "") }); }
  async saveProfessorSkill(entity: PersistedEntity) { return this.save("professor_skills", entity, { scope: String(entity.payload.scope ?? "personal"), owner_id: entity.payload.ownerProfessorId ?? null }); }
  async saveProfessorSkillBinding(entity: PersistedEntity) {
    return this.save("professor_skill_bindings", entity, { professor_id: String(entity.payload.professorId ?? ""), skill_id: String(entity.payload.skillId ?? "") });
  }
  async saveWorkItem(entity: PersistedEntity) { return this.save("development_work_items", entity, { project_id: String(entity.payload.projectId ?? ""), parent_id: entity.payload.parentId ?? null, item_type: String(entity.payload.type ?? "task") }); }
  async saveWorkItemEvent(entity: PersistedEntity) { return this.save("development_work_item_events", entity, { work_item_id: String(entity.payload.workItemId ?? ""), event_type: String(entity.payload.eventType ?? "") }); }
  async saveSubscription(entity: PersistedEntity) { return this.save("professor_subscriptions", entity, { professor_id: entity.payload.professorId ?? null, group_id: entity.payload.groupId ?? null, project_id: entity.payload.projectId ?? null }); }
  async saveClaim(entity: PersistedEntity) { return this.save("development_work_item_claims", entity, { work_item_id: String(entity.payload.workItemId ?? ""), subscription_id: String(entity.payload.subscriptionId ?? ""), claim_key: String(entity.payload.claimKey ?? entity.id), lease_until: entity.payload.leaseUntil ?? null }); }
  async saveRepository(entity: PersistedEntity) { return this.save("project_repositories", entity, { project_id: String(entity.payload.projectId ?? ""), provider: String(entity.payload.provider ?? ""), purpose: String(entity.payload.purpose ?? "other") }); }
  async saveRepositoryAuth(entity: PersistedEntity) { return this.save("project_repository_auth", entity, { repository_id: String(entity.payload.repositoryId ?? ""), auth_kind: String(entity.payload.authKind ?? "token"), state_hash: entity.payload.stateHash ?? null, cookie_hash: entity.payload.cookieHash ?? null, verifier_ref: entity.payload.verifierRef ?? null, vault_ref: entity.payload.vaultRef ?? null, expires_at: entity.payload.expiresAt ?? null }); }
  async saveEnvironment(entity: PersistedEntity) { return this.save("project_environments", entity, { project_id: String(entity.payload.projectId ?? ""), environment_kind: String(entity.payload.kind ?? "development") }); }
  async saveActionDefinition(entity: PersistedEntity) { return this.save("mao_action_definitions", entity, { project_id: String(entity.payload.projectId ?? ""), environment_kind: String(entity.payload.environment ?? "development") }); }
  async saveActionRun(entity: PersistedEntity) { return this.save("mao_action_runs", entity, { project_id: String(entity.payload.projectId ?? ""), definition_id: String(entity.payload.definitionId ?? ""), environment_kind: String(entity.payload.environment ?? "development") }); }
  async saveActionEvent(entity: PersistedEntity) { return this.save("mao_action_events", entity, { run_id: String(entity.payload.runId ?? ""), event_type: String(entity.payload.eventType ?? "") }); }
  async saveExpertMeeting(entity: PersistedEntity) { return this.save("expert_meetings", entity, { project_id: entity.payload.projectId ?? null, work_item_id: entity.payload.workItemId ?? null }); }
  async saveExpertMeetingFork(entity: PersistedEntity) { return this.save("expert_meeting_forks", entity, { meeting_id: String(entity.payload.meetingId ?? ""), professor_id: String(entity.payload.professorId ?? ""), fork_digest: String(entity.payload.forkDigest ?? "") }); }
}

function identifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("PROFESSOR_DEVELOPMENT_IDENTIFIER_INVALID");
  return value;
}

export function professorDevelopmentRepository(db: StateDatabase | AsyncStateDatabase, options: { clock?: Clock; uuid?: () => string } = {}) {
  return new ProfessorDevelopmentRepository(db, { clock: options.clock ?? defaultClock, uuid: options.uuid ?? randomUuid });
}

