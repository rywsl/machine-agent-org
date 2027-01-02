import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { sanitizeDelegationBody } from "./delegation-service";
import { performanceRecordDigest } from "./performance-store";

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

const delegationTables = [
  "delegations", "delegation_bodies", "delegation_replies", "delegation_relations",
  "delegation_context_snapshots", "delegation_evidence_refs", "delegation_receipts",
] as const;
const delegationTableNames = new Set<string>(delegationTables);
const projectIndexedTables = new Set<string>([...delegationTables, "performance_records", "learning_records", "creative_advisories", "ideas", "idea_revisions", "idea_receipts", "diagnostic_envelopes", "adversarial_reviews", "foreman_scheduling_snapshots"]);
const tables = [
  "professor_agents", "professor_groups", "professor_grants", "professor_prompt_revisions", "professor_runs", "professor_run_events", "professor_messages",
  ...delegationTables,
  "performance_records", "learning_records", "creative_advisories", "ideas", "idea_revisions", "idea_receipts", "diagnostic_envelopes", "adversarial_reviews", "foreman_scheduling_snapshots",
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
  const performance = path.startsWith("performance_records.");
  const learning = path.startsWith("learning_records.");
  const idea = path.startsWith("ideas.") || path.startsWith("idea_revisions.") || path.startsWith("idea_receipts.") || path.startsWith("creative_advisories.");
  if (Array.isArray(value)) return value.map((item, index) => sanitize(item, rebinds, `${path}[${index}]`));
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && (value.startsWith("vault://") || value.startsWith("secret://"))) {
      rebinds.add(path || "payload");
      return "[REDACTED_CREDENTIAL_REF]";
    }
    // An older import or the run's source copy may predate write-time
    // screening. Use the same rules so already-safe bodies retain their hash.
    if (typeof value === "string" && (performance || learning || idea || delegationTableNames.has(path.split(".", 1)[0]!) ||
        /^professor_runs\.[^.]+\.payload\.(?:task|output|input|artifacts|error)\b/.test(path))) {
      const sanitized = sanitizeDelegationBody(performance || learning || idea ?
        value.replace(/\b(?:secret:\/\/|Basic\s+(?=[A-Za-z0-9+/]{12}))[^\s"']+/gi, "[redacted]") : value);
      if (value !== sanitized || value.includes("[redacted]")) rebinds.add(path);
      return sanitized;
    }
    return value;
  }
  const result: Json = {};
  for (const [key, item] of Object.entries(value)) {
    const child = path ? `${path}.${key}` : key;
    const usageMetric = performance && typeof item === "number" && /^(?:(?:input|output|cached|total|prompt|completion)?tokens|token(?:count|cost|spersecond))$/i.test(key);
    if (!usageMetric && (secretKey.test(key) || (performance && /^(?:api[_-]?key|passphrase|ssh[_-]?key|access[_-]?key)$/i.test(key)))) {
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

function related(row: Record<string, unknown>, projects: Set<string>, table: string, runIds: Set<string>): boolean {
  if (table === "learning_records") {
    const record = parsePayload(row.payload);
    return typeof row.project_id === "string" && projects.has(row.project_id) && record.projectId === row.project_id && record.id === row.id;
  }
  if (table === "ideas") {
    const record = parsePayload(row.payload);
    return typeof row.project_id === "string" && projects.has(row.project_id) && record.projectId === row.project_id && record.id === row.id
      && record.revision === Number(row.revision) && record.digest === row.digest;
  }
  if (table === "idea_revisions") {
    const record = parsePayload(row.payload);
    return typeof row.project_id === "string" && projects.has(row.project_id) && record.projectId === row.project_id
      && record.id === row.idea_id && record.revision === Number(row.idea_revision) && record.digest === row.digest;
  }
  if (table === "idea_receipts") {
    const record = parsePayload(row.payload);
    return typeof row.project_id === "string" && projects.has(row.project_id) && record.projectId === row.project_id && record.ideaId === row.idea_id;
  }
  if (table === "performance_records") {
    const record = parsePayload(row.payload);
    return typeof row.project_id === "string" && projects.has(row.project_id) && record.projectId === row.project_id
      && record.id === row.id && record.kind === row.kind && record.subjectId === row.subject_id && record.requestId === row.request_id
      && record.revision === Number(row.revision) && record.generation === Number(row.generation) && record.status === row.status
      && record.digest === row.digest && performanceRecordDigest(record) === row.digest;
  }
  // Run events and lease records have no project column. Their owning run
  // must have been selected before exposing its delegation ID or receipt.
  if (table === "professor_run_events" || table === "professor_run_claims") return runIds.has(String(row.run_id));
  if (delegationTableNames.has(table)) {
    return typeof row.project_id === "string" && projects.has(row.project_id) && parsePayload(row.payload).projectId === row.project_id;
  }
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
    || (table === "professor_subscriptions" && (id.startsWith("subscription:qa:") || id.startsWith("subscription:perf:")))
    || (table === "professor_audit_events" && (id.startsWith("audit:prompt:") || payload.action === "professor.prompt.seed"));
  return !platformCatalog;
}

/** Bound the materialized SQLite rows before loading long replies. Preserve
 * the existing rowid scan order for the signed archive, and keep related()
 * as the independent payload scope check. No query text contains user IDs. */
function archiveRead(table: typeof tables[number], dialect: StateDatabase["dialect"], projectIds: readonly string[]) {
  const sql = `SELECT * FROM ${table}`;
  if (!projectIndexedTables.has(table) || (dialect && dialect !== "sqlite")) return { sql, params: [] };
  // Sort integer keys in the subquery. Sorting the full payload in a temp
  // B-tree can be slower than a scan for large Markdown or profiling reports.
  const one = projectIds.length === 1;
  const predicate = one ? "project_id=?" : "project_id IN (SELECT value FROM json_each(?))";
  return { sql: sql + ` WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${predicate}) ORDER BY rowid`,
    params: [one ? projectIds[0] : JSON.stringify(projectIds)] };
}

/** Captures only Professor/development metadata. Secret-shaped fields become rebind markers. */
export async function captureProfessorDevelopmentArchive(
  db: AsyncStateDatabase,
  projectIds: readonly string[],
  exportedAt: string,
): Promise<ProfessorDevelopmentArchive | undefined> {
  const projects = new Set(projectIds);
  const runIds = new Set<string>();
  const rebinds = new Set<string>();
  const rows: ArchiveRow[] = [];
  for (const table of tables) {
    const safeTable = table;
    let result: Record<string, unknown>[];
    try {
      const { sql, params } = archiveRead(safeTable, db.dialect, projectIds);
      result = await db.query<Record<string, unknown>>(sql).all(...params);
    } catch {
      // Professor/development tables are additive. A backup made before the
      // migration must remain exportable and simply omit unavailable tables.
      continue;
    }
    for (const raw of result) {
      if (!related(raw, projects, table, runIds)) continue;
      if (table === "professor_runs") runIds.add(String(raw.id));
      const columns: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === "payload") columns[key] = JSON.stringify(sanitize(parsePayload(value), rebinds, `${safeTable}.${String(raw.id ?? "")}.payload`));
        else if ((secretKey.test(key) && value !== null && value !== undefined && value !== "") || (typeof value === "string" && (value.startsWith("vault://") || value.startsWith("secret://")))) { rebinds.add(`${safeTable}.${String(raw.id ?? "")}.${key}`); columns[key] = null; }
        else columns[key] = value;
      }
      if (table === "performance_records") sealPerformanceArchive(columns);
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
  const runIds = new Set<string>();
  const rebinds = new Set<string>();
  const rows: ArchiveRow[] = [];
  for (const table of tables) {
    const safeTable = table;
    let result: Record<string, unknown>[];
    try {
      const { sql, params } = archiveRead(safeTable, db.dialect, projectIds);
      result = db.query<Record<string, unknown>>(sql).all(...params);
    }
    catch { continue; }
    for (const raw of result) {
      if (!related(raw, projects, table, runIds)) continue;
      if (table === "professor_runs") runIds.add(String(raw.id));
      const columns: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key === "payload") columns[key] = JSON.stringify(sanitize(parsePayload(value), rebinds, `${safeTable}.${String(raw.id ?? "")}.payload`));
        else if ((secretKey.test(key) && value !== null && value !== undefined && value !== "") || (typeof value === "string" && (value.startsWith("vault://") || value.startsWith("secret://")))) { rebinds.add(`${safeTable}.${String(raw.id ?? "")}.${key}`); columns[key] = null; }
        else columns[key] = value;
      }
      if (table === "performance_records") sealPerformanceArchive(columns);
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

/** Redaction changes the payload. Preserve the digest of the source evidence
 * separately and calculate a digest for the portable representation. */
function sealPerformanceArchive(columns: Json) {
  const record = parsePayload(columns.payload);
  if (performanceRecordDigest(record) === record.digest) return;
  record.archiveSourceDigest = record.digest;
  columns.digest = record.digest = performanceRecordDigest(record);
  columns.payload = JSON.stringify(record);
}

/** Check the enclosing scope and the record's own digest before inserting any
 * rows. A valid package checksum alone does not bind the columns to a row. */
function validatePerformanceArchive(input: Partial<ProfessorDevelopmentArchive>) {
  const projects = new Set(input.projectIds ?? []);
  const seen = new Set<string>();
  for (const row of input.rows ?? []) {
    if (row?.table !== "performance_records") continue;
    const columns = row.columns;
    const record = parsePayload(columns?.payload);
    if (!columns || !related(columns, projects, row.table, new Set()) || typeof columns.id !== "string" ||
        seen.has(columns.id) || !Number.isSafeInteger(record.generation) || !Number.isSafeInteger(record.revision) ||
        performanceRecordDigest(sanitize(record, new Set(), "performance_records.payload") as Json) !== record.digest) {
      throw new Error("PERFORMANCE_ARCHIVE_INVALID");
    }
    seen.add(columns.id);
  }
}

// Project remapping must never replace matching strings in benchmark inputs,
// immutable implementation IDs, evidence summaries or output artifacts.
function remapPerformanceScope(value: unknown, ids: ReadonlyMap<string, string>, root = false): unknown {
  if (Array.isArray(value)) return value.map(child => remapPerformanceScope(child, ids));
  if (!value || typeof value !== "object") return value;
  // The original project ID is part of the measurement's provenance and
  // workload digest. Remap its enclosing record, never the sealed evidence.
  const evidence = value as Json;
  if (!root && typeof evidence.digest === "string" && performanceRecordDigest(evidence) === evidence.digest) return evidence;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    /^(?:projectId|project_id|projectIds|project_ids)$/.test(key) ? rewrite(child, ids) : remapPerformanceScope(child, ids)]));
}

function restorePerformanceRecord(columns: Json, ids: ReadonlyMap<string, string>, restoredAt?: string) {
  const original = parsePayload(columns.payload);
  const record = remapPerformanceScope(original, ids, true) as Json;
  const status = String(original.status);
  const kind = String(original.kind);
  const unfinished = ["queued", "running", "claimed", "in_progress", "scheduled", "dispatched", "retrying"].includes(status);
  const uncertain = ["unknown", "unknown_effect", "needs_reconcile"].includes(status);
  const control = ["variant", "implementation", "binding", "compatibility", "activation", "deployment", "policy"].includes(kind);
  if (control || unfinished || uncertain || original.projectId !== record.projectId) {
    record.archiveRestore = {
      originalStatus: status, originalGeneration: original.generation, originalDigest: original.archiveSourceDigest ?? original.digest,
      replayed: false, ...(restoredAt ? { restoredAt } : {}),
    };
  }
  if (control || unfinished || uncertain) {
    record.generation = Number(original.generation) + 1;
    delete record.leaseToken;
    delete record.leaseUntil;
    delete record.leaseUntilMs;
    delete record.claimedBy;
    if (unfinished) {
      record.status = kind === "execution" ? "needs_reconcile" : "cancelled";
      record.error = "ARCHIVE_PERFORMANCE_NOT_REPLAYED";
    }
    if (control) {
      const disable = (value: Json) => {
        value.approvalStatus = value.approvalStatus === "revoked" ? "revoked" : "draft";
        value.available = false;
        value.availability = false;
        value.compatible = false;
        value.health = "unknown";
        value.requiresHostValidation = true;
      };
      disable(record);
      for (const key of ["variant", "implementation", "binding"]) {
        const nested = record[key];
        if (nested && typeof nested === "object" && !Array.isArray(nested)) disable(nested as Json);
      }
      if (!unfinished && !uncertain && !["revoked", "disabled", "deleted"].includes(status)) record.status = "needs_revalidation";
    }
  }
  columns.project_id = record.projectId;
  columns.status = record.status;
  columns.generation = record.generation;
  columns.digest = record.digest = performanceRecordDigest(record);
  columns.payload = JSON.stringify(record);
}

/** A delegation's body and structured result are evidence, even if a string
 * happens to equal the old project ID. Only rewrite the enclosing scope. */
function restoreScope(table: string, columns: Json, ids: ReadonlyMap<string, string>, restoredAt?: string) {
  if (table === "performance_records") return restorePerformanceRecord(columns, ids, restoredAt);
  if (table === "learning_records") {
    const payload = rewrite(parsePayload(columns.payload), ids) as Json;
    const status = String(payload.status ?? columns.status ?? "active");
    if (["queued", "running", "in_progress"].includes(status)) {
      payload.status = "needs_review"; payload.generation = Number(payload.generation ?? columns.generation ?? 0) + 1;
      payload.archiveRestore = { originalStatus: status, restoredAt, replayed: false };
    }
    columns.project_id = payload.projectId; columns.status = payload.status; columns.generation = payload.generation ?? columns.generation;
    columns.payload = JSON.stringify(payload);
    return;
  }
  if (table === "ideas" || table === "idea_revisions" || table === "idea_receipts") {
    const payload = rewrite(parsePayload(columns.payload), ids) as Json;
    if (typeof columns.project_id === "string") columns.project_id = ids.get(columns.project_id) ?? columns.project_id;
    if (typeof payload.projectId === "string") payload.projectId = ids.get(payload.projectId) ?? payload.projectId;
    columns.payload = JSON.stringify(payload);
    return;
  }
  if (typeof columns.project_id === "string") columns.project_id = ids.get(columns.project_id) ?? columns.project_id;
  if (typeof columns.payload !== "string") return;
  const payload = parsePayload(columns.payload);
  if ((table === "development_work_item_claims" && ["claimed", "expired", "dispatched"].includes(String(columns.status))) ||
      (table === "professor_development_outbox" && columns.event_type === "work_item.human_approved" && columns.status === "pending")) {
    payload.archiveRestore = { originalStatus: columns.status, restoredAt, replayed: false };
    payload.error = "ARCHIVE_CLAIM_NOT_REPLAYED";
    columns.status = payload.status = "blocked";
    if (table === "development_work_item_claims") {
      columns.lease_until = null;
      delete payload.leaseUntil;
      delete payload.expiresAt;
      delete payload.leaseToken;
    }
  }
  if (delegationTableNames.has(table) || (table === "professor_runs" && payload.delegationId)) {
    if (typeof payload.projectId === "string") payload.projectId = ids.get(payload.projectId) ?? payload.projectId;
    if (table === "delegations" && ["queued", "running", "paused"].includes(String(columns.status))) {
      payload.archiveRestore = { originalStatus: columns.status, restoredAt, replayed: false };
      payload.error = "ARCHIVE_DELEGATION_NOT_REPLAYED";
      columns.status = payload.status = "cancelled";
    }
    columns.payload = JSON.stringify(payload);
  } else columns.payload = JSON.stringify(rewrite(payload, ids));
}

function rebindOwners(input: Partial<ProfessorDevelopmentArchive>, ids: ReadonlyMap<string, string>) {
  const owners = new Map<string, string>();
  for (const row of input.rows ?? []) {
    if ((!delegationTableNames.has(row?.table) && row?.table !== "performance_records") || typeof row.columns?.project_id !== "string") continue;
    const project = row.columns.project_id;
    owners.set(`${row.table}.${row.columns.id}`, ids.get(project) ?? project);
  }
  const fallback = ids.get(input.projectIds?.[0] ?? "") ?? null;
  return (path: string) => owners.get(path.split(".payload.", 1)[0]!) ?? fallback;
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
  validatePerformanceArchive(input);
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
    restoreScope(row.table, columns, projectIds, now);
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
  const rebindOwner = rebindOwners(input, projectIds);
  for (const path of requiredCredentialRebinds) {
    const id = `rebind-${digestBytes(canonicalBytes({ path, projectIds: [...projectIds.entries()] })).slice(-24)}`;
    const task = { id, path, state: "pending" } as const;
    try {
      await db.query("INSERT OR IGNORE INTO professor_archive_rebind_tasks(id,project_id,archive_path,resource_kind,state,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, rebindOwner(path), path, "credential", "pending", JSON.stringify({ schema: input.schema, path }), now, now);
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
  validatePerformanceArchive(input);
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
    restoreScope(row.table, columns, projectIds, input.exportedAt);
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
  const rebindOwner = rebindOwners(input, projectIds);
  for (const path of requiredCredentialRebinds) {
    const id = `rebind-${digestBytes(canonicalBytes({ path, projectIds: [...projectIds.entries()] })).slice(-24)}`;
    try {
      db.query("INSERT OR IGNORE INTO professor_archive_rebind_tasks(id,project_id,archive_path,resource_kind,state,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, rebindOwner(path), path, "credential", "pending", JSON.stringify({ schema: input.schema, path }), input.exportedAt, input.exportedAt);
    } catch { /* additive migration may be absent on an old target */ }
    rebindTasks.push({ id, path, state: "pending" });
  }
  return { restored, requiredCredentialRebinds, rebindTasks };
}
