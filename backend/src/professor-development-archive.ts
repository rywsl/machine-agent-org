import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { canonicalBytes, digestBytes } from "./legacy/foundation";

export const PROFESSOR_DEVELOPMENT_ARCHIVE_SCHEMA = "mao.professor-development/2" as const;
export const PROFESSOR_DEVELOPMENT_ARCHIVE_LEGACY_SCHEMA = "mao.professor-development/1" as const;

type Json = Record<string, unknown>;
type ArchiveRow = { table: string; columns: Record<string, unknown> };
export type ProfessorDevelopmentArchive = {
  schema: typeof PROFESSOR_DEVELOPMENT_ARCHIVE_SCHEMA;
  exportedAt: string;
  projectIds: string[];
  rows: ArchiveRow[];
  requiredCredentialRebinds: string[];
  digest: string;
};

const tables = [
  "professor_agents", "professor_groups", "professor_grants", "professor_prompt_revisions", "professor_runs", "professor_run_events", "professor_messages",
  "professor_skills", "professor_skill_versions", "professor_skill_trash", "professor_skill_reviews", "professor_skill_dependencies", "professor_skill_bindings", "professor_tool_bindings", "development_work_items", "development_work_item_events", "professor_subscriptions",
  "development_work_item_claims", "project_repositories", "project_repository_auth", "project_environments", "mao_action_definitions", "mao_action_runs", "mao_action_events", "expert_meetings", "expert_meeting_forks", "expert_meeting_messages", "expert_meeting_decision_receipts",
  "operator_skill_versions", "operator_skill_heads", "operator_skill_attempts", "operator_skill_publications", "operator_skill_promotion_proofs",
  "professor_audit_events", "professor_development_outbox", "professor_run_claims", "development_subscription_deliveries", "git_provider_sessions", "mao_action_receipts",
  "operator_perception_structures", "operator_script_bindings", "human_action_blockers", "professor_archive_rebind_tasks",
  "review_comments", "review_comment_revisions", "review_cycles", "review_records", "review_rework_tasks", "human_review_blockers", "review_receipts", "human_locks", "human_lock_receipts", "human_lock_action_requests",
  "ssh_servers", "ssh_machines", "ssh_machine_skills", "ssh_transfers", "ssh_call_receipts",
  "qa_task_publications", "qa_reviewer_snapshots", "qa_questions", "qa_acceptances", "qa_verification_receipts",
  "research_tasks", "research_sources", "research_evidence", "research_reports", "research_receipts", "research_delegations", "research_browser_receipts", "research_fetch_receipts",
  "factory_sandboxes", "factory_production_units", "factory_production_lines", "factory_experiments", "factory_production_candidates", "factory_receipts", "factory_emergency_states",
  "production_candidates", "candidate_approvals", "production_publications_pipeline", "production_emergency_actions",
] as const;
const secretKey = /(secret|token|password|private[_-]?key|authorization|cookie|credential|vault)/i;

function sanitize(value: unknown, rebinds: Set<string>, path = ""): unknown {
  if (Array.isArray(value)) return value.map((item, index) => sanitize(item, rebinds, `${path}[${index}]`));
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && (value.startsWith("vault://") || value.startsWith("secret://"))) {
      rebinds.add(path || "payload");
      return "[REDACTED_CREDENTIAL_REF]";
    }
    return value;
  }
  const result: Json = {};
  for (const [key, item] of Object.entries(value)) {
    const child = path ? `${path}.${key}` : key;
    if (secretKey.test(key)) {
      rebinds.add(child);
      result[key] = "[REDACTED_CREDENTIAL]";
    } else result[key] = sanitize(item, rebinds, child);
  }
  return result;
}

function parsePayload(value: unknown): Json {
  if (typeof value !== "string") return {};
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Json : {}; }
  catch { return {}; }
}

function related(row: Record<string, unknown>, projects: Set<string>, table?: string): boolean {
  if (typeof row.project_id === "string") return projects.has(row.project_id);
  const payload = parsePayload(row.payload);
  const project = payload.projectId ?? payload.project_id;
  if (typeof project === "string") return projects.has(project);
  // Shared platform catalog rows are not part of a project archive. Keep
  // credential/auth rows without a project reference so their rebind markers
  // remain available during restore.
  const id = String(row.id ?? "");
  const platformCatalog = payload.builtin === true || payload.sourceKind === "builtin"
    || (table === "professor_agents" && id.startsWith("professor."))
    || (table === "professor_groups" && id.startsWith("professor-group."))
    || (table === "professor_grants" && id.startsWith("grant:professor."))
    || (table === "professor_prompt_revisions" && id.startsWith("prompt:professor."))
    || (table === "professor_skill_bindings" && String(payload.professorId ?? "").startsWith("professor."))
    || (table === "professor_skill_versions" && String(payload.skillId ?? "").startsWith("mao.skill."))
    || (table === "professor_tool_bindings" && String(payload.professorId ?? "").startsWith("professor."))
    || (table === "professor_subscriptions" && id.startsWith("subscription:qa:"))
    || (table === "professor_audit_events" && (id.startsWith("audit:prompt:") || payload.action === "professor.prompt.seed"));
  return !platformCatalog;
}

/** Captures only Professor/development metadata. Secret-shaped fields become rebind markers. */
export async function captureProfessorDevelopmentArchive(
  db: AsyncStateDatabase,
  projectIds: readonly string[],
  exportedAt: string,
): Promise<ProfessorDevelopmentArchive | undefined> {
  const projects = new Set(projectIds);
  const rebinds = new Set<string>();
  const rows: ArchiveRow[] = [];
  for (const table of tables) {
    const safeTable = table;
    let result: Record<string, unknown>[];
    try {
      result = await db.query<Record<string, unknown>>(`SELECT * FROM ${safeTable}`).all();
    } catch {
      // Professor/development tables are additive. A backup made before the
      // migration must remain exportable and simply omit unavailable tables.
      continue;
    }
    for (const raw of result) {
      if (!related(raw, projects, table)) continue;
      const columns: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === "payload") columns[key] = JSON.stringify(sanitize(parsePayload(value), rebinds, `${safeTable}.${String(raw.id ?? "")}.payload`));
        else if ((secretKey.test(key) && value !== null && value !== undefined && value !== "") || (typeof value === "string" && (value.startsWith("vault://") || value.startsWith("secret://")))) { rebinds.add(`${safeTable}.${String(raw.id ?? "")}.${key}`); columns[key] = null; }
        else columns[key] = value;
      }
      rows.push({ table, columns });
    }
  }
  if (!rows.length) return undefined;
  const base = { schema: PROFESSOR_DEVELOPMENT_ARCHIVE_SCHEMA, exportedAt, projectIds: [...projectIds].sort(), rows, requiredCredentialRebinds: [...rebinds].sort() };
  return { ...base, digest: digestBytes(canonicalBytes(base)) };
}

/** Synchronous counterpart used by the legacy SQLite portability path. */
export function captureProfessorDevelopmentArchiveSync(
  db: StateDatabase,
  projectIds: readonly string[],
  exportedAt: string,
): ProfessorDevelopmentArchive | undefined {
  const projects = new Set(projectIds);
  const rebinds = new Set<string>();
  const rows: ArchiveRow[] = [];
  for (const table of tables) {
    const safeTable = table;
    let result: Record<string, unknown>[];
    try { result = db.query<Record<string, unknown>>(`SELECT * FROM ${safeTable}`).all(); }
    catch { continue; }
    for (const raw of result) {
      if (!related(raw, projects, table)) continue;
      const columns: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === "payload") columns[key] = JSON.stringify(sanitize(parsePayload(value), rebinds, `${safeTable}.${String(raw.id ?? "")}.payload`));
        else if ((secretKey.test(key) && value !== null && value !== undefined && value !== "") || (typeof value === "string" && (value.startsWith("vault://") || value.startsWith("secret://")))) { rebinds.add(`${safeTable}.${String(raw.id ?? "")}.${key}`); columns[key] = null; }
        else columns[key] = value;
      }
      rows.push({ table, columns });
    }
  }
  if (!rows.length) return undefined;
  const base = { schema: PROFESSOR_DEVELOPMENT_ARCHIVE_SCHEMA, exportedAt, projectIds: [...projectIds].sort(), rows, requiredCredentialRebinds: [...rebinds].sort() };
  return { ...base, digest: digestBytes(canonicalBytes(base)) };
}

function rewrite(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map(item => rewrite(item, ids));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item, ids)]));
}

/** Preserve redacted rows whose credential columns are schema-required. The
 * inert marker keeps metadata restorable until its rebind task is completed. */
function restoreRedactedRequiredColumns(table: string, columns: Record<string, unknown>): void {
  if (table === "ssh_servers" && columns.credential_ref === null) columns.credential_ref = "[REDACTED_CREDENTIAL_REF]";
  if ((table === "ssh_transfers" || table === "ssh_call_receipts") && columns.lease_token === null) columns.lease_token = "[REDACTED_CREDENTIAL]";
}

/** Restores metadata rows without secret values. Existing rows remain authoritative. */
export async function restoreProfessorDevelopmentArchive(
  db: AsyncStateDatabase,
  archive: unknown,
  projectIds: ReadonlyMap<string, string>,
  now: string,
): Promise<{ restored: number; requiredCredentialRebinds: string[]; rebindTasks: Array<{ id: string; path: string; state: string }> }> {
  if (!archive || typeof archive !== "object" || Array.isArray(archive)) return { restored: 0, requiredCredentialRebinds: [], rebindTasks: [] };
  const input = archive as Partial<ProfessorDevelopmentArchive>;
  if ((input.schema !== PROFESSOR_DEVELOPMENT_ARCHIVE_SCHEMA && input.schema !== PROFESSOR_DEVELOPMENT_ARCHIVE_LEGACY_SCHEMA) || !Array.isArray(input.rows)) throw new Error("invalid Professor development archive");
  const expected = digestBytes(canonicalBytes({ schema: input.schema, exportedAt: input.exportedAt, projectIds: input.projectIds, rows: input.rows, requiredCredentialRebinds: input.requiredCredentialRebinds }));
  if (input.digest !== expected) throw new Error("Professor development archive digest mismatch");
  const allowed = new Set(tables);
  let restored = 0;
  for (const row of input.rows) {
    if (!row || typeof row !== "object" || !allowed.has(row.table as typeof tables[number]) || !row.columns || typeof row.columns !== "object") continue;
    const columns = { ...(row.columns as Record<string, unknown>) };
    if (row.table === "professor_runs" || row.table === "mao_action_runs") {
      const originalStatus = String(columns.status ?? "unknown");
      columns.status = "cancelled";
      const payload = parsePayload(columns.payload);
      columns.payload = JSON.stringify({ ...payload, status: "cancelled", archiveRestore: { originalStatus, restoredAt: now, replayed: false }, error: "ARCHIVE_RUN_NOT_REPLAYED" });
    }
    if (row.table === "review_rework_tasks" && ["assigned", "in_progress", "submitted"].includes(String(columns.status ?? ""))) {
      const originalStatus = String(columns.status);
      columns.status = "blocked";
      const payload = parsePayload(columns.payload);
      columns.payload = JSON.stringify({ ...payload, status: "blocked", archiveRestore: { originalStatus, restoredAt: now, replayed: false }, error: "ARCHIVE_REWORK_NOT_REPLAYED" });
    }
    if (typeof columns.project_id === "string") columns.project_id = projectIds.get(columns.project_id) ?? columns.project_id;
    if (typeof columns.payload === "string") {
      const payload = rewrite(parsePayload(columns.payload), projectIds);
      columns.payload = JSON.stringify(payload);
    }
    restoreRedactedRequiredColumns(row.table, columns);
    const names = Object.keys(columns).filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
    if (!names.length) continue;
    const placeholders = names.map(() => "?").join(",");
    const values = names.map(name => columns[name]);
    const safeTable = row.table;
    try {
      await db.query(`INSERT OR IGNORE INTO ${safeTable} (${names.join(",")}) VALUES (${placeholders})`).run(...values);
      restored += 1;
    } catch {
      // Older installations may not have every optional table. The additive
      // migration normally creates them, but restore remains best-effort per row.
    }
  }
  const requiredCredentialRebinds = Array.isArray(input.requiredCredentialRebinds) ? input.requiredCredentialRebinds.filter(item => typeof item === "string") : [];
  const rebindTasks: Array<{ id: string; path: string; state: string }> = [];
  for (const path of requiredCredentialRebinds) {
    const id = `rebind-${digestBytes(canonicalBytes({ path, projectIds: [...projectIds.entries()] })).slice(-24)}`;
    const task = { id, path, state: "pending" } as const;
    try {
      await db.query("INSERT OR IGNORE INTO professor_archive_rebind_tasks(id,project_id,archive_path,resource_kind,state,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, projectIds.get(input.projectIds?.[0] ?? "") ?? null, path, "credential", "pending", JSON.stringify({ schema: input.schema, path }), now, now);
    } catch { /* additive migration may be absent on an old target */ }
    rebindTasks.push(task);
  }
  return { restored, requiredCredentialRebinds, rebindTasks };
}

/** Synchronous counterpart used by the legacy SQLite portability path. */
export function restoreProfessorDevelopmentArchiveSync(
  db: StateDatabase,
  archive: unknown,
  projectIds: ReadonlyMap<string, string>,
): { restored: number; requiredCredentialRebinds: string[]; rebindTasks: Array<{ id: string; path: string; state: string }> } {
  if (!archive || typeof archive !== "object" || Array.isArray(archive)) return { restored: 0, requiredCredentialRebinds: [], rebindTasks: [] };
  const input = archive as Partial<ProfessorDevelopmentArchive>;
  if ((input.schema !== PROFESSOR_DEVELOPMENT_ARCHIVE_SCHEMA && input.schema !== PROFESSOR_DEVELOPMENT_ARCHIVE_LEGACY_SCHEMA) || !Array.isArray(input.rows)) throw new Error("invalid Professor development archive");
  const expected = digestBytes(canonicalBytes({ schema: input.schema, exportedAt: input.exportedAt, projectIds: input.projectIds, rows: input.rows, requiredCredentialRebinds: input.requiredCredentialRebinds }));
  if (input.digest !== expected) throw new Error("Professor development archive digest mismatch");
  const allowed = new Set(tables);
  let restored = 0;
  for (const row of input.rows) {
    if (!row || typeof row !== "object" || !allowed.has(row.table as typeof tables[number]) || !row.columns || typeof row.columns !== "object") continue;
    const columns = { ...(row.columns as Record<string, unknown>) };
    if (row.table === "professor_runs" || row.table === "mao_action_runs") {
      const originalStatus = String(columns.status ?? "unknown");
      columns.status = "cancelled";
      const payload = parsePayload(columns.payload);
      columns.payload = JSON.stringify({ ...payload, status: "cancelled", archiveRestore: { originalStatus, restoredAt: input.exportedAt, replayed: false }, error: "ARCHIVE_RUN_NOT_REPLAYED" });
    }
    if (row.table === "review_rework_tasks" && ["assigned", "in_progress", "submitted"].includes(String(columns.status ?? ""))) {
      const originalStatus = String(columns.status);
      columns.status = "blocked";
      const payload = parsePayload(columns.payload);
      columns.payload = JSON.stringify({ ...payload, status: "blocked", archiveRestore: { originalStatus, restoredAt: input.exportedAt, replayed: false }, error: "ARCHIVE_REWORK_NOT_REPLAYED" });
    }
    if (typeof columns.project_id === "string") columns.project_id = projectIds.get(columns.project_id) ?? columns.project_id;
    if (typeof columns.payload === "string") columns.payload = JSON.stringify(rewrite(parsePayload(columns.payload), projectIds));
    restoreRedactedRequiredColumns(row.table, columns);
    const names = Object.keys(columns).filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
    if (!names.length) continue;
    const safeTable = row.table;
    try {
      db.query(`INSERT OR IGNORE INTO ${safeTable} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...names.map(name => columns[name]));
      restored += 1;
    } catch {
      // Optional Professor tables may not exist on an older installation.
    }
  }
  const requiredCredentialRebinds = Array.isArray(input.requiredCredentialRebinds) ? input.requiredCredentialRebinds.filter(item => typeof item === "string") : [];
  const rebindTasks: Array<{ id: string; path: string; state: string }> = [];
  for (const path of requiredCredentialRebinds) {
    const id = `rebind-${digestBytes(canonicalBytes({ path, projectIds: [...projectIds.entries()] })).slice(-24)}`;
    try {
      db.query("INSERT OR IGNORE INTO professor_archive_rebind_tasks(id,project_id,archive_path,resource_kind,state,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, projectIds.get(input.projectIds?.[0] ?? "") ?? null, path, "credential", "pending", JSON.stringify({ schema: input.schema, path }), input.exportedAt, input.exportedAt);
    } catch { /* additive migration may be absent on an old target */ }
    rebindTasks.push({ id, path, state: "pending" });
  }
  return { restored, requiredCredentialRebinds, rebindTasks };
}
