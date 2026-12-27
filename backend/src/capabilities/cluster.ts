import { createHash, timingSafeEqual } from "node:crypto";
import { FactoryError } from "../legacy/errors";
import { canonicalBytes, digestBytes, randomBearerToken, randomUuid, SystemClock, type Clock } from "../legacy/foundation";
import { asyncTableColumns, type AsyncStateDatabase } from "../state-database";
import { validate, type Obj, type Provider, type Resource, type Prompt } from "./common";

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
  | "lease_acquired" | "lease_renewed" | "lease_released" | "lease_expired" | "relay_reconciled";
export type ClusterCapabilityEvent = { id: string; at: string; kind: ClusterCapabilityEventKind; projectionId: string; clusterId: string;
  nodeId?: string; machineId?: string; runtimeId?: string; sourceId?: string; sourceRevision?: string; sourceGeneration?: string; epoch?: number;
  requestId?: string; actionId?: string; reconciliationId?: string; evidenceDigest?: string; reconciliationDigest?: string };
export type ClusterCapabilityRelayOperation = "catalog" | "call" | "resource.read" | "resource.subscribe" | "resource.unsubscribe" | "prompt.get";
export type ClusterCapabilityRelayRequest = {
  operation: ClusterCapabilityRelayOperation; projectionId: string; clusterId: string; nodeId: string; machineId: string;
  runtimeId: string; sourceId: string; sourceRevision: string; sourceGeneration: string; catalogDigest: string; lifecycleRef: string; connectionEpoch: number;
  authToken?: string; requestId?: string; actionId?: string; surface?: "native" | "cli"; input?: Obj; revision?: string;
  uri?: string; promptName?: string; lease?: { holderId: string; epoch: number; token: string };
};
export type ClusterCapabilityReconciliationEvidence = {
  sourceId: string; machineId: string; actionId: string; inputDigest: string;
  sourceGeneration: string; connectionEpoch: number; resultDigest: string; sourceRevision?: string; observedAt?: string; payload?: unknown;
};
export type ClusterCapabilityReconcileInput = {
  requestId: string; actionId: string; input: Obj; reconciliationId: string; reconcilerId: string;
  state: "returned" | "failed"; result?: unknown; errorCode?: string; evidence: ClusterCapabilityReconciliationEvidence;
};
export type ClusterCapabilityReconcileRequest = ClusterCapabilityReconcileInput & {
  projectionId: string; clusterId: string; nodeId: string; machineId: string; runtimeId: string;
  sourceId: string; sourceRevision: string; sourceGeneration: string;
  catalogDigest: string; lifecycleRef: string; connectionEpoch: number; authToken?: string;
};
export type ClusterCapabilityRelayCatalog = {
  actions: Array<{ name: string; description: string; input: Obj; effect?: "read" | "write"; revision?: string }>;
  resources: Resource[]; prompts: Prompt[]; catalogDigest: string;
};
export type ClusterCapabilityTargetResolver = (projection: ClusterCapabilityProjection, operation: ClusterCapabilityRelayOperation) => Promise<Provider | undefined> | Provider | undefined;
export type ClusterCapabilityProjectionResolver = (projection: import("./common").ClusterCapabilityProjectionRef) => Promise<ClusterCapabilityRelayClient> | ClusterCapabilityRelayClient;
export type ClusterCapabilityRelayLease = { projectionId: string; holderId: string; epoch: number; token: string; expiresAt: string };
export type ClusterCapabilityRelayClient = {
  connectionEpoch?: number;
  leaseTtlMs?: number;
  registration?: ClusterCapabilityProjection;
  relay: (request: Omit<ClusterCapabilityRelayRequest, "authToken">) => Promise<unknown>;
  reconcile?: (input: ClusterCapabilityReconcileInput) => Promise<unknown>;
  acquireLease?: (input?: { holderId?: string; ttlMs?: number }) => Promise<ClusterCapabilityRelayLease>;
  renewLease?: (lease: ClusterCapabilityRelayLease, ttlMs?: number) => Promise<ClusterCapabilityRelayLease>;
  releaseLease?: (lease: ClusterCapabilityRelayLease) => Promise<void>;
};
export type ClusterCapabilityRegistrationInput = Omit<ClusterCapabilityProjection, "status" | "lastSeen" | "updatedAt" | "leaseExpiresAt" | "connectionEpoch" | "projectionId" | "surfaces"> & {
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
const valueDigest = (value: unknown) => digestBytes(canonicalBytes(value));
const fail = (code: string, message: string): never => { throw new FactoryError(code, message); };
const required = <T>(value: T | null | undefined, code: string, message: string): T => {
  if (value == null) throw new FactoryError(code, message);
  return value;
};
function matchesProjection(registration: ClusterCapabilityProjection, projection: import("./common").ClusterCapabilityProjectionRef) {
  return registration.projectionId === projection.projectionId
    && registration.clusterId === projection.clusterId
    && registration.nodeId === projection.nodeId
    && registration.runtimeId === projection.runtimeId
    && registration.sourceRevision === projection.sourceRevision
    && registration.sourceGeneration === projection.sourceGeneration
    && registration.lifecycleRef === projection.lifecycleRef
    && (projection.machineId === undefined || registration.machineId === projection.machineId)
    && (projection.sourceId === undefined || registration.sourceId === projection.sourceId)
    && (projection.catalogDigest === undefined || registration.catalogDigest === projection.catalogDigest)
    && (projection.connectionEpoch === undefined || registration.connectionEpoch === projection.connectionEpoch);
}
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
  constructor(private readonly db: AsyncStateDatabase, private readonly clock: Clock = new SystemClock(),
    private readonly targetResolver?: ClusterCapabilityTargetResolver) {}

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
        source_generation VARCHAR(192), epoch INTEGER, request_id VARCHAR(255), action_id VARCHAR(255),
        reconciliation_id VARCHAR(192), evidence_digest VARCHAR(255), reconciliation_digest VARCHAR(255)
      );
      CREATE INDEX IF NOT EXISTS cluster_capability_events_scope ON cluster_capability_events(cluster_id,at,id);
      CREATE TABLE IF NOT EXISTS cluster_capability_relay_calls (
        projection_id VARCHAR(192) NOT NULL, request_id VARCHAR(255) NOT NULL,
        action_id VARCHAR(255) NOT NULL, input_digest VARCHAR(255) NOT NULL,
        status VARCHAR(16) NOT NULL, result_json TEXT, receipt_json TEXT, error_code VARCHAR(96), reconciliation_id VARCHAR(192),
        reconciler_id VARCHAR(192), evidence_digest VARCHAR(255), reconciliation_digest VARCHAR(255),
        created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL, PRIMARY KEY (projection_id, request_id)
      );
    `);
    const relayColumns = await asyncTableColumns(this.db, "cluster_capability_relay_calls");
    const migrations: Array<[string, string]> = [
      ["receipt_json", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN receipt_json TEXT"],
      ["error_code", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN error_code VARCHAR(96)"],
      ["reconciliation_id", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN reconciliation_id VARCHAR(192)"],
      ["reconciler_id", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN reconciler_id VARCHAR(192)"],
      ["evidence_digest", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN evidence_digest VARCHAR(255)"],
      ["reconciliation_digest", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN reconciliation_digest VARCHAR(255)"],
      ["source_generation", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN source_generation VARCHAR(192)"],
      ["connection_epoch", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN connection_epoch INTEGER"],
      ["lease_epoch", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN lease_epoch INTEGER"],
      ["lease_holder_id", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN lease_holder_id VARCHAR(192)"],
      ["lease_token_digest", "ALTER TABLE cluster_capability_relay_calls ADD COLUMN lease_token_digest VARCHAR(255)"],
    ];
    for (const [column, statement] of migrations) if (!relayColumns.has(column)) await this.db.exec(statement);
    const eventColumns = await asyncTableColumns(this.db, "cluster_capability_events");
    const eventMigrations: Array<[string, string]> = [
      ["request_id", "ALTER TABLE cluster_capability_events ADD COLUMN request_id VARCHAR(255)"],
      ["action_id", "ALTER TABLE cluster_capability_events ADD COLUMN action_id VARCHAR(255)"],
      ["reconciliation_id", "ALTER TABLE cluster_capability_events ADD COLUMN reconciliation_id VARCHAR(192)"],
      ["evidence_digest", "ALTER TABLE cluster_capability_events ADD COLUMN evidence_digest VARCHAR(255)"],
      ["reconciliation_digest", "ALTER TABLE cluster_capability_events ADD COLUMN reconciliation_digest VARCHAR(255)"],
    ];
    for (const [column, statement] of eventMigrations) if (!eventColumns.has(column)) await this.db.exec(statement);
    return this;
  }

  private async row(projectionId: string) { return this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(id(projectionId, "projectionId")); }
  private project(row: ProjectionRow): ClusterCapabilityProjection {
    return { projectionId: row.projection_id, clusterId: row.cluster_id, nodeId: row.node_id, machineId: row.machine_id, runtimeId: row.runtime_id,
      sourceId: row.source_id, protocol: row.protocol, sourceRevision: row.source_revision, sourceGeneration: row.source_generation,
      catalogDigest: row.catalog_digest, lifecycleRef: row.lifecycle_ref, surfaces: JSON.parse(row.surfaces_json), status: row.status,
      lastSeen: row.last_seen, updatedAt: row.updated_at, ...(row.lease_expires_at ? { leaseExpiresAt: row.lease_expires_at } : {}), connectionEpoch: Number(row.connection_epoch) };
  }
  private relayRegistration(row: ProjectionRow): ClusterCapabilityRelayRegistration { return { ...this.project(row), endpoint: row.endpoint, token: row.relay_token }; }
  private async event(input: Omit<ClusterCapabilityEvent, "id" | "at"> & { at?: string }, db = this.db) {
    const at = input.at ?? this.clock.now().toISOString();
    await db.query(`INSERT INTO cluster_capability_events(id,at,kind,projection_id,cluster_id,node_id,machine_id,runtime_id,source_id,source_revision,source_generation,epoch,request_id,action_id,reconciliation_id,evidence_digest,reconciliation_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUuid(), at, input.kind, input.projectionId, input.clusterId, input.nodeId ?? null, input.machineId ?? null,
      input.runtimeId ?? null, input.sourceId ?? null, input.sourceRevision ?? null, input.sourceGeneration ?? null, input.epoch ?? null, input.requestId ?? null,
      input.actionId ?? null, input.reconciliationId ?? null, input.evidenceDigest ?? null, input.reconciliationDigest ?? null);
  }
  private async active(projectionId: string) {
    const row = required(await this.row(projectionId), "CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
    if (row.status !== "active") fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
    if (row.lease_expires_at && Date.parse(row.lease_expires_at) <= this.clock.now().getTime()) { await this.sweep(); fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影已过期"); }
    return row;
  }
  async authorizeRelay(projectionId: string, authToken: string) {
    const row = await this.active(projectionId);
    if (!tokenMatches(row.relay_token_digest, authToken)) fail("CLUSTER_CAPABILITY_RELAY_UNAUTHORIZED", "能力中继凭据无效");
    return true;
  }

  async register(input: ClusterCapabilityRegistrationInput): Promise<ClusterCapabilityRegistration> {
    const projectionId = id(input.projectionId, "projectionId"), clusterId = id(input.clusterId, "clusterId"), nodeId = id(input.nodeId, "nodeId");
    const machineId = id(input.machineId, "machineId"), runtimeId = id(input.runtimeId, "runtimeId"), sourceId = id(input.sourceId, "sourceId");
    if (!(["mcp", "openapi", "graphql"] as string[]).includes(input.protocol)) fail("CLUSTER_CAPABILITY_INVALID", "协议无效");
    const sourceRevision = revision(input.sourceRevision, "sourceRevision"), sourceGeneration = id(input.sourceGeneration, "sourceGeneration");
    if (typeof input.catalogDigest !== "string" || !digestPattern.test(input.catalogDigest)) fail("CLUSTER_CAPABILITY_INVALID", "catalogDigest 无效");
    const catalogDigest = input.catalogDigest;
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
      // Revocation is terminal. A heartbeat that read the row before revoke
      // must not be able to call register afterwards and resurrect it.
      if (previous?.status === "revoked") fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
      const changed = previous && (previous.status !== "active" || JSON.stringify([previous.cluster_id, previous.node_id, previous.machine_id, previous.runtime_id, previous.source_id, previous.protocol,
        previous.source_revision, previous.source_generation, previous.catalog_digest, previous.lifecycle_ref, previous.surfaces_json, previous.endpoint])
        !== JSON.stringify([clusterId, nodeId, machineId, runtimeId, sourceId, input.protocol, sourceRevision, sourceGeneration, catalogDigest, input.lifecycleRef, JSON.stringify(nextSurfaces), relayEndpoint]));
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
  /** Expire every capability projection owned by a suspect cluster node while
   * preserving the registration row for audited reconnect and epoch fencing. */
  async expireByNode(nodeId: string, reason = "cluster_node_unavailable") {
    const rows = await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE node_id=? AND status='active'").all(nodeId);
    const at = this.clock.now().toISOString();
    for (const row of rows) await this.db.transaction(async tx => {
      await tx.query("UPDATE cluster_capability_projections SET status='expired',updated_at=?,lease_expires_at=NULL WHERE projection_id=? AND status='active'").run(at, row.projection_id);
      await tx.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(row.projection_id);
      await this.event({ kind: "projection_expired", projectionId: row.projection_id, clusterId: row.cluster_id, nodeId: row.node_id,
        machineId: row.machine_id, runtimeId: row.runtime_id, sourceId: row.source_id, at }, tx);
    });
    return { projections: rows.length, reason };
  }
  /** Terminally revoke every capability projection owned by a node. */
  async revokeByNode(nodeId: string, reason = "cluster_node_revoked") {
    const rows = await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE node_id=? AND status<>'revoked'").all(nodeId);
    for (const row of rows) await this.revoke(row.projection_id);
    return { projections: rows.length, reason };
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
    return rows.map(row => this.relayRegistration(row));
  }
  async sweep(at = this.clock.now().toISOString()) {
    const expired = await this.db.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE status='active' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?").all(at);
    let expiredProjectionCount = 0;
    for (const row of expired) await this.db.transaction(async tx => {
      const changed = await tx.query("UPDATE cluster_capability_projections SET status='expired',updated_at=?,lease_expires_at=NULL WHERE projection_id=? AND status='active' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?").run(at, row.projection_id, at);
      if (!(changed.changes ?? 0)) return;
      expiredProjectionCount += 1;
      // The projection transition is guarded by its expiry predicate and runs
      // in the same transaction. Once it succeeds, every lease attached to
      // that terminal projection is stale and may be removed together.
      await tx.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(row.projection_id);
      await this.event({ kind: "projection_expired", projectionId: row.projection_id, clusterId: row.cluster_id, nodeId: row.node_id, machineId: row.machine_id, runtimeId: row.runtime_id, sourceId: row.source_id, at }, tx);
    });
    const leases = await this.db.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE expires_at<=?").all(at);
    let expiredLeaseCount = 0;
    for (const lease of leases) {
      const changed = await this.db.query("DELETE FROM cluster_capability_leases WHERE projection_id=? AND epoch=? AND holder_id=? AND token_digest=? AND expires_at<=?")
        .run(lease.projection_id, lease.epoch, lease.holder_id, lease.token_digest, at);
      if (!(changed.changes ?? 0)) continue;
      expiredLeaseCount += 1;
      await this.event({ kind: "lease_expired", projectionId: lease.projection_id, clusterId: lease.cluster_id, machineId: lease.machine_id, runtimeId: lease.runtime_id, epoch: lease.epoch, at });
    }
    return { projections: expiredProjectionCount, leases: expiredLeaseCount };
  }
  async acquireLease(projectionId: string, input: { holderId: string; kind?: ClusterCapabilityLease["kind"]; ttlMs?: number }): Promise<ClusterCapabilityLeaseGrant> {
    const row = await this.active(projectionId), holderId = id(input.holderId, "holderId"), kind = input.kind ?? "service", ttl = Math.trunc(input.ttlMs ?? 30_000);
    if (!["agent", "human", "service"].includes(kind) || !Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > 120_000) fail("CLUSTER_CAPABILITY_LEASE_INVALID", "能力租约参数无效");
    const now = this.clock.now(), at = now.toISOString(), expiresAt = new Date(now.getTime() + ttl).toISOString(), token = randomBearerToken();
    // Lease acquisition is one serialized transaction. A read followed by an
    // upsert allowed two concurrent holders to both observe an empty slot and
    // let the later write silently replace the first holder.
    let epoch = 0;
    let currentRow = row;
    await this.db.transaction(async tx => {
      // Re-read the projection inside the same transaction as the lease write.
      // A revoke or expiry may have committed after the optimistic `active`
      // check above. Never create a lease for that terminal projection.
      const current = await tx.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(projectionId);
      if (!current || current.status !== "active"
        || current.lease_expires_at && Date.parse(current.lease_expires_at) <= now.getTime()) {
        throw new FactoryError("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
      }
      currentRow = current;
      const existing = await tx.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(projectionId);
      if (existing && Date.parse(existing.expires_at) <= now.getTime()) {
        await tx.query("DELETE FROM cluster_capability_leases WHERE projection_id=?").run(projectionId);
        await this.event({ kind: "lease_expired", projectionId, clusterId: current.cluster_id, machineId: current.machine_id, runtimeId: current.runtime_id, epoch: existing.epoch, at }, tx);
      } else if (existing && existing.holder_id !== holderId) {
        throw new FactoryError("CLUSTER_CAPABILITY_LEASE_HELD", "能力投影已被其他控制者占用");
      }
      epoch = Number(existing?.epoch ?? 0) + 1;
      await tx.query(`INSERT INTO cluster_capability_leases(projection_id,cluster_id,machine_id,runtime_id,holder_id,kind,epoch,token_digest,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(projection_id) DO UPDATE SET holder_id=excluded.holder_id,kind=excluded.kind,epoch=excluded.epoch,token_digest=excluded.token_digest,expires_at=excluded.expires_at,updated_at=excluded.updated_at`).run(
          projectionId, current.cluster_id, current.machine_id, current.runtime_id, holderId, kind, epoch, digest(token), expiresAt, at, at);
      await this.event({ kind: "lease_acquired", projectionId, clusterId: current.cluster_id, machineId: current.machine_id, runtimeId: current.runtime_id, epoch, at }, tx);
    });
    return { lease: { projectionId, clusterId: currentRow.cluster_id, machineId: currentRow.machine_id, runtimeId: currentRow.runtime_id, holderId, kind, epoch, expiresAt }, token };
  }
  async renewLease(projectionId: string, input: { holderId: string; epoch: number; token: string; ttlMs?: number }) {
    const holderId = id(input.holderId, "holderId"), ttl = Math.trunc(input.ttlMs ?? 30_000);
    if (!Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > 120_000) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
    const now = this.clock.now(), at = now.toISOString(), expiresAt = new Date(now.getTime() + ttl).toISOString();
    let result!: ClusterCapabilityLease;
    await this.db.transaction(async tx => {
      const row = required(await tx.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(projectionId), "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      const lease = required(await tx.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(projectionId), "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      if (row.status !== "active" || (row.lease_expires_at && Date.parse(row.lease_expires_at) <= now.getTime())
        || lease.holder_id !== holderId || lease.epoch !== input.epoch || !tokenMatches(lease.token_digest, input.token)
        || Date.parse(lease.expires_at) <= now.getTime()) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      const changed = await tx.query("UPDATE cluster_capability_leases SET expires_at=?,updated_at=? WHERE projection_id=? AND holder_id=? AND epoch=? AND token_digest=? AND expires_at>?")
        .run(expiresAt, at, projectionId, holderId, input.epoch, lease.token_digest, at);
      if ((changed.changes ?? 0) !== 1) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      result = { projectionId, clusterId: lease.cluster_id, machineId: lease.machine_id, runtimeId: lease.runtime_id, holderId: lease.holder_id, kind: lease.kind, epoch: lease.epoch, expiresAt };
      await this.event({ kind: "lease_renewed", projectionId, clusterId: row.cluster_id, machineId: row.machine_id, runtimeId: row.runtime_id, epoch: lease.epoch, at }, tx);
    });
    return result;
  }
  async releaseLease(projectionId: string, input: { holderId: string; epoch: number; token: string }) {
    const holderId = id(input.holderId, "holderId"), now = this.clock.now(), at = now.toISOString();
    await this.db.transaction(async tx => {
      const row = required(await tx.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(projectionId), "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      const lease = required(await tx.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(projectionId), "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      if (lease.holder_id !== holderId || lease.epoch !== input.epoch || !tokenMatches(lease.token_digest, input.token)
        || Date.parse(lease.expires_at) <= now.getTime()) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      const changed = await tx.query("DELETE FROM cluster_capability_leases WHERE projection_id=? AND holder_id=? AND epoch=? AND token_digest=? AND expires_at>?")
        .run(projectionId, holderId, input.epoch, lease.token_digest, at);
      if ((changed.changes ?? 0) !== 1) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
      await this.event({ kind: "lease_released", projectionId, clusterId: row.cluster_id, machineId: row.machine_id, runtimeId: row.runtime_id, epoch: lease.epoch, at }, tx);
    });
  }
  private async relayLease(row: ProjectionRow, lease: ClusterCapabilityRelayRequest["lease"]) {
    const value = required(lease, "CLUSTER_CAPABILITY_LEASE_REQUIRED", "写入能力需要有效租约");
    const current = required(await this.db.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(row.projection_id),
      "CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
    if (current.holder_id !== id(value.holderId, "holderId") || current.epoch !== value.epoch || !tokenMatches(current.token_digest, value.token)
      || Date.parse(current.expires_at) <= this.clock.now().getTime()) fail("CLUSTER_CAPABILITY_LEASE_STALE", "能力租约已失效");
    return current;
  }
  /** Execute a capability operation on the target node after fencing every
   * projection and lifecycle identity. The resolver is deliberately injected
   * by the host so the registry never reaches into an application implicitly. */
  async relay(request: ClusterCapabilityRelayRequest): Promise<unknown> {
    const row = await this.active(request.projectionId);
    if (!tokenMatches(row.relay_token_digest, request.authToken)) fail("CLUSTER_CAPABILITY_RELAY_UNAUTHORIZED", "能力中继凭据无效");
    if (request.clusterId !== row.cluster_id || request.nodeId !== row.node_id || request.machineId !== row.machine_id
      || request.runtimeId !== row.runtime_id || request.sourceId !== row.source_id || request.sourceRevision !== row.source_revision
      || request.sourceGeneration !== row.source_generation || request.catalogDigest !== row.catalog_digest || request.lifecycleRef !== row.lifecycle_ref
      || request.connectionEpoch !== Number(row.connection_epoch)) fail("CLUSTER_CAPABILITY_PROJECTION_STALE", "能力投影已变更或连接世代不一致");
    const resolver = required<ClusterCapabilityTargetResolver>(this.targetResolver, "CLUSTER_CAPABILITY_RELAY_UNAVAILABLE", "目标节点未配置能力中继");
    const resolveProvider = async () => required<Provider>(await resolver(this.project(row), request.operation), "CLUSTER_CAPABILITY_LIFECYCLE_UNAVAILABLE", "目标 Machine 生命周期不可用");
    if (request.operation === "catalog") {
      const provider = await resolveProvider();
      const exposed = JSON.parse(row.surfaces_json) as ClusterCapabilitySurfaces;
      return { catalogDigest: row.catalog_digest, actions: provider.actions.map(action => ({ name: action.name, description: action.description.slice(0, 500), input: action.input,
        effect: (action.binding as { effect?: "read" | "write" } | undefined)?.effect,
        revision: `sha256:${digest(JSON.stringify([row.source_revision, row.source_generation, action.name, action.input]))}` })),
        resources: exposed.resources ? provider.resources ?? [] : [],
        prompts: exposed.prompts ? provider.prompts ?? [] : [],
      } satisfies ClusterCapabilityRelayCatalog;
    }
    if (request.operation === "call") {
      if (request.requestId && request.actionId) {
        const earlyActionId = id(request.actionId, "actionId");
        const earlyInputDigest = `sha256:${digest(JSON.stringify({ actionId: earlyActionId, input: request.input ?? {} }))}`;
        const early = await this.db.query<{ action_id:string; input_digest:string; status:string; result_json:string|null; error_code:string|null }>(
          "SELECT action_id,input_digest,status,result_json,error_code FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?"
        ).get(row.projection_id, id(request.requestId, "requestId"));
        if (early) {
          if (early.action_id !== earlyActionId || early.input_digest !== earlyInputDigest) fail("CLUSTER_CAPABILITY_REQUEST_CONFLICT", "请求 ID 已绑定其他参数");
          if (early.status === "completed") return early.result_json === null ? null : JSON.parse(early.result_json);
          if (early.status === "failed") fail("CLUSTER_CAPABILITY_OPERATION_FAILED", "集群能力写入已确认失败");
          fail("CLUSTER_CAPABILITY_RECONCILIATION_REQUIRED", "写入请求已有未确定结果");
        }
      }
      const provider = await resolveProvider();
      const action = required(provider.actions.find(item => item.name === request.actionId), "CLUSTER_CAPABILITY_ACTION_NOT_FOUND", "目标能力不存在");
      const surface = required(request.surface, "CLUSTER_CAPABILITY_ACTION_NOT_FOUND", "目标能力不存在");
      const revision = required(request.revision, "CLUSTER_CAPABILITY_ACTION_NOT_FOUND", "目标能力不存在");
      if (!row.surfaces_json || !(JSON.parse(row.surfaces_json).actions as string[]).includes(surface)) fail("CLUSTER_CAPABILITY_SURFACE_FORBIDDEN", "动作表面未获授权");
      const effect = (action.binding as { effect?: "read" | "write" } | undefined)?.effect ?? "read";
      const requestId = effect === "write" ? required(request.requestId, "WRITE_REQUEST_INVALID", "写入能力缺少请求 ID") : request.requestId;
      const targetRevision = `sha256:${digest(JSON.stringify([row.source_revision, row.source_generation, action.name, action.input]))}`;
      if (revision !== targetRevision) fail("CLUSTER_CAPABILITY_REVISION_STALE", "能力目录版本已变更");
      validate(request.input ?? {}, action.input);
      if (effect !== "write") return await action.invoke(request.input ?? {}, request.requestId, { revision, sourceGeneration: row.source_generation, requestId: request.requestId });
      const inputDigest = `sha256:${digest(JSON.stringify({ actionId: action.name, input: request.input ?? {} }))}`;
      const existing = await this.db.query<{ action_id:string; input_digest:string; status:string; result_json:string|null; error_code:string|null }>(
        "SELECT action_id,input_digest,status,result_json,error_code FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?"
      ).get(row.projection_id, requestId);
      if (existing) {
        if (existing.action_id !== action.name || existing.input_digest !== inputDigest) fail("CLUSTER_CAPABILITY_REQUEST_CONFLICT", "请求 ID 已绑定其他参数");
        if (existing.status === "completed") return existing.result_json === null ? null : JSON.parse(existing.result_json);
        if (existing.status === "failed") fail("CLUSTER_CAPABILITY_OPERATION_FAILED", "集群能力写入已确认失败");
        fail("CLUSTER_CAPABILITY_RECONCILIATION_REQUIRED", "写入请求已有未确定结果");
      }
      const writeLease = await this.relayLease(row, request.lease);
      const now = this.clock.now().toISOString();
      try {
        await this.db.query(`INSERT INTO cluster_capability_relay_calls
          (projection_id,request_id,action_id,input_digest,status,result_json,source_generation,connection_epoch,lease_epoch,lease_holder_id,lease_token_digest,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.projection_id, requestId, action.name, inputDigest, "pending", null, row.source_generation, Number(row.connection_epoch),
            writeLease.epoch, writeLease.holder_id, writeLease.token_digest, now, now);
      } catch (error) {
        const raced = await this.db.query<{ action_id:string; input_digest:string; status:string; result_json:string|null }>(
          "SELECT action_id,input_digest,status,result_json FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?"
        ).get(row.projection_id, requestId);
        if (raced?.action_id === action.name && raced.input_digest === inputDigest) {
          if (raced.status === "completed") return raced.result_json === null ? null : JSON.parse(raced.result_json);
          if (raced.status === "failed") fail("CLUSTER_CAPABILITY_OPERATION_FAILED", "集群能力写入已确认失败");
          fail("CLUSTER_CAPABILITY_RECONCILIATION_REQUIRED", "写入请求已有未确定结果");
        }
        throw error;
      }
      try {
        const result = await action.invoke(request.input ?? {}, requestId, { revision, sourceGeneration: row.source_generation, requestId });
        const persistedResult = result === undefined ? null : result;
        const completionAt = this.clock.now().toISOString();
        const completion = await this.db.query(`UPDATE cluster_capability_relay_calls
          SET status='completed',result_json=?,updated_at=?
          WHERE projection_id=? AND request_id=? AND status='pending'
            AND source_generation=? AND connection_epoch=?
            AND lease_epoch=? AND lease_holder_id=? AND lease_token_digest=?
            AND EXISTS (
              SELECT 1 FROM cluster_capability_projections p
              WHERE p.projection_id=? AND p.status='active'
                AND p.source_generation=? AND p.connection_epoch=?
            )
            AND EXISTS (
              SELECT 1 FROM cluster_capability_leases l
              WHERE l.projection_id=? AND l.epoch=? AND l.holder_id=?
                AND l.token_digest=? AND l.expires_at>?
            )`)
          .run(JSON.stringify(persistedResult), completionAt, row.projection_id, requestId,
            row.source_generation, Number(row.connection_epoch), writeLease.epoch, writeLease.holder_id, writeLease.token_digest,
            row.projection_id, row.source_generation, Number(row.connection_epoch),
            row.projection_id, writeLease.epoch, writeLease.holder_id, writeLease.token_digest, completionAt);
        if ((completion.changes ?? 0) === 1) return persistedResult;
        // A reconciler may have fenced this pending row while the provider
        // call was still returning. Never overwrite its durable receipt with
        // a late completion from the old invocation.
        const settled = await this.db.query<{ status: string; result_json: string | null; error_code: string | null }>(
          "SELECT status,result_json,error_code FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?"
        ).get(row.projection_id, requestId);
        if (settled?.status === "completed") return settled.result_json === null ? null : JSON.parse(settled.result_json);
        if (settled?.status === "failed") fail("CLUSTER_CAPABILITY_OPERATION_FAILED", "集群能力写入已确认失败");
        fail("CLUSTER_CAPABILITY_RECONCILIATION_REQUIRED", "写入请求已有未确定结果");
      } catch (error) {
        const settledAt = this.clock.now().toISOString();
        const settled = await this.db.query(`UPDATE cluster_capability_relay_calls
          SET status='unknown',updated_at=?
          WHERE projection_id=? AND request_id=? AND status='pending'
            AND source_generation=? AND connection_epoch=?
            AND lease_epoch=? AND lease_holder_id=? AND lease_token_digest=?
            AND EXISTS (
              SELECT 1 FROM cluster_capability_projections p
              WHERE p.projection_id=? AND p.status='active'
                AND p.source_generation=? AND p.connection_epoch=?
            )`)
          .run(settledAt, row.projection_id, requestId,
            row.source_generation, Number(row.connection_epoch), writeLease.epoch, writeLease.holder_id, writeLease.token_digest,
            row.projection_id, row.source_generation, Number(row.connection_epoch));
        if ((settled.changes ?? 0) !== 1) {
          const current = await this.db.query<{ status: string; result_json: string | null }>(
            "SELECT status,result_json FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?"
          ).get(row.projection_id, requestId);
          if (current?.status === "completed") return current.result_json === null ? null : JSON.parse(current.result_json);
          if (current?.status === "failed") fail("CLUSTER_CAPABILITY_OPERATION_FAILED", "集群能力写入已确认失败");
        }
        throw error;
      }
    }
    if (request.operation === "resource.read" || request.operation === "resource.subscribe" || request.operation === "resource.unsubscribe") {
      const provider = await resolveProvider();
      if (!JSON.parse(row.surfaces_json).resources) fail("CLUSTER_CAPABILITY_SURFACE_FORBIDDEN", "资源表面未获授权");
      const uri = required(request.uri, "CLUSTER_CAPABILITY_RESOURCE_INVALID", "资源地址缺失");
      const resource = provider.resources?.find(item => item.uri === uri);
      if (!resource) fail("CLUSTER_CAPABILITY_RESOURCE_NOT_FOUND", "目标资源不存在");
      if (request.operation === "resource.read") { const read = required<NonNullable<Provider["readResource"]>>(provider.readResource, "RESOURCE_READ_UNAVAILABLE", "资源读取不可用"); return read(uri); }
      if (request.operation === "resource.subscribe") { const subscribe = required<NonNullable<Provider["subscribeResource"]>>(provider.subscribeResource, "RESOURCE_SUBSCRIBE_UNAVAILABLE", "资源订阅不可用"); return subscribe(uri); }
      const unsubscribe = required<NonNullable<Provider["unsubscribeResource"]>>(provider.unsubscribeResource, "RESOURCE_UNSUBSCRIBE_UNAVAILABLE", "资源取消订阅不可用"); return unsubscribe(uri);
    }
    const provider = await resolveProvider();
    if (!JSON.parse(row.surfaces_json).prompts) fail("CLUSTER_CAPABILITY_SURFACE_FORBIDDEN", "提示词表面未获授权");
    const name = required(request.promptName, "CLUSTER_CAPABILITY_PROMPT_INVALID", "提示词名称缺失");
    if (!provider.prompts?.some(item => item.name === name)) fail("CLUSTER_CAPABILITY_PROMPT_NOT_FOUND", "目标提示词不存在");
    const getPrompt = required<NonNullable<Provider["getPrompt"]>>(provider.getPrompt, "PROMPT_GET_UNAVAILABLE", "提示词读取不可用");
    return getPrompt(name, request.input ?? {});
  }
  async reconcile(request: ClusterCapabilityReconcileRequest) {
    const row = await this.active(request.projectionId);
    if (!tokenMatches(row.relay_token_digest, request.authToken)) fail("CLUSTER_CAPABILITY_RELAY_UNAUTHORIZED", "能力中继凭据无效");
    if (request.clusterId !== row.cluster_id || request.nodeId !== row.node_id || request.machineId !== row.machine_id
      || request.runtimeId !== row.runtime_id || request.sourceId !== row.source_id || request.sourceRevision !== row.source_revision
      || request.sourceGeneration !== row.source_generation || request.catalogDigest !== row.catalog_digest
      || request.lifecycleRef !== row.lifecycle_ref || request.connectionEpoch !== Number(row.connection_epoch))
      fail("CLUSTER_CAPABILITY_PROJECTION_STALE", "能力投影已变更或连接世代不一致");
    if (request.state !== "returned" && request.state !== "failed") fail("CLUSTER_CAPABILITY_RECONCILIATION_INVALID", "对账状态无效");
    if (!request.input || typeof request.input !== "object" || Array.isArray(request.input)) fail("CLUSTER_CAPABILITY_RECONCILIATION_INVALID", "对账输入必须是对象");
    const reconciliationId = id(request.reconciliationId, "reconciliationId");
    const reconcilerId = id(request.reconcilerId, "reconcilerId");
    const requestId = id(request.requestId, "requestId");
    const actionId = id(request.actionId, "actionId");
    const inputDigest = `sha256:${digest(JSON.stringify({ actionId, input: request.input ?? {} }))}`;
    const evidence = request.evidence;
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) || evidence.sourceId !== row.source_id || evidence.machineId !== row.machine_id || evidence.actionId !== actionId
      || evidence.sourceGeneration !== row.source_generation || evidence.connectionEpoch !== Number(row.connection_epoch)
      || (evidence.sourceRevision !== undefined && evidence.sourceRevision !== row.source_revision)
      || evidence.inputDigest !== inputDigest || !digestPattern.test(evidence.resultDigest))
      fail("CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID", "对账证据未绑定当前投影、请求和连接世代");
    if (evidence.observedAt !== undefined && !Number.isFinite(Date.parse(evidence.observedAt)))
      fail("CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID", "对账证据时间无效");
    if (request.state === "failed" && (!request.errorCode || !/^[A-Z][A-Z0-9_]{0,70}$/.test(request.errorCode)))
      fail("CLUSTER_CAPABILITY_RECONCILIATION_INVALID", "失败对账必须提供稳定错误码");
    const expectedResultDigest = valueDigest(request.state === "returned" ? request.result ?? null : { errorCode: request.errorCode });
    if (evidence.resultDigest !== expectedResultDigest)
      fail("CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID", "对账结果摘要不匹配");
    const evidenceDigest = valueDigest(evidence);
    const reconciliationDigest = valueDigest({ state: request.state, result: request.result ?? null, errorCode: request.errorCode ?? null, evidenceDigest });
    return this.db.transaction(async tx => {
      const current = await tx.query<ProjectionRow>("SELECT * FROM cluster_capability_projections WHERE projection_id=?").get(row.projection_id);
      if (!current) fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
      const activeCurrent = current as ProjectionRow;
      if (activeCurrent.status !== "active") fail("CLUSTER_CAPABILITY_NOT_FOUND", "能力投影不存在或已撤销");
      if (activeCurrent.source_generation !== row.source_generation || Number(activeCurrent.connection_epoch) !== Number(row.connection_epoch)
        || activeCurrent.source_revision !== row.source_revision || activeCurrent.catalog_digest !== row.catalog_digest || activeCurrent.lifecycle_ref !== row.lifecycle_ref)
        fail("CLUSTER_CAPABILITY_PROJECTION_STALE", "能力投影已变更或连接世代不一致");
      const existing = await tx.query<any>("SELECT * FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?").get(row.projection_id, requestId);
      if (!existing || existing.action_id !== actionId || existing.input_digest !== inputDigest)
        fail("CLUSTER_CAPABILITY_REQUEST_NOT_FOUND", "未知的集群写请求");
      if (existing.source_generation !== row.source_generation || Number(existing.connection_epoch) !== Number(row.connection_epoch)
        || existing.lease_epoch === null || existing.lease_holder_id === null || existing.lease_token_digest === null)
        fail("CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID", "写入台账缺少原始连接代次或租约围栏证据");
      // A relay call is journaled as `pending` before invoking the remote
      // provider. If the hosting process dies in that window, the row can
      // survive without ever reaching `unknown`. Only permit reconciliation
      // after the original lease has been fenced or has expired. This keeps a
      // still-running invocation from being reconciled concurrently while
      // making crash recovery possible after the lease window closes.
      if (existing.status === "pending") {
        const currentLease = await tx.query<LeaseRow>("SELECT * FROM cluster_capability_leases WHERE projection_id=?").get(row.projection_id);
        const originalLeaseEpoch = existing.lease_epoch === null ? undefined : Number(existing.lease_epoch);
        const leaseStillValid = currentLease !== undefined
          && originalLeaseEpoch !== undefined
          && Number(currentLease.epoch) === originalLeaseEpoch
          && Date.parse(currentLease.expires_at) > this.clock.now().getTime();
        if (leaseStillValid) fail("CLUSTER_CAPABILITY_RECONCILIATION_PENDING", "写入仍在原租约窗口内，暂不能对账");
        const promoted = await tx.query("UPDATE cluster_capability_relay_calls SET status='unknown',updated_at=? WHERE projection_id=? AND request_id=? AND status='pending'")
          .run(this.clock.now().toISOString(), row.projection_id, requestId);
        if ((promoted.changes ?? 0) !== 1) {
          const raced = await tx.query<any>("SELECT * FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?").get(row.projection_id, requestId);
          if (!raced || raced.status === "pending") fail("CLUSTER_CAPABILITY_RECONCILIATION_PENDING", "写入仍在处理中，暂不能对账");
          Object.assign(existing, raced);
        } else {
          existing.status = "unknown";
        }
      }
      if (existing.status !== "unknown") {
        if (existing.reconciliation_id === reconciliationId && existing.reconciliation_digest === reconciliationDigest && existing.receipt_json)
          return JSON.parse(existing.receipt_json);
        fail("CLUSTER_CAPABILITY_RECONCILIATION_CONFLICT", "请求已完成且对账结果不同");
      }
      const receipt = { requestId, projectionId: row.projection_id, sourceId: row.source_id, machineId: row.machine_id, actionId, state: request.state,
        ...(request.state === "returned" ? { result: request.result ?? null } : { errorCode: request.errorCode }), reconciled: true,
        reconciliationId, reconcilerId, evidenceDigest, sourceGeneration: row.source_generation, connectionEpoch: Number(row.connection_epoch),
        leaseEpoch: Number(existing.lease_epoch), leaseHolderId: existing.lease_holder_id, leaseTokenDigest: existing.lease_token_digest, at: this.clock.now().toISOString() };
      const update = await tx.query("UPDATE cluster_capability_relay_calls SET status=?,result_json=?,receipt_json=?,error_code=?,reconciliation_id=?,reconciler_id=?,evidence_digest=?,reconciliation_digest=?,updated_at=? WHERE projection_id=? AND request_id=? AND status='unknown'")
        .run(request.state === "returned" ? "completed" : "failed", request.state === "returned" ? JSON.stringify(request.result ?? null) : null, JSON.stringify(receipt), request.state === "failed" ? request.errorCode : null, reconciliationId, reconcilerId, evidenceDigest, reconciliationDigest, receipt.at, row.projection_id, requestId);
      if ((update.changes ?? 0) !== 1) {
        const raced = await tx.query<any>("SELECT * FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?").get(row.projection_id, requestId);
        if (raced?.reconciliation_id === reconciliationId && raced.reconciliation_digest === reconciliationDigest && raced.receipt_json) return JSON.parse(raced.receipt_json);
        fail("CLUSTER_CAPABILITY_RECONCILIATION_CONFLICT", "请求已完成且对账结果不同");
      }
      await this.event({ kind: "relay_reconciled", projectionId: row.projection_id, clusterId: row.cluster_id, nodeId: row.node_id, machineId: row.machine_id,
        runtimeId: row.runtime_id, sourceId: row.source_id, sourceRevision: row.source_revision, sourceGeneration: row.source_generation,
        epoch: Number(row.connection_epoch), requestId, actionId, reconciliationId, evidenceDigest, reconciliationDigest }, tx);
      return receipt;
    });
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
      ...(row.epoch !== null && { epoch: Number(row.epoch) }), ...(row.request_id && { requestId: row.request_id }), ...(row.action_id && { actionId: row.action_id }),
      ...(row.reconciliation_id && { reconciliationId: row.reconciliation_id }), ...(row.evidence_digest && { evidenceDigest: row.evidence_digest }),
      ...(row.reconciliation_digest && { reconciliationDigest: row.reconciliation_digest }) })) as ClusterCapabilityEvent[];
  }
}

export const clusterCapabilityApiPath = /^\/api\/(?:v1|async)\/capabilities\/(register|heartbeat|revoke|projections|relay-projections|events|relay|reconcile|lease\/(?:acquire|renew|release))$/;
export async function handleClusterCapabilityApi(request: Request, registry: ClusterCapabilityRegistry, admin: boolean) {
  const match = clusterCapabilityApiPath.exec(new URL(request.url).pathname); if (!match) return Response.json({ code: "NOT_FOUND" }, { status: 404 });
  const operation = match[1], listing = ["projections", "relay-projections", "events"].includes(operation) && request.method === "GET";
  if (request.method !== "POST" && !listing) return Response.json({ code: "METHOD_NOT_ALLOWED" }, { status: 405 });
  const body = listing ? {} : await request.json().catch(() => undefined); if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ code: "CLUSTER_CAPABILITY_REQUEST_INVALID" }, { status: 400 });
  try {
    const value = body as Record<string, unknown>;
    if ((operation === "relay" || operation === "reconcile") && typeof value.authToken !== "string") {
      const authorization = request.headers.get("authorization");
      if (authorization?.startsWith("Bearer ")) value.authToken = authorization.slice(7);
    }
    if (operation === "register") { if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 }); return Response.json(await registry.register(value as unknown as ClusterCapabilityRegistrationInput), { status: 201 }); }
    if (operation === "heartbeat") return Response.json(await registry.heartbeat(String(value.projectionId ?? ""), String(value.authToken ?? ""), value.patch as any));
    if (operation === "revoke") { if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 }); return Response.json({ removed: await registry.revoke(String(value.projectionId ?? "")) }); }
    if (operation === "projections") {
      if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 });
      return Response.json({ projections: await registry.list(new URL(request.url).searchParams.get("clusterId") ?? undefined) });
    }
    if (operation === "relay-projections") { if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 }); return Response.json({ projections: await registry.listRelayRegistrations(new URL(request.url).searchParams.get("clusterId") ?? undefined) }); }
    if (operation === "events") {
      if (!admin) return Response.json({ code: "FORBIDDEN_ROLE" }, { status: 403 });
      const query = new URL(request.url).searchParams;
      const rawLimit = query.get("limit");
      const parsedLimit = rawLimit === null ? undefined : Number(rawLimit);
      if (parsedLimit !== undefined && (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000))
        return Response.json({ code: "CLUSTER_CAPABILITY_EVENT_INVALID" }, { status: 400 });
      return Response.json({ events: await registry.listEvents({
        clusterId: query.get("clusterId") ?? undefined,
        projectionId: query.get("projectionId") ?? undefined,
        after: query.get("after") ?? undefined,
        ...(parsedLimit !== undefined && { limit: parsedLimit }),
      }) });
    }
    if (operation === "relay") return Response.json(await registry.relay(value as unknown as ClusterCapabilityRelayRequest));
    if (operation === "reconcile") return Response.json(await registry.reconcile(value as unknown as ClusterCapabilityReconcileRequest));
    if (operation.startsWith("lease/")) {
      if (!admin) {
        const authorization = request.headers.get("authorization");
        const token = typeof value.authToken === "string" ? value.authToken : authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
        if (!token) return Response.json({ code: "CLUSTER_CAPABILITY_RELAY_UNAUTHORIZED" }, { status: 401 });
        await registry.authorizeRelay(String(value.projectionId ?? ""), token);
      }
      if (operation === "lease/acquire") return Response.json(await registry.acquireLease(String(value.projectionId ?? ""), value as any), { status: 201 });
      if (operation === "lease/renew") return Response.json(await registry.renewLease(String(value.projectionId ?? ""), value as any));
      await registry.releaseLease(String(value.projectionId ?? ""), value as any); return Response.json({ ok: true });
    }
    return Response.json({ code: "CLUSTER_CAPABILITY_REQUEST_INVALID" }, { status: 400 });
  } catch (error) {
    const code = error instanceof FactoryError ? error.code : "CLUSTER_CAPABILITY_REQUEST_INVALID";
    const status = code === "CLUSTER_CAPABILITY_PROJECTION_STALE" || code === "CLUSTER_CAPABILITY_REVISION_STALE" ? 409
      : code === "CLUSTER_CAPABILITY_RELAY_UNAUTHORIZED" || code === "CLUSTER_CAPABILITY_FORBIDDEN" ? 401 : 409;
    return Response.json({ code, message: error instanceof Error ? error.message : String(error) }, { status });
  }
}

/** Build a relay client from an internal registration. The registration and
 * token are intentionally accepted only by the control-plane resolver. They
 * must never be copied into a Source manifest or public catalog response. */
export function httpClusterCapabilityRelayClient(registration: ClusterCapabilityRelayRegistration,
  leaseEndpoint = registration.endpoint.replace(/\/relay(?:\/)?$/, "/lease")): ClusterCapabilityRelayClient {
  const request = async (path: string, body: unknown) => {
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw new FactoryError(typeof value?.code === "string" ? value.code : "CLUSTER_CAPABILITY_RELAY_FAILED",
      typeof value?.message === "string" ? value.message : "集群能力中继失败");
    return value;
  };
  const projection = registration;
  const reconcileEndpoint = (() => {
    const url = new URL(projection.endpoint);
    const pathname = url.pathname.replace(/\/+$/, "");
    url.pathname = pathname.endsWith("/relay")
      ? `${pathname.slice(0, -"/relay".length)}/reconcile`
      : `${pathname}/reconcile`;
    return url.href;
  })();
  const base = { projectionId: projection.projectionId, clusterId: projection.clusterId, nodeId: projection.nodeId, machineId: projection.machineId,
    runtimeId: projection.runtimeId, sourceId: projection.sourceId, sourceRevision: projection.sourceRevision, sourceGeneration: projection.sourceGeneration,
    catalogDigest: projection.catalogDigest,
    lifecycleRef: projection.lifecycleRef, connectionEpoch: projection.connectionEpoch };
  return {
    connectionEpoch: projection.connectionEpoch,
    registration: projection,
    relay: async input => request(projection.endpoint, { ...input, ...base, authToken: projection.token }),
    reconcile: async input => request(reconcileEndpoint, { ...input, ...base, authToken: projection.token }),
    acquireLease: async input => {
      const value = await request(leaseEndpoint + "/acquire", { projectionId: projection.projectionId, authToken: projection.token, holderId: input?.holderId ?? "mao-cluster-relay", kind: "agent", ttlMs: input?.ttlMs });
      return { ...value.lease, token: value.token } as ClusterCapabilityRelayLease;
    },
    renewLease: async (lease, ttlMs) => {
      const value = await request(leaseEndpoint + "/renew", { ...lease, authToken: projection.token, ...(ttlMs !== undefined ? { ttlMs } : {}) });
      return { ...value, token: lease.token } as ClusterCapabilityRelayLease;
    },
    releaseLease: async lease => { await request(leaseEndpoint + "/release", { ...lease, authToken: projection.token }); },
  } as ClusterCapabilityRelayClient & { _base?: typeof base };
}

/** Adapt a target projection to the unified Catalog Provider contract. */
export async function clusterCapabilityProvider(source: import("./common").Source, resolver: ClusterCapabilityProjectionResolver): Promise<Provider> {
  const projection = source.clusterProjection;
  if (!projection) throw new FactoryError("CLUSTER_CAPABILITY_INVALID", "缺少集群能力投影");
  const client = await resolver(projection);
  const registration = client.registration;
  if (registration && !matchesProjection(registration, projection))
    throw new FactoryError("CLUSTER_CAPABILITY_RESOLVER_METADATA_MISMATCH", "集群能力解析器返回了与来源不一致的投影元数据");
  const machineId = registration?.machineId ?? projection.machineId;
  const sourceId = registration?.sourceId ?? projection.sourceId;
  const catalogDigest = registration?.catalogDigest ?? projection.catalogDigest;
  const connectionEpoch = registration?.connectionEpoch ?? projection.connectionEpoch ?? client.connectionEpoch;
  if (!machineId || !sourceId || !catalogDigest || !connectionEpoch)
    throw new FactoryError("CLUSTER_CAPABILITY_RESOLVER_METADATA_REQUIRED", "集群能力解析器缺少受保护的投影元数据");
  if (source.machine !== machineId)
    throw new FactoryError("CLUSTER_CAPABILITY_MACHINE_MISMATCH", "集群能力投影的 Machine 与来源不一致");
  const base = { projectionId: projection.projectionId, clusterId: projection.clusterId, nodeId: projection.nodeId, machineId,
    runtimeId: projection.runtimeId, sourceId, sourceRevision: projection.sourceRevision, sourceGeneration: projection.sourceGeneration,
    catalogDigest, lifecycleRef: projection.lifecycleRef, connectionEpoch };
  const catalog = await client.relay({ ...base, operation: "catalog" }) as ClusterCapabilityRelayCatalog;
  if (!catalog || !Array.isArray(catalog.actions) || catalog.catalogDigest !== catalogDigest)
    throw new FactoryError("CLUSTER_CAPABILITY_BAD_CATALOG", "集群能力目录无效或摘要不一致");
  let lease: ClusterCapabilityRelayLease | undefined;
  let leaseHeartbeat: ReturnType<typeof setInterval> | undefined;
  let leaseRenewing: Promise<void> | undefined;
  let leaseHeartbeatError: unknown;
  const leaseTtlMs = client.leaseTtlMs ?? 30_000;
  const stopLeaseHeartbeat = () => {
    if (leaseHeartbeat) clearInterval(leaseHeartbeat);
    leaseHeartbeat = undefined;
  };
  const startLeaseHeartbeat = () => {
    if (leaseHeartbeat || !client.renewLease) return;
    leaseHeartbeat = setInterval(() => {
      if (!lease || leaseHeartbeatError || leaseRenewing) return;
      leaseRenewing = client.renewLease!(lease, leaseTtlMs)
        .then(next => { lease = next; })
        .catch(error => { leaseHeartbeatError ??= error; })
        .finally(() => { leaseRenewing = undefined; });
    }, Math.max(100, Math.floor(leaseTtlMs / 3)));
    (leaseHeartbeat as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
  };
  const assertLeaseHealthy = () => {
    if (leaseHeartbeatError) throw new FactoryError("CLUSTER_CAPABILITY_LEASE_HEARTBEAT_FAILED", "集群能力租约续期失败，外部效果需要核对");
  };
  const actions = catalog.actions.filter(action => Object.prototype.hasOwnProperty.call(source.allow, action.name)).map(action => {
    const grant = source.allow[action.name];
    if (action.effect && action.effect !== grant.effect) throw new FactoryError("EFFECT_MISMATCH", "集群能力效果与授权不一致");
    const targetRevision = action.revision;
    if (!targetRevision) throw new FactoryError("CLUSTER_CAPABILITY_BAD_CATALOG", "集群能力缺少版本");
    return { name: action.name, description: String(action.description ?? ""), input: action.input,
      binding: { effect: grant.effect, targetRevision },
      async invoke(input: Obj, requestId?: string, context?: import("./common").InvocationContext) {
        if (grant.effect === "write") {
          if (!requestId) throw new FactoryError("WRITE_REQUEST_INVALID", "写入能力缺少请求 ID");
          assertLeaseHealthy();
          if (!lease) {
            if (!client.acquireLease) throw new FactoryError("CLUSTER_CAPABILITY_LEASE_REQUIRED", "写入能力未配置租约客户端");
            lease = await client.acquireLease({ ttlMs: leaseTtlMs });
            startLeaseHeartbeat();
          }
        }
        const result = await client.relay({ ...base, operation: "call", requestId, actionId: action.name, surface: grant.surface, input,
          revision: targetRevision, lease });
        assertLeaseHealthy();
        return result;
      },
    };
  });
  const resources = (registration?.surfaces.resources !== false ? catalog.resources ?? [] : []).filter(item => !source.surfaces?.resources || typeof source.surfaces.resources === "string"
    || source.surfaces.resources.allow.includes(item.uri));
  const prompts = (registration?.surfaces.prompts !== false ? catalog.prompts ?? [] : []).filter(item => !source.surfaces?.prompts || typeof source.surfaces.prompts === "string"
    || source.surfaces.prompts.allow.includes(item.name));
  return {
    actions,
    resources,
    prompts,
    readResource: resources.length ? uri => client.relay({ ...base, operation: "resource.read", uri }) as Promise<Obj> : undefined,
    subscribeResource: resources.length ? uri => client.relay({ ...base, operation: "resource.subscribe", uri }) : undefined,
    unsubscribeResource: resources.length ? uri => client.relay({ ...base, operation: "resource.unsubscribe", uri }) : undefined,
    getPrompt: prompts.length ? (name, input) => client.relay({ ...base, operation: "prompt.get", promptName: name, input }) as Promise<Obj> : undefined,
    close: async () => {
      stopLeaseHeartbeat();
      await leaseRenewing?.catch(() => undefined);
      if (lease && client.releaseLease) await client.releaseLease(lease);
    },
  };
}
