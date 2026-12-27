import { createHash, timingSafeEqual } from "node:crypto";
import { FactoryError } from "../legacy/errors";
import { randomBearerToken, randomUuid, SystemClock, type Clock } from "../legacy/foundation";
import type { AsyncStateDatabase } from "../state-database";

export type ClusterCapabilityProtocol = "mcp" | "openapi" | "graphql";
export type ClusterCapabilityStatus = "active" | "degraded" | "revoked" | "expired";
export type ClusterCapabilitySurfaces = { actions: Array<"native" | "cli">; resources: boolean; prompts: boolean };
export type ClusterCapabilityProjection = {
  projectionId: string; clusterId: string; nodeId: string; machineId: string; runtimeId: string; sourceId: string;
  protocol: ClusterCapabilityProtocol; sourceRevision: string; sourceGeneration: string; catalogDigest: string;
  lifecycleRef: string; surfaces: ClusterCapabilitySurfaces; status: ClusterCapabilityStatus;
  lastSeen: string; updatedAt: string; leaseExpiresAt?: string; connectionEpoch: number;
};
export type ClusterCapabilityRelayRegistration = ClusterCapabilityProjection & { endpoint: string; token: string };
export type ClusterCapabilityRegistration = { projection: ClusterCapabilityProjection; authToken: string };
export type ClusterCapabilityLease = {
  projectionId: string; clusterId: string; machineId: string; runtimeId: string; holderId: string;
  kind: "agent" | "human" | "service"; epoch: number; expiresAt: string;
};
export type ClusterCapabilityLeaseGrant = { lease: ClusterCapabilityLease; token: string };
export type ClusterCapabilityEventKind = "projection_registered" | "projection_heartbeat" | "projection_revoked" | "projection_expired"
  | "lease_acquired" | "lease_renewed" | "lease_released" | "lease_expired";
export type ClusterCapabilityEvent = { id: string; at: string; kind: ClusterCapabilityEventKind; projectionId: string; clusterId: string;
  nodeId?: string; machineId?: string; runtimeId?: string; sourceId?: string; sourceRevision?: string; sourceGeneration?: string; epoch?: number };
export type ClusterCapabilityRegistrationInput = Omit<ClusterCapabilityProjection, "status" | "lastSeen" | "updatedAt" | "leaseExpiresAt" | "connectionEpoch" | "projectionId"> & {
  projectionId: string; endpoint: string; surfaces?: Partial<ClusterCapabilitySurfaces>; lastSeen?: string; leaseTtlMs?: number;
  /** Internal token reuse for an authenticated heartbeat. Public callers must
   * omit this field so a fresh registration receives a new relay credential. */
  authToken?: string;
};
type ProjectionRow = {
  projection_id: string; cluster_id: string; node_id: string; machine_id: string; runtime_id: string; source_id: string;
  protocol: ClusterCapabilityProtocol; source_revision: string; source_generation: string; catalog_digest: string;
  lifecycle_ref: string; surfaces_json: string; endpoint: string; relay_token_digest: string; relay_token: string;
  status: ClusterCapabilityStatus; last_seen: string; updated_at: string; lease_expires_at: string | null; connection_epoch: number;
};
type LeaseRow = { projection_id: string; cluster_id: string; machine_id: string; runtime_id: string; holder_id: string;
  kind: ClusterCapabilityLease["kind"]; epoch: number; token_digest: string; expires_at: string };

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/;
const revisionPattern = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,254}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const fail = (code: string, message: string): never => { throw new FactoryError(code, message); };
const required = <T>(value: T | null | undefined, code: string, message: string): T => {
  if (value == null) throw new FactoryError(code, message);
  return value;
};
const id = (value: unknown, field: string) => typeof value === "string" && idPattern.test(value) ? value : fail("CLUSTER_CAPABILITY_INVALID", `${field} 无效`);
const revision = (value: unknown, field: string) => typeof value === "string" && revisionPattern.test(value) ? value : fail("CLUSTER_CAPABILITY_INVALID", `${field} 无效`);
function endpoint(value: unknown) {
  if (typeof value !== "string") return fail("CLUSTER_CAPABILITY_INVALID", "中继地址无效");
  let url: URL;
  try { url = new URL(value); } catch { return fail("CLUSTER_CAPABILITY_INVALID", "中继地址无效"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || (url.hostname !== "localhost" && url.hostname !== "127.0.0.1" && url.hostname !== "[::1]" && url.protocol !== "https:")) {
    return fail("CLUSTER_CAPABILITY_INVALID", "中继地址必须为 HTTPS 或本机回环 HTTP");
  }
  return url.href;
}
function surfaces(value: unknown): ClusterCapabilitySurfaces {
  const item = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const actions = item.actions ?? ["cli"];
  if (!Array.isArray(actions) || actions.length > 2 || actions.some(action => action !== "native" && action !== "cli")) fail("CLUSTER_CAPABILITY_INVALID", "动作表面无效");
  if (item.resources !== undefined && typeof item.resources !== "boolean" || item.prompts !== undefined && typeof item.prompts !== "boolean") fail("CLUSTER_CAPABILITY_INVALID", "资源或提示词表面无效");
  return { actions: [...new Set(actions as Array<"native" | "cli">)], resources: item.resources === true, prompts: item.prompts === true };
}
function tokenMatches(stored: string, supplied: unknown) {
  return typeof supplied === "string" && supplied.length >= 16 && timingSafeEqual(Buffer.from(stored, "hex"), Buffer.from(digest(supplied), "hex"));
}

/** AsyncStateDatabase-backed registry for non-desktop MCP/OpenAPI/GraphQL projections. */
export class ClusterCapabilityRegistry {
  constructor(private readonly db: AsyncStateDatabase, private readonly clock: Clock = new SystemClock()) {}

  async open() {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS cluster_capability_projections (
        projection_id VARCHAR(192) PRIMARY KEY, cluster_id VARCHAR(192) NOT NULL, node_id VARCHAR(192) NOT NULL,
        machine_id VARCHAR(192) NOT NULL, runtime_id VARCHAR(192) NOT NULL, source_id VARCHAR(192) NOT NULL,
        protocol VARCHAR(16) NOT NULL, source_revision VARCHAR(255) NOT NULL, source_generation VARCHAR(192) NOT NULL,
        catalog_digest VARCHAR(255) NOT NULL, lifecycle_ref VARCHAR(255) NOT NULL, surfaces_json TEXT NOT NULL,
        endpoint TEXT NOT NULL, relay_token_digest VARCHAR(255) NOT NULL, relay_token TEXT NOT NULL,
        status VARCHAR(16) NOT NULL, last_seen VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL,
        lease_expires_at VARCHAR(64), connection_epoch INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS cluster_capability_projection_scope ON cluster_capability_projections(cluster_id,status);
      CREATE TABLE IF NOT EXISTS cluster_capability_leases (
        projection_id VARCHAR(192) PRIMARY KEY, cluster_id VARCHAR(192) NOT NULL, machine_id VARCHAR(192) NOT NULL,
        runtime_id VARCHAR(192) NOT NULL, holder_id VARCHAR(192) NOT NULL, kind VARCHAR(16) NOT NULL,
        epoch INTEGER NOT NULL, token_digest VARCHAR(255) NOT NULL, expires_at VARCHAR(64) NOT NULL,
        created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cluster_capability_events (
        id VARCHAR(192) PRIMARY KEY, at VARCHAR(64) NOT NULL, kind VARCHAR(64) NOT NULL,
        projection_id VARCHAR(192) NOT NULL, cluster_id VARCHAR(192) NOT NULL, node_id VARCHAR(192),
        machine_id VARCHAR(192), runtime_id VARCHAR(192), source_id VARCHAR(192), source_revision VARCHAR(255),
        source_generation VARCHAR(192), epoch INTEGER
      );
      CREATE INDEX IF NOT EXISTS cluster_capability_events_scope ON cluster_capability_events(cluster_id,at,id);
    `);
    return this;
  }

  private async row(projectionId: string) { return this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(id(projectionId, "projectionId")); }
  private project(row: ProjectionRow): ClusterCapabilityProjection {
    return { projectionId: row.projection_id, clusterId: row.cluster_id, nodeId: row.node_id, machineId: row.machine_id, runtimeId: row.runtime_id,
      sourceId: row.source_id, protocol: row.protocol, sourceRevision: row.source_revision, sourceGeneration: row.source_generation,
      catalogDigest: row.catalog_digest, lifecycleRef: row.lifecycle_ref, surfaces: JSON.parse(row.surfaces_json), status: row.status,
      lastSeen: row.last_seen, updatedAt: row.updated_at, ...(row.lease_expires_at ? { leaseExpiresAt: row.lease_expires_at } : {}), connectionEpoch: Number(row.connection_epoch) };
  }
  private relay(row: ProjectionRow): ClusterCapabilityRelayRegistration { return { ...this.project(row), endpoint: row.endpoint, token: row.relay_token }; }
  private async event(input: Omit<ClusterCapabilityEvent, "id" | "at"> & { at?: string }, db = this.db) {
    const at = input.at ?? this.clock.now().toISOString();
    await db.query(`INSERT INTO cluster_capability_events(id,at,kind,projection_id,cluster_id,node_id,machine_id,runtime_id,source_id,source_revision,source_generation,epoch)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUuid(), at, input.kind, input.projectionId, input.clusterId, input.nodeId ?? null, input.machineId ?? null,
      input.runtimeId ?? null, input.sourceId ?? null, input.sourceRevision ?? null, input.sourceGeneration ?? null, input.epoch ?? null);
  }
  private async active(projectionId: string) {
    const row = required(await this.row(projectionId), "CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
    if (row.status !== "active") fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
    if (row.lease_expires_at && Date.parse(row.lease_expires_at) <= this.clock.now().getTime()) { await this.sweep(); fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影已过期"); }
    return row;
  }

  async register(input: ClusterCapabilityRegistrationInput): Promise<ClusterCapabilityRegistration> {
    const projectionId = id(input.projectionId, "projectionId"), clusterId = id(input.clusterId, "clusterId"), nodeId = id(input.nodeId, "nodeId");
    const machineId = id(input.machineId, "machineId"), runtimeId = id(input.runtimeId, "runtimeId"), sourceId = id(input.sourceId, "sourceId");
    if (!(["mcp", "openapi", "graphql"] as string[]).includes(input.protocol)) fail("CLUSTER_CAPABILITY_INVALID", "协议无效");
    const sourceRevision = revision(input.sourceRevision, "sourceRevision"), sourceGeneration = id(input.sourceGeneration, "sourceGeneration");
    const catalogDigest = revision(input.catalogDigest, "catalogDigest");
    if (typeof input.lifecycleRef !== "string" || !digestPattern.test(input.lifecycleRef)) fail("CLUSTER_CAPABILITY_INVALID", "lifecycleRef 无效");
    const relayEndpoint = endpoint(input.endpoint), nextSurfaces = surfaces(input.surfaces), now = this.clock.now().toISOString();
    const lastSeen = input.lastSeen ?? now;
    if (!Number.isFinite(Date.parse(lastSeen))) fail("CLUSTER_CAPABILITY_INVALID", "lastSeen 无效");
    const authToken = input.authToken ?? randomBearerToken(), ttl = Math.trunc(input.leaseTtlMs ?? 30_000);
    if (!Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > 120_000) fail("CLUSTER_CAPABILITY_INVALID", "投影租约期限无效");
    const expires = new Date(this.clock.now().getTime() + ttl).toISOString();
    let result!: ClusterCapabilityProjection;
    await this.db.transaction(async tx => {
      const previous = await tx.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(projectionId);
      const changed = previous && JSON.stringify([previous.cluster_id, previous.node_id, previous.machine_id, previous.runtime_id, previous.source_id, previous.protocol,
        previous.source_revision, previous.source_generation, previous.catalog_digest, previous.lifecycle_ref, previous.surfaces_json, previous.endpoint])
        !== JSON.stringify([clusterId, nodeId, machineId, runtimeId, sourceId, input.protocol, sourceRevision, sourceGeneration, catalogDigest, input.lifecycleRef, JSON.stringify(nextSurfaces), relayEndpoint]);
      const epoch = Number(previous?.connection_epoch ?? 0) + (previous ? (changed ? 1 : 0) : 1);
      if (previous && changed) await tx.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(projectionId);
      await tx.query(`INSERT INTO cluster_capability_projections
        (projection_id,cluster_id,node_id,machine_id,runtime_id,source_id,protocol,source_revision,source_generation,catalog_digest,lifecycle_ref,surfaces_json,endpoint,relay_token_digest,relay_token,status,last_seen,updated_at,lease_expires_at,connection_epoch)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(projection_id) DO UPDATE SET cluster_id=excluded.cluster_id,node_id=excluded.node_id,
        machine_id=excluded.machine_id,runtime_id=excluded.runtime_id,source_id=excluded.source_id,protocol=excluded.protocol,source_revision=excluded.source_revision,
        source_generation=excluded.source_generation,catalog_digest=excluded.catalog_digest,lifecycle_ref=excluded.lifecycle_ref,surfaces_json=excluded.surfaces_json,
        endpoint=excluded.endpoint,relay_token_digest=excluded.relay_token_digest,relay_token=excluded.relay_token,status='active',last_seen=excluded.last_seen,
        updated_at=excluded.updated_at,lease_expires_at=excluded.lease_expires_at,connection_epoch=excluded.connection_epoch`).run(
          projectionId, clusterId, nodeId, machineId, runtimeId, sourceId, input.protocol, sourceRevision, sourceGeneration, catalogDigest, input.lifecycleRef,
          JSON.stringify(nextSurfaces), relayEndpoint, digest(authToken), authToken, "active", lastSeen, now, expires, epoch);
      result = this.project((await tx.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(projectionId))!);
      await this.event({ kind: previous ? "projection_heartbeat" : "projection_registered", projectionId, clusterId, nodeId, machineId, runtimeId, sourceId, sourceRevision, sourceGeneration, epoch, at: now }, tx);
    });
    return { projection: result, authToken };
  }

  async heartbeat(projectionId: string, authToken: string, patch: Partial<Pick<ClusterCapabilityRegistrationInput, "sourceRevision" | "sourceGeneration" | "catalogDigest" | "lifecycleRef" | "surfaces" | "endpoint">> = {}) {
    const current = required(await this.row(projectionId), "CLUSTER_CAPABILITY_FORBIDDEN", "能力投影凭据无效");
    if (current.status !== "active" || !tokenMatches(current.relay_token_digest, authToken)) fail("CLUSTER_CAPABILITY_FORBIDDEN", "能力投影凭据无效");
    const registration = await this.register({ projectionId: current.projection_id, clusterId: current.cluster_id, nodeId: current.node_id, machineId: current.machine_id,
      runtimeId: current.runtime_id, sourceId: current.source_id, protocol: current.protocol, sourceRevision: patch.sourceRevision ?? current.source_revision,
      sourceGeneration: patch.sourceGeneration ?? current.source_generation, catalogDigest: patch.catalogDigest ?? current.catalog_digest, lifecycleRef: patch.lifecycleRef ?? current.lifecycle_ref,
      surfaces: patch.surfaces ?? JSON.parse(current.surfaces_json), endpoint: patch.endpoint ?? current.endpoint, authToken });
    return registration.projection;
  }
  async get(projectionId: string) { const row = await this.row(projectionId); return row ? this.project(row) : undefined; }
  async revoke(projectionId: string) {
    const row = required(await this.row(projectionId), "CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
    if (row.status === "revoked") fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
    const at = this.clock.now().toISOString();
    await this.db.transaction(async tx => { await tx.query("UPDATE cluster_capability_projections SET status='revoked',updated_at=?,lease_expires_at=NULL WHERE projection_id=?").run(at, projectionId);
      await tx.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(projectionId);
      await this.event({ kind: "projection_revoked", projectionId, clusterId: row.cluster_id, nodeId: row.node_id, machineId: row.machine_id, runtimeId: row.runtime_id, sourceId: row.source_id, at }, tx); });
    return true;
  }
  async list(clusterId?: string) {
    if (clusterId !== undefined) id(clusterId, "clusterId"); await this.sweep();
    const rows = clusterId === undefined ? await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE status='active' ORDER BY updated_at,projection_id").all()
      : await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE cluster_id=? AND status='active' ORDER BY updated_at,projection_id").all(clusterId);
    return rows.map(row => this.project(row));
  }
  async listRelayRegistrations(clusterId?: string) {
    if (clusterId !== undefined) id(clusterId, "clusterId"); await this.sweep();
    const rows = clusterId === undefined ? await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE status='active' ORDER BY updated_at,projection_id").all()
      : await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE cluster_id=? AND status='active' ORDER BY updated_at,projection_id").all(clusterId);
    return rows.map(row => this.relay(row));
  }
  async sweep(at = this.clock.now().toISOString()) {
    const expired = await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE status='active' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?").all(at);
    for (const row of expired) await this.db.transaction(async tx => { await tx.query("UPDATE cluster_capability_projections SET status='expired',updated_at=?,lease_expires_at=NULL WHERE projection_id=? AND status='active'").run(at, row.projection_id);
      await tx.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(row.projection_id); await this.event({ kind: "projection_expired", projectionId: row.projection_id, clusterId: row.cluster_id, nodeId: row.node_id, machineId: row.machine_id, runtimeId: row.runtime_id, sourceId: row.source_id, at }, tx); });
    const leases = await this.db.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE expires_at<=?").all(at);
    for (const lease of leases) { await this.db.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(lease.projection_id); await this.event({ kind: "lease_expired", projectionId: lease.projection_id, clusterId: lease.cluster_id, machineId: lease.machine_id, runtimeId: lease.runtime_id, epoch: lease.epoch, at }); }
    return { projections: expired.length, leases: leases.length };
  }
  async acquireLease(projectionId: string, input: { holderId: string; kind?: ClusterCapabilityLease["kind"]; ttlMs?: number }): Promise<ClusterCapabilityLeaseGrant> {
    const row = await this.active(projectionId), holderId = id(input.holderId, "holderId"), kind = input.kind ?? "service", ttl = Math.trunc(input.ttlMs ?? 30_000);
    if (!["agent", "human", "service"].includes(kind) || !Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > 120_000) fail("CLUSTER_CAPABILITY_LEASE_INVALID", "能力租约参数无效");
    await this.sweep(); const existing = await this.db.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(projectionId);
    if (existing && existing.holder_id !== holderId) fail("CLUSTER_CAPABILITY_LEASE_HELD", "能力投影已被其他控制者占用");
    const now = this.clock.now(), at = now.toISOString(), expiresAt = new Date(now.getTime() + ttl).toISOString(), token = randomBearerToken(), epoch = Number(existing?.epoch ?? 0) + 1;
    await this.db.transaction(async tx => { await tx.query(`INSERT INTO cluster_capability_leases(projection_id,cluster_id,machine_id,runtime_id,holder_id,kind,epoch,token_digest,expires_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(projection_id) DO UPDATE SET holder_id=excluded.holder_id,kind=excluded.kind,epoch=excluded.epoch,token_digest=excluded.token_digest,expires_at=excluded.expires_at,updated_at=excluded.updated_at`).run(
        projectionId, row.cluster_id, row.machine_id, row.runtime_id, holderId, kind, epoch, digest(token), expiresAt, at, at);
      await this.event({ kind: "lease_acquired", projectionId, clusterId: row.cluster_id, machineId: row.machine_id, runtimeId: row.runtime_id, epoch, at }, tx); });
    return { lease: { projectionId, clusterId: row.cluster_id, machineId: row.machine_id, runtimeId: row.runtime_id, holderId, kind, epoch, expiresAt }, token };
  }
  async renewLease(projectionId: string, input: { holderId: string; epoch: number; token: string; ttlMs?: number }) {
    const row = await this.active(projectionId), lease = required(await this.db.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(projectionId), "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效"), ttl = Math.trunc(input.ttlMs ?? 30_000);
    if (lease.holder_id !== id(input.holderId, "holderId") || lease.epoch !== input.epoch || !tokenMatches(lease.token_digest, input.token)
      || !Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > 120_000) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
    const expiresAt = new Date(this.clock.now().getTime() + ttl).toISOString(); await this.db.query("UPDATE cluster_capability_leases SET expires_at=?,updated_at=? WHERE projection_id=?").run(expiresAt, this.clock.now().toISOString(), projectionId);
    await this.event({ kind: "lease_renewed", projectionId, clusterId: row.cluster_id, machineId: row.machine_id, runtimeId: row.runtime_id, epoch: lease.epoch });
    return { projectionId, clusterId: lease.cluster_id, machineId: lease.machine_id, runtimeId: lease.runtime_id, holderId: lease.holder_id, kind: lease.kind, epoch: lease.epoch, expiresAt } as ClusterCapabilityLease;
  }
  async releaseLease(projectionId: string, input: { holderId: string; epoch: number; token: string }) {
    const row = required(await this.row(projectionId), "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效"), lease = required(await this.db.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(projectionId), "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
    if (lease.holder_id !== id(input.holderId, "holderId") || lease.epoch !== input.epoch || !tokenMatches(lease.token_digest, input.token)) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
    await this.db.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(projectionId); await this.event({ kind: "lease_released", projectionId, clusterId: row.cluster_id, machineId: row.machine_id, runtimeId: row.runtime_id, epoch: lease.epoch });
  }
  async listEvents(input: { clusterId?: string; projectionId?: string; limit?: number; after?: string } = {}) {
    if (input.clusterId !== undefined) id(input.clusterId, "clusterId"); if (input.projectionId !== undefined) id(input.projectionId, "projectionId");
    const limit = Math.max(1, Math.min(1000, Math.trunc(input.limit ?? 100))), clauses: string[] = [], args: unknown[] = [];
    if (input.clusterId) { clauses.push("cluster_id=?"); args.push(input.clusterId); } if (input.projectionId) { clauses.push("projection_id=?"); args.push(input.projectionId); }
    if (input.after) {
      const cursor = await this.db.query<{ rowid: number }>("SELECT rowid FROM cluster_capability_events WHERE id=?").get(input.after);
      const checkedCursor = required(cursor, "CLUSTER_CAPABILITY_EVENT_INVALID", "事件游标不存在");
      clauses.push("rowid>?"); args.push(checkedCursor.rowid);
    }
    const rows = await this.db.query<any>(`SELECT rowid,* FROM cluster_capability_events ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY rowid LIMIT ?`).all(...args, limit);
    return rows.map((row: any) => ({ id: row.id, at: row.at, kind: row.kind, projectionId: row.projection_id, clusterId: row.cluster_id,
      ...(row.node_id && { nodeId: row.node_id }), ...(row.machine_id && { machineId: row.machine_id }), ...(row.runtime_id && { runtimeId: row.runtime_id }),
      ...(row.source_id && { sourceId: row.source_id }), ...(row.source_revision && { sourceRevision: row.source_revision }), ...(row.source_generation && { sourceGeneration: row.source_generation }),
      ...(row.epoch !== null && { epoch: Number(row.epoch) }) })) as ClusterCapabilityEvent[];
  }
}

export const clusterCapabilityApiPath = /^\/api\/(?:v1|async)\/capabilities\/(register|heartbeat|revoke|projections|relay-projections|events|lease\/(?:acquire|renew|release))$/;
export async function handleClusterCapabilityApi(request: Request, registry: ClusterCapabilityRegistry, admin: boolean) {
  const match = clusterCapabilityApiPath.exec(new URL(request.url).pathname); if (!match) return Response.json({ code: "NOT_FOUND" }, { status: 404 });
  const operation = match[1], listing = ["projections", "relay-projections", "events"].includes(operation) && request.method === "GET";
  if (request.method !== "POST" && !listing) return Response.json({ code: "METHOD_NOT_ALLOWED" }, { status: 405 });
  const body = listing ? {} : await request.json().catch(() => undefined); if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ code: "CLUSTER_CAPABILITY_REQUEST_INVALID" }, { status: 400 });
  try {
    const value = body as Record<string, unknown>;
    if (operation === "register") { if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 }); return Response.json(await registry.register(value as unknown as ClusterCapabilityRegistrationInput), { status: 201 }); }
    if (operation === "heartbeat") return Response.json(await registry.heartbeat(String(value.projectionId ?? ""), String(value.authToken ?? ""), value.patch as any));
    if (operation === "revoke") { if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 }); return Response.json({ removed: await registry.revoke(String(value.projectionId ?? "")) }); }
    if (operation === "projections") {
      if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 });
      return Response.json({ projections: await registry.list(new URL(request.url).searchParams.get("clusterId") ?? undefined) });
    }
    if (operation === "relay-projections") { if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 }); return Response.json({ projections: await registry.listRelayRegistrations(new URL(request.url).searchParams.get("clusterId") ?? undefined) }); }
    if (operation === "events") { if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 }); return Response.json({ events: await registry.listEvents({ clusterId: new URL(request.url).searchParams.get("clusterId") ?? undefined }) }); }
    if (operation === "lease/acquire") return Response.json(await registry.acquireLease(String(value.projectionId ?? ""), value as any), { status: 201 });
    if (operation === "lease/renew") return Response.json(await registry.renewLease(String(value.projectionId ?? ""), value as any));
    if (operation === "lease/release") { await registry.releaseLease(String(value.projectionId ?? ""), value as any); return Response.json({ ok: true }); }
    return Response.json({ code: "CLUSTER_CAPABILITY_REQUEST_INVALID" }, { status: 400 });
  } catch (error) { return Response.json({ code: error instanceof FactoryError ? error.code : "CLUSTER_CAPABILITY_REQUEST_INVALID", message: error instanceof Error ? error.message : String(error) }, { status: 409 }); }
}
