import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { sanitizeDelegationBody, sanitizeDelegationMetadata } from "./delegation-service";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";

type Args = Record<string, unknown>;
type Actor = { role: string; principalId: string; professorId?: string };
type Database = ReturnType<ProfessorDevelopmentRepository["stateDatabase"]>;
type Row = {
  id: string; payload: string; status: string; revision: number; created_at: string; updated_at: string;
  source?: string; delegation_id?: string; upstream_id?: string; sender_id?: string; recipient_id?: string; hops?: number;
};

function fail(code = "INVALID"): never { throw new Error("DELEGATION_" + code); }
function field(value: unknown, required = false): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || !value.trim() || value.length > 512 || value.includes("\0")) fail();
  return value;
}
function bound(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) fail();
  return value;
}
function jsonField(db: Database, column: string, name: string) {
  // Column and path are constants, never request parameters.
  if (db.dialect === "postgres") return `(CAST(${column} AS jsonb)->>'${name}')`;
  if (db.dialect === "mysql") return `JSON_UNQUOTE(JSON_EXTRACT(${column}, '$.${name}'))`;
  return `json_extract(${column}, '$.${name}')`;
}
function payload(row: Row): Args {
  const value = JSON.parse(row.payload);
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("CORRUPT");
  return value;
}
function metadata(row: Row): Args {
  const common = { status: row.status, revision: Number(row.revision), createdAt: row.created_at, updatedAt: row.updated_at };
  if (row.source === "legacy") return { ...common, delegationId: row.id, legacyMessageId: row.id,
    senderPrincipalId: row.sender_id, recipientPrincipalId: row.recipient_id, kind: "legacy_unlinked",
    status: "legacy_unlinked", legacyStatus: row.status, projectId: payload(row).projectId };
  const item = { kind: row.source, ...sanitizeDelegationMetadata(payload(row)) as Args, ...common };
  if (row.source === "delegation") return { ...item, delegationId: row.id,
    senderPrincipalId: row.sender_id, recipientPrincipalId: row.recipient_id };
  return { ...item, delegationId: row.delegation_id, ...(row.source === "relation"
    ? { relationId: row.id, upstreamDelegationId: row.upstream_id, ...(row.hops != null && { depth: Number(row.hops) }) }
    : row.source === "reply" ? { replyId: row.id } : row.source === "receipt" ? { receiptId: row.id } : {}) };
}

// The cursor only describes a continuation. Reapply authorization and every
// SQL scope predicate on each request, including the page after a body split.
function continuation(actor: Actor, projectId: string, op: string, args: Args) {
  const filters = Object.fromEntries(Object.entries(args).filter(([key, value]) =>
    !["cursor", "limit", "requestId", "projectId"].includes(key) && !(key === "replyId" && op === "delegation.reply") && value !== undefined));
  const scope = digestBytes(canonicalBytes([actor.role, actor.principalId, actor.professorId ?? null, projectId, op, filters]));
  const encode = (position: unknown[]) => Buffer.from(JSON.stringify([scope, ...position])).toString("base64url");
  let position: unknown[] = [];
  if (args.cursor !== undefined) {
    if (typeof args.cursor !== "string" || !/^[A-Za-z0-9_-]{1,4096}$/.test(args.cursor)) fail("CURSOR_INVALID");
    try {
      const data = JSON.parse(Buffer.from(args.cursor, "base64url").toString("utf8"));
      if (!Array.isArray(data) || data.length !== 4 || data[0] !== scope) fail("CURSOR_INVALID");
      position = data.slice(1);
      if (encode(position) !== args.cursor) fail("CURSOR_INVALID");
    } catch { fail("CURSOR_INVALID"); }
  }
  return { encode, position };
}

const columns = "id, payload, status, revision, created_at, updated_at";

/** Project grant and active run are verified by delegationCommand. A Professor
 * may consult project history while a personal inbox/outbox always means self. */
export async function readDelegation(repo: ProfessorDevelopmentRepository, actor: Actor, projectId: string,
  op: string, args: Args): Promise<any> {
  if (!projectId || !actor.principalId || (args.projectId !== undefined && args.projectId !== projectId)) fail("SCOPE_FORBIDDEN");
  const db = repo.stateDatabase();
  const { position, encode } = continuation(actor, projectId, op, args);
  const legacyProject = jsonField(db, "payload", "projectId");
  const current = `SELECT ${columns}, 'delegation' AS source, sender_id, recipient_id FROM delegations WHERE project_id=?`;
  // Old messages have no project_id column. Never infer a project or a causal
  // link from the participants, nearby timestamps, body text or matching IDs.
  const legacy = `SELECT id, payload, status, 1 AS revision, created_at, updated_at, 'legacy' AS source,
    sender_id, recipient_id FROM professor_messages WHERE ${legacyProject}=? AND ${jsonField(db, "payload", "delegationId")} IS NULL`;
  const page = async (sql: string, params: unknown[]) => {
    const limit = bound(args.limit, 25, 100);
    let seek = "";
    if (position.length) {
      if (!position.every(v => typeof v === "string" && v.length <= 512)) fail("CURSOR_INVALID");
      const [at, id, source] = position;
      seek = "WHERE (created_at < ? OR (created_at = ? AND (id < ? OR (id = ? AND source < ?))))";
      params.push(at, at, id, id, source);
    }
    const rows = await db.query<Row>(`SELECT * FROM (${sql}) entries ${seek}
      ORDER BY created_at DESC, id DESC, source DESC LIMIT ?`).all(...params, limit + 1);
    const last = rows[limit - 1];
    return { items: rows.slice(0, limit).map(metadata), ...(rows.length > limit && {
      nextCursor: encode([last.created_at, last.id, last.source]) }) };
  };
  const stale = op === "delegation.stale";
  if (["delegation.search", "delegation.inbox", "delegation.outbox"].includes(op) || (stale && !args.delegationId)) {
    const conditions: string[] = [], params: unknown[] = [projectId, projectId];
    const match = (sql: string, ...values: unknown[]) => { conditions.push(sql); params.push(...values); };
    const who = field(args.professorId), self = actor.professorId || actor.principalId;
    if (op === "delegation.inbox" || op === "delegation.outbox") {
      if (actor.role === "professor" && who && who !== self) fail("FORBIDDEN");
      match(op === "delegation.inbox" ? "recipient_id=?" : "sender_id=?", who || self);
    } else if (who) match("(sender_id=? OR recipient_id=?)", who, who);
    for (const [key, column] of [["senderPrincipalId", "sender_id"], ["recipientPrincipalId", "recipient_id"],
      ["rootTaskId", jsonField(db, "m.payload", "rootTaskId")], ["workItemId", jsonField(db, "m.payload", "workItemId")]]) {
      if (args[key] !== undefined) match(column + "=?", field(args[key]));
    }
    if (args.taskId !== undefined) {
      const task = field(args.taskId);
      match("(" + ["rootTaskId", "workItemId", "taskId"].map(k => jsonField(db, "m.payload", k) + "=?").join(" OR ") + ")", task, task, task);
    }
    if (args.status !== undefined) match(args.status === "legacy_unlinked" ? "source='legacy'" : "status=?",
      ...(args.status === "legacy_unlinked" ? [] : [field(args.status)]));
    if (stale) match(`source='delegation' AND ${jsonField(db, "m.payload", "dependencyStale")}=${db.dialect === "sqlite" || !db.dialect ? "1" : "'true'"}`);
    for (const [key, compare] of [["from", ">="], ["to", "<="]]) if (args[key] !== undefined) {
      const instant = Date.parse(field(args[key]));
      if (!Number.isFinite(instant)) fail();
      match("created_at" + compare + "?", new Date(instant).toISOString());
    }
    const keyword = field(args.q ?? args.keyword);
    if (keyword) {
      const term = "%" + keyword.toLowerCase().replace(/[!%_]/g, "!$&") + "%";
      match(`(LOWER(m.id) LIKE ? ESCAPE '!' OR LOWER(m.payload) LIKE ? ESCAPE '!' OR (m.source='delegation' AND EXISTS (
        SELECT 1 FROM delegation_bodies b WHERE b.project_id=? AND b.delegation_id=m.id
          AND LOWER(${jsonField(db, "b.payload", "body")}) LIKE ? ESCAPE '!')))`, term, term, projectId, term);
    }
    return page(`SELECT * FROM (${current} UNION ALL ${legacy}) m ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""}`, params);
  }

  const receiptId = field(args.receiptId);
  if (op === "delegation.receipt" && receiptId) {
    const row = await db.query<Row>(`SELECT *, 'receipt' AS source FROM delegation_receipts
      WHERE project_id=? AND id=?`).get(projectId, receiptId);
    if (!row || (args.delegationId !== undefined && args.delegationId !== row.delegation_id)) fail("RECEIPT_NOT_FOUND");
    const receipt = metadata(row);
    return { items: [receipt], receipt };
  }
  const id = field(args.delegationId, true);
  const row = await db.query<Row>(current + " AND id=?").get(projectId, id)
    ?? await db.query<Row>(legacy + " AND id=?").get(projectId, id);
  if (!row) fail("NOT_FOUND");
  const delegation = metadata(row);
  if (stale) return { delegation, dependencyStale: delegation.dependencyStale === true };
  if (op === "delegation.get" || op === "delegation.reply") {
    const structured = op === "delegation.reply" && args.format === "structured";
    if (args.format !== undefined && args.format !== "original" && !structured) fail("FORMAT_INVALID");
    const readBody = async (ref: unknown, expectedDigest: unknown) => {
      const record = await db.query<Row>("SELECT payload FROM delegation_bodies WHERE project_id=? AND delegation_id=? AND id=?")
        .get(projectId, id, field(ref, true));
      if (!record) fail("BODY_NOT_FOUND");
      const { body: value, digest } = payload(record);
      if (typeof value !== "string") fail("BODY_INVALID");
      if (digest !== expectedDigest || digest !== digestBytes(new TextEncoder().encode(value))) fail("BODY_DIGEST_INVALID");
      return value;
    };
    let reply: Args | undefined, body: string;
    if (op === "delegation.reply") {
      const replyId = field(args.replyId ?? position[0] ?? delegation.latestReplyId);
      if (!replyId || row.source === "legacy") fail("REPLY_NOT_FOUND");
      const result = await db.query<Row>(`SELECT *, 'reply' AS source FROM delegation_replies
        WHERE project_id=? AND delegation_id=? AND id=?`).get(projectId, id, replyId);
      if (!result) fail("REPLY_NOT_FOUND");
      reply = metadata(result);
      if (structured && !reply.structuredResultRef) fail("RESULT_NOT_FOUND");
      body = structured
        ? await readBody(reply.structuredResultRef, reply.structuredResultDigest)
        : await readBody(reply.originalBodyRef, reply.originalBodyDigest);
    } else if (row.source === "legacy") {
      const original = payload(row).body;
      body = sanitizeDelegationBody(typeof original === "string" ? original : JSON.stringify(original ?? ""));
    } else body = await readBody(delegation.requestRef, delegation.requestDigest);
    const digest = structured ? reply?.structuredResultDigest
      : reply?.originalBodyDigest ?? delegation.requestDigest ?? digestBytes(new TextEncoder().encode(body));
    const pinned = reply?.replyId ?? id;
    const offset = position[2] ?? 0;
    if (position.length && (position[0] !== pinned || position[1] !== digest || typeof offset !== "number" ||
      !Number.isSafeInteger(offset) || offset <= 0 || offset >= body.length || /[\uDC00-\uDFFF]/.test(body[offset]))) fail("CURSOR_STALE");
    const start = Number(offset);
    let end = Math.min(start + bound(args.limit, 8192, 32768), body.length);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end++;
    const extra: Args = {};
    if (!structured && start === 0 && reply?.structuredResultRef) {
      // Never load a second large document just to open the original. A
      // compact result still accompanies page one for existing consumers.
      const large = await db.query<Row>(`SELECT id FROM delegation_bodies
        WHERE project_id=? AND delegation_id=? AND id=? AND LENGTH(payload)>65536`)
        .get(projectId, id, field(reply.structuredResultRef, true));
      if (large) {
        extra.structuredResultPaged = true;
        extra.structuredResultQuery = { delegationId: id, replyId: reply.replyId, format: "structured" };
      } else {
        extra.structuredResult = JSON.parse(await readBody(reply.structuredResultRef, reply.structuredResultDigest));
      }
    }
    return { delegation, ...(reply && { reply }), body: body.slice(start, end), bodyDigest: digest, ...extra,
      ...(end < body.length && { nextCursor: encode([pinned, digest, end]) }) };
  }
  if (row.source === "legacy") return { delegation, items: [], nodes: [] };
  if (op === "delegation.lineage") {
    const direction = args.direction ?? "upstream", depth = bound(args.depth, 1, 8);
    if (direction !== "upstream" && direction !== "downstream") fail();
    const [origin, next] = direction === "upstream" ? ["delegation_id", "upstream_id"] : ["upstream_id", "delegation_id"];
    // UNION deduplicates (node, depth) in diamonds. Grouping before the edge
    // join returns each edge once even if restored data contains a cycle.
    const result = await page(`WITH RECURSIVE paths(node, hops) AS (
      SELECT id, 0 FROM delegations WHERE project_id=? AND id=?
      UNION SELECT d.id, p.hops+1 FROM paths p JOIN delegation_relations e ON e.project_id=? AND e.${origin}=p.node
        JOIN delegations d ON d.project_id=e.project_id AND d.id=e.${next} WHERE p.hops+1 < ?
    ) SELECT r.*, 'relation' AS source, p.hops+1 AS hops FROM delegation_relations r
      JOIN (SELECT node, MIN(hops) AS hops FROM paths GROUP BY node) p ON p.node=r.${origin}
      JOIN delegations d ON d.project_id=r.project_id AND d.id=r.${next} WHERE r.project_id=?`,
      [projectId, id, projectId, depth, projectId]);
    const ids = [...new Set(result.items.flatMap(item => [item.delegationId, item.upstreamDelegationId]))];
    const nodes = ids.length ? await db.query<Row>(current + ` AND id IN (${ids.map(() => "?").join(",")})`).all(projectId, ...ids) : [];
    return { ...result, nodes: nodes.map(metadata) };
  }
  const views = {
    "delegation.history": [["delegation_replies", "reply"], ["delegation_receipts", "receipt"], ["delegation_relations", "relation"]],
    "delegation.context": [["delegation_context_snapshots", "context"]],
    "delegation.evidence": [["delegation_evidence_refs", "evidence"]],
    "delegation.receipt": [["delegation_receipts", "receipt"]],
  };
  if (!Object.hasOwn(views, op)) fail();
  const params: unknown[] = [], queries: string[] = [];
  for (const [table, source] of views[op as keyof typeof views]) {
    const relation = source === "relation";
    let query = `SELECT ${columns}, '${source}' AS source, delegation_id, ${relation ? "upstream_id" : "NULL AS upstream_id"}
      FROM ${table} WHERE project_id=? AND ${relation ? "(delegation_id=? OR upstream_id=?)" : "delegation_id=?"}`;
    params.push(projectId, id);
    if (relation) {
      params.push(id);
      query += " AND EXISTS (SELECT 1 FROM delegations d WHERE d.project_id=delegation_relations.project_id AND d.id=delegation_relations.delegation_id)" +
        " AND EXISTS (SELECT 1 FROM delegations u WHERE u.project_id=delegation_relations.project_id AND u.id=delegation_relations.upstream_id)";
    }
    if (source === "context" && args.replyId !== undefined) {
      // The request snapshot predates every reply. Include it alongside the
      // pinned reply's contexts, but only for a real reply to this request.
      const replyId = field(args.replyId, true);
      const snapshotReply = jsonField(db, "payload", "replyId");
      query += ` AND (${snapshotReply} IS NULL OR ${snapshotReply}=?)
        AND EXISTS (SELECT 1 FROM delegation_replies WHERE project_id=? AND delegation_id=? AND id=?)`;
      params.push(replyId, projectId, id, replyId);
    } else if (args.replyId !== undefined) {
      query += " AND " + (source === "reply" ? "id" : jsonField(db, "payload", "replyId")) + "=?";
      params.push(field(args.replyId));
    }
    queries.push(query);
  }
  return page(queries.join(" UNION ALL "), params);
}
