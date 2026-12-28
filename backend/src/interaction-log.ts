import { randomUuid } from "./legacy/foundation";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";

/**
 * A human-readable interaction is the durable parent for one request and its
 * complete response. Transport chunks and tool calls are children. Keeping
 * these rows separate from business_events lets the UI follow real IDs instead
 * of reconstructing a conversation from adjacent sequence numbers.
 */
export const interactionLogSchema = `
  CREATE TABLE IF NOT EXISTS interaction_logs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    conversation_id TEXT,
    turn_id TEXT,
    request_message_id TEXT,
    reply_message_id TEXT,
    run_id TEXT,
    unit_run_id TEXT,
    attempt INTEGER,
    session_id TEXT,
    harness TEXT,
    transport TEXT,
    status TEXT NOT NULL,
    request_text TEXT,
    reply_text TEXT,
    error TEXT,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    raw_event_count INTEGER NOT NULL DEFAULT 0,
    legacy_inferred INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS interaction_log_fragments (
    id TEXT PRIMARY KEY,
    interaction_id TEXT NOT NULL,
    stream_id TEXT,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    source_event_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(interaction_id, stream_id, ordinal)
  );
  CREATE TABLE IF NOT EXISTS interaction_log_operations (
    id TEXT PRIMARY KEY,
    interaction_id TEXT NOT NULL,
    operation_id TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    name TEXT,
    input TEXT,
    output TEXT,
    error TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(interaction_id, operation_id)
  );
`;

export const interactionLogIndexes = [
  "CREATE INDEX IF NOT EXISTS interaction_logs_turn ON interaction_logs(turn_id,created_at,id);",
  "CREATE INDEX IF NOT EXISTS interaction_logs_request ON interaction_logs(request_message_id,created_at,id);",
  "CREATE INDEX IF NOT EXISTS interaction_logs_reply ON interaction_logs(reply_message_id,created_at,id);",
  "CREATE INDEX IF NOT EXISTS interaction_logs_conversation ON interaction_logs(conversation_id,created_at,id);",
  "CREATE INDEX IF NOT EXISTS interaction_logs_run ON interaction_logs(run_id,unit_run_id,attempt,created_at,id);",
  "CREATE INDEX IF NOT EXISTS interaction_logs_status ON interaction_logs(status,updated_at,id);",
  "CREATE INDEX IF NOT EXISTS interaction_log_fragments_parent ON interaction_log_fragments(interaction_id,stream_id,ordinal);",
  "CREATE INDEX IF NOT EXISTS interaction_log_operations_parent ON interaction_log_operations(interaction_id,created_at,id);",
];

export type InteractionLogStatus = "streaming" | "completed" | "failed" | "cancelled" | "partial" | "diagnostic" | string;
export type InteractionLogKind = "foreman" | "operator" | "service" | "sink" | "ingress" | "machine" | "human_action" | string;

export type InteractionLog = {
  id: string;
  kind: string;
  conversationId?: string;
  turnId?: string;
  requestMessageId?: string;
  replyMessageId?: string;
  runId?: string;
  unitRunId?: string;
  attempt?: number;
  sessionId?: string;
  harness?: string;
  transport?: string;
  status: InteractionLogStatus;
  requestText?: string;
  replyText?: string;
  error?: string;
  startedAt: string;
  completedAt?: string;
  chunkCount: number;
  rawEventCount: number;
  legacyInferred: boolean;
  createdAt: string;
  updatedAt: string;
};

export type InteractionLogFragment = {
  id: string;
  interactionId: string;
  streamId?: string;
  ordinal: number;
  kind: string;
  text?: string;
  payload: Record<string, unknown>;
  sourceEventId?: string;
  createdAt: string;
};

export type InteractionLogOperation = {
  id: string;
  interactionId: string;
  operationId?: string;
  kind: string;
  status: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type CreateInteractionLogInput = {
  id?: string;
  kind: InteractionLogKind;
  conversationId?: string;
  turnId?: string;
  requestMessageId?: string;
  replyMessageId?: string;
  runId?: string;
  unitRunId?: string;
  attempt?: number;
  sessionId?: string;
  harness?: string;
  transport?: string;
  status?: InteractionLogStatus;
  requestText?: string;
  replyText?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  legacyInferred?: boolean;
  now?: string;
};

export type UpdateInteractionLogInput = Partial<Omit<CreateInteractionLogInput, "id" | "kind" | "now" | "startedAt">> & {
  startedAt?: string;
  chunkCount?: number;
  rawEventCount?: number;
  now?: string;
};

export type AppendInteractionFragmentInput = {
  id?: string;
  interactionId: string;
  streamId?: string;
  ordinal: number;
  kind: string;
  text?: string;
  payload?: Record<string, unknown>;
  sourceEventId?: string;
  now?: string;
};

export type UpsertInteractionOperationInput = {
  id?: string;
  interactionId: string;
  operationId?: string;
  kind: string;
  status: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  now?: string;
};

type InteractionLogRow = {
  id: string; kind: string; conversation_id: string | null; turn_id: string | null;
  request_message_id: string | null; reply_message_id: string | null; run_id: string | null;
  unit_run_id: string | null; attempt: number | null; session_id: string | null;
  harness: string | null; transport: string | null; status: string; request_text: string | null;
  reply_text: string | null; error: string | null; started_at: string; completed_at: string | null;
  chunk_count: number; raw_event_count: number; legacy_inferred: number; created_at: string; updated_at: string;
};
type InteractionFragmentRow = { id: string; interaction_id: string; stream_id: string | null; ordinal: number; kind: string; text: string | null; payload: string; source_event_id: string | null; created_at: string };
type InteractionOperationRow = { id: string; interaction_id: string; operation_id: string | null; kind: string; status: string; name: string | null; input: string | null; output: string | null; error: string | null; started_at: string | null; completed_at: string | null; created_at: string; updated_at: string };

const encode = (value: unknown) => JSON.stringify(value ?? {});
const decode = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
};
const optional = (value: unknown): string | undefined => typeof value === "string" && value.length ? value : undefined;

export function interactionLogFromRow(row: InteractionLogRow): InteractionLog {
  return {
    id: row.id, kind: row.kind,
    ...(optional(row.conversation_id) && { conversationId: row.conversation_id! }),
    ...(optional(row.turn_id) && { turnId: row.turn_id! }),
    ...(optional(row.request_message_id) && { requestMessageId: row.request_message_id! }),
    ...(optional(row.reply_message_id) && { replyMessageId: row.reply_message_id! }),
    ...(optional(row.run_id) && { runId: row.run_id! }),
    ...(optional(row.unit_run_id) && { unitRunId: row.unit_run_id! }),
    ...(row.attempt === null || row.attempt === undefined ? {} : { attempt: Number(row.attempt) }),
    ...(optional(row.session_id) && { sessionId: row.session_id! }),
    ...(optional(row.harness) && { harness: row.harness! }),
    ...(optional(row.transport) && { transport: row.transport! }),
    status: row.status, ...(optional(row.request_text) && { requestText: row.request_text! }),
    ...(optional(row.reply_text) && { replyText: row.reply_text! }), ...(optional(row.error) && { error: row.error! }),
    startedAt: row.started_at, ...(optional(row.completed_at) && { completedAt: row.completed_at! }),
    chunkCount: Number(row.chunk_count ?? 0), rawEventCount: Number(row.raw_event_count ?? 0), legacyInferred: Number(row.legacy_inferred) === 1,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function interactionFragmentFromRow(row: InteractionFragmentRow): InteractionLogFragment {
  return { id: row.id, interactionId: row.interaction_id, ...(optional(row.stream_id) && { streamId: row.stream_id! }), ordinal: Number(row.ordinal), kind: row.kind,
    ...(optional(row.text) && { text: row.text! }), payload: decode(row.payload), ...(optional(row.source_event_id) && { sourceEventId: row.source_event_id! }), createdAt: row.created_at };
}

export function interactionOperationFromRow(row: InteractionOperationRow): InteractionLogOperation {
  return { id: row.id, interactionId: row.interaction_id, ...(optional(row.operation_id) && { operationId: row.operation_id! }), kind: row.kind, status: row.status,
    ...(optional(row.name) && { name: row.name! }), ...(row.input ? { input: decode(row.input) } : {}), ...(row.output ? { output: decode(row.output) } : {}),
    ...(optional(row.error) && { error: row.error! }), ...(optional(row.started_at) && { startedAt: row.started_at! }), ...(optional(row.completed_at) && { completedAt: row.completed_at! }),
    createdAt: row.created_at, updatedAt: row.updated_at };
}

const at = (now?: string) => now ?? new Date().toISOString();

export function createInteractionLogSync(db: StateDatabase, input: CreateInteractionLogInput): InteractionLog {
  const now = at(input.now); const id = input.id ?? randomUuid(); const startedAt = input.startedAt ?? now;
  db.query(`INSERT INTO interaction_logs
    (id,kind,conversation_id,turn_id,request_message_id,reply_message_id,run_id,unit_run_id,attempt,session_id,harness,transport,status,request_text,reply_text,error,started_at,completed_at,chunk_count,raw_event_count,legacy_inferred,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, input.kind, input.conversationId ?? null, input.turnId ?? null, input.requestMessageId ?? null, input.replyMessageId ?? null,
      input.runId ?? null, input.unitRunId ?? null, input.attempt ?? null, input.sessionId ?? null, input.harness ?? null, input.transport ?? null,
      input.status ?? "streaming", input.requestText ?? null, input.replyText ?? null, input.error ?? null, startedAt, input.completedAt ?? null,
      0, 0, input.legacyInferred ? 1 : 0, now, now);
  return interactionLogFromRow(db.query<InteractionLogRow>("SELECT * FROM interaction_logs WHERE id=?").get(id)!);
}

export async function createInteractionLogAsync(db: AsyncStateDatabase, input: CreateInteractionLogInput): Promise<InteractionLog> {
  const now = at(input.now); const id = input.id ?? randomUuid(); const startedAt = input.startedAt ?? now;
  await db.query(`INSERT INTO interaction_logs
    (id,kind,conversation_id,turn_id,request_message_id,reply_message_id,run_id,unit_run_id,attempt,session_id,harness,transport,status,request_text,reply_text,error,started_at,completed_at,chunk_count,raw_event_count,legacy_inferred,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, input.kind, input.conversationId ?? null, input.turnId ?? null, input.requestMessageId ?? null, input.replyMessageId ?? null,
      input.runId ?? null, input.unitRunId ?? null, input.attempt ?? null, input.sessionId ?? null, input.harness ?? null, input.transport ?? null,
      input.status ?? "streaming", input.requestText ?? null, input.replyText ?? null, input.error ?? null, startedAt, input.completedAt ?? null,
      0, 0, input.legacyInferred ? 1 : 0, now, now);
  return interactionLogFromRow((await db.query<InteractionLogRow>("SELECT * FROM interaction_logs WHERE id=?").get(id))!);
}

const updateColumns = (input: UpdateInteractionLogInput) => {
  const values: unknown[] = []; const sets: string[] = [];
  const add = (column: string, value: unknown) => { sets.push(`${column}=?`); values.push(value ?? null); };
  const fields: Array<[keyof UpdateInteractionLogInput, string]> = [
    ["conversationId", "conversation_id"], ["turnId", "turn_id"], ["requestMessageId", "request_message_id"], ["replyMessageId", "reply_message_id"],
    ["runId", "run_id"], ["unitRunId", "unit_run_id"], ["attempt", "attempt"], ["sessionId", "session_id"], ["harness", "harness"], ["transport", "transport"],
    ["status", "status"], ["requestText", "request_text"], ["replyText", "reply_text"], ["error", "error"], ["startedAt", "started_at"], ["completedAt", "completed_at"],
  ];
  for (const [key, column] of fields) if (Object.prototype.hasOwnProperty.call(input, key)) add(column, input[key]);
  if (input.chunkCount !== undefined) add("chunk_count", input.chunkCount);
  if (input.rawEventCount !== undefined) add("raw_event_count", input.rawEventCount);
  if (input.legacyInferred !== undefined) add("legacy_inferred", input.legacyInferred ? 1 : 0);
  return { sets, values };
};

export function updateInteractionLogSync(db: StateDatabase, id: string, input: UpdateInteractionLogInput): InteractionLog | undefined {
  const { sets, values } = updateColumns(input); if (!sets.length) return getInteractionLogSync(db, id);
  const now = at(input.now); sets.push("updated_at=?"); values.push(now, id);
  db.query(`UPDATE interaction_logs SET ${sets.join(",")} WHERE id=?`).run(...values);
  return getInteractionLogSync(db, id);
}

export async function updateInteractionLogAsync(db: AsyncStateDatabase, id: string, input: UpdateInteractionLogInput): Promise<InteractionLog | undefined> {
  const { sets, values } = updateColumns(input); if (!sets.length) return getInteractionLogAsync(db, id);
  const now = at(input.now); sets.push("updated_at=?"); values.push(now, id);
  await db.query(`UPDATE interaction_logs SET ${sets.join(",")} WHERE id=?`).run(...values);
  return getInteractionLogAsync(db, id);
}

export function getInteractionLogSync(db: StateDatabase, id: string): InteractionLog | undefined {
  const row = db.query<InteractionLogRow>("SELECT * FROM interaction_logs WHERE id=?").get(id); return row ? interactionLogFromRow(row) : undefined;
}
export async function getInteractionLogAsync(db: AsyncStateDatabase, id: string): Promise<InteractionLog | undefined> {
  const row = await db.query<InteractionLogRow>("SELECT * FROM interaction_logs WHERE id=?").get(id); return row ? interactionLogFromRow(row) : undefined;
}

export type InteractionLogListOptions = { limit?: number; before?: string; conversationId?: string; turnId?: string; status?: string; kind?: string };
const listSql = (options: InteractionLogListOptions) => {
  const where: string[] = []; const params: unknown[] = [];
  if (options.conversationId) { where.push("conversation_id=?"); params.push(options.conversationId); }
  if (options.turnId) { where.push("turn_id=?"); params.push(options.turnId); }
  if (options.status) { where.push("status=?"); params.push(options.status); }
  if (options.kind) { where.push("kind=?"); params.push(options.kind); }
  if (options.before) { where.push("(created_at,id)<(?,?)"); params.push(options.before, options.before); }
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50))); params.push(limit);
  return { sql: `SELECT * FROM interaction_logs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC,id DESC LIMIT ?`, params };
};
export function listInteractionLogsSync(db: StateDatabase, options: InteractionLogListOptions = {}): InteractionLog[] {
  const query = listSql(options); return db.query<InteractionLogRow>(query.sql).all(...query.params).map(interactionLogFromRow);
}
export async function listInteractionLogsAsync(db: AsyncStateDatabase, options: InteractionLogListOptions = {}): Promise<InteractionLog[]> {
  const query = listSql(options); return (await db.query<InteractionLogRow>(query.sql).all(...query.params)).map(interactionLogFromRow);
}

export function appendInteractionFragmentSync(db: StateDatabase, input: AppendInteractionFragmentInput): InteractionLogFragment {
  const now = at(input.now); const id = input.id ?? randomUuid();
  db.query(`INSERT INTO interaction_log_fragments(id,interaction_id,stream_id,ordinal,kind,text,payload,source_event_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id, input.interactionId, input.streamId ?? null, input.ordinal, input.kind, input.text ?? null, encode(input.payload), input.sourceEventId ?? null, now);
  db.query("UPDATE interaction_logs SET chunk_count=chunk_count+1,updated_at=? WHERE id=?").run(now, input.interactionId);
  return interactionFragmentFromRow(db.query<InteractionFragmentRow>("SELECT * FROM interaction_log_fragments WHERE id=?").get(id)!);
}
export async function appendInteractionFragmentAsync(db: AsyncStateDatabase, input: AppendInteractionFragmentInput): Promise<InteractionLogFragment> {
  const now = at(input.now); const id = input.id ?? randomUuid();
  await db.query(`INSERT INTO interaction_log_fragments(id,interaction_id,stream_id,ordinal,kind,text,payload,source_event_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id, input.interactionId, input.streamId ?? null, input.ordinal, input.kind, input.text ?? null, encode(input.payload), input.sourceEventId ?? null, now);
  await db.query("UPDATE interaction_logs SET chunk_count=chunk_count+1,updated_at=? WHERE id=?").run(now, input.interactionId);
  return interactionFragmentFromRow((await db.query<InteractionFragmentRow>("SELECT * FROM interaction_log_fragments WHERE id=?").get(id))!);
}

export function upsertInteractionOperationSync(db: StateDatabase, input: UpsertInteractionOperationInput): InteractionLogOperation {
  const now = at(input.now); const existing = input.operationId ? db.query<InteractionOperationRow>("SELECT * FROM interaction_log_operations WHERE interaction_id=? AND operation_id=?").get(input.interactionId, input.operationId) : undefined;
  const id = existing?.id ?? input.id ?? randomUuid();
  if (existing) db.query(`UPDATE interaction_log_operations SET kind=?,status=?,name=?,input=?,output=?,error=?,started_at=?,completed_at=?,updated_at=? WHERE id=?`)
    .run(input.kind,input.status,input.name ?? null, input.input === undefined ? null : encode(input.input), input.output === undefined ? null : encode(input.output), input.error ?? null, input.startedAt ?? null, input.completedAt ?? null, now, id);
  else db.query(`INSERT INTO interaction_log_operations(id,interaction_id,operation_id,kind,status,name,input,output,error,started_at,completed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id,input.interactionId,input.operationId ?? null,input.kind,input.status,input.name ?? null,input.input === undefined ? null : encode(input.input),input.output === undefined ? null : encode(input.output),input.error ?? null,input.startedAt ?? null,input.completedAt ?? null,now,now);
  return interactionOperationFromRow(db.query<InteractionOperationRow>("SELECT * FROM interaction_log_operations WHERE id=?").get(id)!);
}
export async function upsertInteractionOperationAsync(db: AsyncStateDatabase, input: UpsertInteractionOperationInput): Promise<InteractionLogOperation> {
  const now = at(input.now); const existing = input.operationId ? await db.query<InteractionOperationRow>("SELECT * FROM interaction_log_operations WHERE interaction_id=? AND operation_id=?").get(input.interactionId, input.operationId) : undefined;
  const id = existing?.id ?? input.id ?? randomUuid();
  if (existing) await db.query(`UPDATE interaction_log_operations SET kind=?,status=?,name=?,input=?,output=?,error=?,started_at=?,completed_at=?,updated_at=? WHERE id=?`)
    .run(input.kind,input.status,input.name ?? null, input.input === undefined ? null : encode(input.input), input.output === undefined ? null : encode(input.output), input.error ?? null, input.startedAt ?? null, input.completedAt ?? null, now, id);
  else await db.query(`INSERT INTO interaction_log_operations(id,interaction_id,operation_id,kind,status,name,input,output,error,started_at,completed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id,input.interactionId,input.operationId ?? null,input.kind,input.status,input.name ?? null,input.input === undefined ? null : encode(input.input),input.output === undefined ? null : encode(input.output),input.error ?? null,input.startedAt ?? null,input.completedAt ?? null,now,now);
  return interactionOperationFromRow((await db.query<InteractionOperationRow>("SELECT * FROM interaction_log_operations WHERE id=?").get(id))!);
}

export function listInteractionChildrenSync(db: StateDatabase, interactionId: string) {
  return {
    fragments: db.query<InteractionFragmentRow>("SELECT * FROM interaction_log_fragments WHERE interaction_id=? ORDER BY stream_id,ordinal,id").all(interactionId).map(interactionFragmentFromRow),
    operations: db.query<InteractionOperationRow>("SELECT * FROM interaction_log_operations WHERE interaction_id=? ORDER BY created_at,id").all(interactionId).map(interactionOperationFromRow),
  };
}
export async function listInteractionChildrenAsync(db: AsyncStateDatabase, interactionId: string) {
  const [fragments, operations] = await Promise.all([
    db.query<InteractionFragmentRow>("SELECT * FROM interaction_log_fragments WHERE interaction_id=? ORDER BY stream_id,ordinal,id").all(interactionId),
    db.query<InteractionOperationRow>("SELECT * FROM interaction_log_operations WHERE interaction_id=? ORDER BY created_at,id").all(interactionId),
  ]);
  return { fragments: fragments.map(interactionFragmentFromRow), operations: operations.map(interactionOperationFromRow) };
}
