import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import type { SqlDialect } from "./sql";

type Db = StateDatabase | AsyncStateDatabase;

export type InteractionLogRecord = {
  id: string;
  recordType: "interaction";
  kind: string;
  seq?: number;
  firstSeq?: number;
  lastSeq?: number;
  at: string;
  data: Record<string, unknown>;
};

type InteractionRow = {
  id: string; kind: string; conversation_id: string | null; turn_id: string | null;
  request_message_id: string | null; reply_message_id: string | null; run_id: string | null;
  unit_run_id: string | null; attempt: number | null; session_id: string | null;
  harness: string | null; transport: string | null; status: string; request_text: string | null;
  reply_text: string | null; error: string | null; started_at: string; completed_at: string | null;
  chunk_count: number; raw_event_count: number; legacy_inferred: number; created_at: string; updated_at: string;
  first_seq: number | null; last_seq: number | null;
};

const rowObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function record(row: InteractionRow): InteractionLogRecord {
  const firstSeq = row.first_seq == null ? undefined : Number(row.first_seq);
  const lastSeq = row.last_seq == null ? undefined : Number(row.last_seq);
  const data: Record<string, unknown> = {
    interactionId: row.id,
    kind: row.kind,
    conversationId: row.conversation_id ?? undefined,
    turnId: row.turn_id ?? undefined,
    inboxId: row.turn_id ?? undefined,
    requestMessageId: row.request_message_id ?? undefined,
    replyMessageId: row.reply_message_id ?? undefined,
    runId: row.run_id ?? undefined,
    unitRunId: row.unit_run_id ?? undefined,
    attempt: row.attempt == null ? undefined : Number(row.attempt),
    sessionId: row.session_id ?? undefined,
    harness: row.harness ?? undefined,
    transport: row.transport ?? undefined,
    status: row.status,
    request: row.request_text ?? undefined,
    reply: row.reply_text ?? undefined,
    error: row.error ?? undefined,
    chunkCount: Number(row.chunk_count ?? 0),
    rawEventCount: Number(row.raw_event_count ?? 0),
    legacyInferred: Boolean(row.legacy_inferred),
    startedAt: row.started_at,
    completedAt: row.completed_at ?? undefined,
    ...(firstSeq === undefined ? {} : { firstSeq }),
    ...(lastSeq === undefined ? {} : { lastSeq }),
  };
  for (const key of Object.keys(data)) if (data[key] === undefined) delete data[key];
  return { id: row.id, recordType: "interaction", kind: "conversation.interaction", seq: lastSeq, firstSeq, lastSeq, at: row.started_at, data };
}

function orderAndFilter(items: InteractionLogRecord[], category: string) {
  const normalized = category.toLowerCase();
  if (!normalized || normalized === "all") return items;
  return items.filter(item => {
    const kind = String(item.data.kind ?? item.kind).toLowerCase();
    if (normalized === "foreman") return kind.includes("foreman") || kind.includes("conversation") || Boolean(item.data.turnId);
    if (normalized === "run") return kind.includes("operator") || kind.includes("machine") || Boolean(item.data.runId);
    if (normalized === "exception") return ["failed", "error", "blocked", "cancelled", "timed_out"].includes(String(item.data.status).toLowerCase()) || Boolean(item.data.error);
    return true;
  });
}

async function tableExistsAsync(db: AsyncStateDatabase) {
  try {
    const row = await db.query<{ name?: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='interaction_logs'").get();
    return Boolean(row?.name);
  } catch {
    try { await db.query("SELECT 1 FROM interaction_logs LIMIT 1").get(); return true; } catch { return false; }
  }
}

function tableExistsSync(db: StateDatabase) {
  try {
    const row = db.query<{ name?: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='interaction_logs'").get();
    return Boolean(row?.name);
  } catch {
    try { db.query("SELECT 1 FROM interaction_logs LIMIT 1").get(); return true; } catch { return false; }
  }
}

const baseSelect = `SELECT l.*, MIN(e.seq) AS first_seq, MAX(e.seq) AS last_seq
  FROM interaction_logs l
  LEFT JOIN interaction_log_fragments f ON f.interaction_id=l.id
  LEFT JOIN business_events e ON e.id=f.source_event_id`;
const groupedSelect = `${baseSelect} GROUP BY l.id`;

export function hasInteractionLogs(db: StateDatabase) { return tableExistsSync(db); }
export async function hasInteractionLogsAsync(db: AsyncStateDatabase) { return tableExistsAsync(db); }

export function readInteractionLogPage(db: StateDatabase, limit: number, before?: number, category = "all") {
  if (!tableExistsSync(db)) return undefined;
  const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
  const where = before === undefined ? "" : "WHERE COALESCE(last_seq,0) < ?";
  const args: Array<string | number> = before === undefined ? [] : [before];
  let rows: InteractionRow[];
  try {
    rows = db.query<InteractionRow>(`SELECT * FROM (${groupedSelect}) q ${where} ORDER BY COALESCE(last_seq,0) DESC,created_at DESC,id DESC LIMIT ?`).all(...args, bounded + 1);
  } catch {
    rows = db.query<InteractionRow>(`SELECT * FROM interaction_logs l ${where} ORDER BY l.created_at DESC,l.id DESC LIMIT ?`).all(...args, bounded + 1);
  }
  const all = orderAndFilter(rows.map(record), category);
  const page = all.slice(0, bounded);
  return { items: page, olderCursor: all.length > bounded ? String(page.at(-1)?.lastSeq ?? 0) : null, newerCursor: null };
}

export async function readInteractionLogPageAsync(db: AsyncStateDatabase, limit: number, before?: number, category = "all") {
  if (!await tableExistsAsync(db)) return undefined;
  const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
  const where = before === undefined ? "" : "WHERE COALESCE(last_seq,0) < ?";
  const args: Array<string | number> = before === undefined ? [] : [before];
  let rows: InteractionRow[];
  try {
    rows = await db.query<InteractionRow>(`SELECT * FROM (${groupedSelect}) q ${where} ORDER BY COALESCE(last_seq,0) DESC,created_at DESC,id DESC LIMIT ?`).all(...args, bounded + 1);
  } catch {
    rows = await db.query<InteractionRow>(`SELECT * FROM interaction_logs l ${where} ORDER BY l.created_at DESC,l.id DESC LIMIT ?`).all(...args, bounded + 1);
  }
  const all = orderAndFilter(rows.map(record), category);
  const page = all.slice(0, bounded);
  return { items: page, olderCursor: all.length > bounded ? String(page.at(-1)?.lastSeq ?? 0) : null, newerCursor: null };
}

export function readInteractionLogsSince(db: StateDatabase, limit: number, since = 0, category = "all") {
  const page = readInteractionLogPage(db, Math.max(limit, 100), undefined, category);
  if (!page) return undefined;
  return page.items.filter(item => Number(item.lastSeq ?? item.seq ?? 0) > since).slice(-limit);
}

export async function readInteractionLogsSinceAsync(db: AsyncStateDatabase, limit: number, since = 0, category = "all") {
  const page = await readInteractionLogPageAsync(db, Math.max(limit, 100), undefined, category);
  if (!page) return undefined;
  return page.items.filter(item => Number(item.lastSeq ?? item.seq ?? 0) > since).slice(-limit);
}

export function interactionToEvent(item: InteractionLogRecord) {
  return { id: item.id, seq: item.seq ?? item.lastSeq ?? 0, type: item.kind, createdAt: item.at, data: item.data };
}
