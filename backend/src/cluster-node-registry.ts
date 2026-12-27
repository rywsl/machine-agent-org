import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ManagedDatabase } from "./sqlite";
import { FactoryError } from "./legacy/errors";
import { randomBearerToken, randomUuid, SystemClock, type Clock } from "./legacy/foundation";

export type ClusterNodeStatus = "active" | "suspect" | "revoked";
export type ClusterNode = {
  nodeId: string; clusterId: string; endpoint: string; status: ClusterNodeStatus; incarnation: number;
  registeredAt: string; lastSeen: string; leaseExpiresAt: string; revokedAt?: string; metadata?: Record<string, unknown>;
};
export type ClusterNodeRegistration = { node: ClusterNode; authToken: string };
export type ClusterNodeInvite = { token: string; clusterId: string; expiresAt: string; allowedNodeId?: string };
export type ClusterNodeEventKind = "node_registered" | "node_heartbeat" | "node_suspect" | "node_reconnected" | "node_revoked" | "credential_rotated" | "projection_claimed" | "projection_rejected";
export type ClusterNodeEvent = { id: string; at: string; kind: ClusterNodeEventKind; clusterId: string; nodeId: string; machineId?: string; surfaceId?: string; reason?: string };

const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const fail = (code: string, message: string): never => { throw new FactoryError(code, message); };
const requiredRow = <T>(value: T | null, code: string, message: string): T => value === null ? fail(code, message) : value;
const maxInviteMs = 7 * 24 * 60 * 60 * 1000;

type InviteRow = { token_digest: string; cluster_id: string; expires_at: string; allowed_node_id: string | null; consumed_at: string | null };
type NodeRow = { node_id: string; cluster_id: string; endpoint: string; status: ClusterNodeStatus; incarnation: number; registered_at: string; last_seen: string; lease_expires_at: string; revoked_at: string | null; auth_token_digest: string; metadata_json: string | null };

/** Durable MAO cluster membership authority. It owns node credentials, liveness and projection ownership. */
export class ClusterNodeRegistry {
  private readonly db: ManagedDatabase;
  constructor(path: string, private readonly clock: Clock = new SystemClock(), private readonly heartbeatTtlMs = 30_000) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new ManagedDatabase(path, { create: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cluster_node_invites (
        token_digest TEXT PRIMARY KEY, cluster_id TEXT NOT NULL, expires_at TEXT NOT NULL,
        allowed_node_id TEXT, consumed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS cluster_nodes (
        node_id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL, endpoint TEXT NOT NULL,
        status TEXT NOT NULL, incarnation INTEGER NOT NULL, registered_at TEXT NOT NULL,
        last_seen TEXT NOT NULL, lease_expires_at TEXT NOT NULL, revoked_at TEXT,
        auth_token_digest TEXT NOT NULL, metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS cluster_nodes_scope ON cluster_nodes(cluster_id,status);
      CREATE TABLE IF NOT EXISTS cluster_node_projections (
        cluster_id TEXT NOT NULL, machine_id TEXT NOT NULL, surface_id TEXT NOT NULL,
        node_id TEXT NOT NULL, incarnation INTEGER NOT NULL, claimed_at TEXT NOT NULL,
        PRIMARY KEY(cluster_id,machine_id,surface_id)
      );
      CREATE TABLE IF NOT EXISTS cluster_node_events (
        id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, cluster_id TEXT NOT NULL,
        node_id TEXT NOT NULL, machine_id TEXT, surface_id TEXT, reason TEXT
      );
      CREATE INDEX IF NOT EXISTS cluster_node_events_scope ON cluster_node_events(cluster_id,at,id);
    `);
  }
  private event(input: Omit<ClusterNodeEvent, "id" | "at"> & { at?: string }) {
    const at = input.at ?? this.clock.now().toISOString();
    this.db.query("INSERT INTO cluster_node_events(id,at,kind,cluster_id,node_id,machine_id,surface_id,reason) VALUES(?,?,?,?,?,?,?,?)")
      .run(randomUuid(), at, input.kind, input.clusterId, input.nodeId, input.machineId ?? null, input.surfaceId ?? null, input.reason ?? null);
  }
  issue(input: { clusterId: string; expiresAt: string; allowedNodeId?: string }): ClusterNodeInvite {
    if (!safeId.test(input.clusterId)) fail("CLUSTER_NODE_INVALID", "clusterId 无效");
    if (input.allowedNodeId !== undefined && !safeId.test(input.allowedNodeId)) fail("CLUSTER_NODE_INVALID", "allowedNodeId 无效");
    const expires = Date.parse(input.expiresAt), now = this.clock.now().getTime();
    if (!Number.isFinite(expires) || expires <= now || expires > now + maxInviteMs) fail("CLUSTER_NODE_INVITE_INVALID", "节点引导期限无效");
    const token = randomBearerToken();
    this.db.query("INSERT INTO cluster_node_invites(token_digest,cluster_id,expires_at,allowed_node_id) VALUES(?,?,?,?)")
      .run(digest(token), input.clusterId, new Date(expires).toISOString(), input.allowedNodeId ?? null);
    return { token, clusterId: input.clusterId, expiresAt: new Date(expires).toISOString(), ...(input.allowedNodeId ? { allowedNodeId: input.allowedNodeId } : {}) };
  }
  register(token: string, input: { nodeId: string; endpoint: string; incarnation?: number; metadata?: Record<string, unknown> }): ClusterNodeRegistration {
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token) || !safeId.test(input.nodeId)) fail("CLUSTER_NODE_INVITE_INVALID", "节点引导凭据或标识无效");
    let result!: ClusterNodeRegistration;
    this.db.transaction(() => {
      const invite = requiredRow(this.db.query<InviteRow>("SELECT * FROM cluster_node_invites WHERE token_digest=?").get(digest(token)), "CLUSTER_NODE_INVITE_EXPIRED", "节点引导凭据已过期或已消费");
      if (invite.consumed_at || Date.parse(invite.expires_at) <= this.clock.now().getTime()) fail("CLUSTER_NODE_INVITE_EXPIRED", "节点引导凭据已过期或已消费");
      if (invite.allowed_node_id && invite.allowed_node_id !== input.nodeId) fail("CLUSTER_NODE_MISMATCH", "节点标识与引导范围不符");
      const existing = this.db.query<NodeRow>("SELECT * FROM cluster_nodes WHERE node_id=?").get(input.nodeId);
      if (existing && existing.status !== "revoked") fail("CLUSTER_NODE_CONFLICT", "节点已登记，必须通过重连或凭据轮换");
      const endpoint = new URL(input.endpoint);
      if (!["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
        || (endpoint.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) fail("CLUSTER_NODE_INVALID", "节点地址必须为 HTTPS 或本机回环 HTTP");
      const now = this.clock.now().toISOString(), authToken = randomBearerToken();
      const incarnation = Math.max(1, Math.trunc(input.incarnation ?? ((existing?.incarnation ?? 0) + 1)));
      this.db.query("UPDATE cluster_node_invites SET consumed_at=? WHERE token_digest=? AND consumed_at IS NULL").run(now, digest(token));
      this.db.query(`INSERT INTO cluster_nodes(node_id,cluster_id,endpoint,status,incarnation,registered_at,last_seen,lease_expires_at,revoked_at,auth_token_digest,metadata_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(node_id) DO UPDATE SET cluster_id=excluded.cluster_id,endpoint=excluded.endpoint,status='active',incarnation=excluded.incarnation,
        registered_at=excluded.registered_at,last_seen=excluded.last_seen,lease_expires_at=excluded.lease_expires_at,revoked_at=NULL,auth_token_digest=excluded.auth_token_digest,metadata_json=excluded.metadata_json`)
        .run(input.nodeId, invite.cluster_id, endpoint.href, "active", incarnation, now, now, new Date(this.clock.now().getTime() + this.heartbeatTtlMs).toISOString(), null, digest(authToken), input.metadata ? JSON.stringify(input.metadata) : null);
      this.event({ kind: existing ? "node_reconnected" : "node_registered", clusterId: invite.cluster_id, nodeId: input.nodeId, at: now });
      result = { node: this.get(input.nodeId)!, authToken };
    }).immediate();
    return result;
  }
  private verify(nodeId: string, authToken: string): NodeRow {
    const row = requiredRow(this.db.query<NodeRow>("SELECT * FROM cluster_nodes WHERE node_id=?").get(nodeId), "CLUSTER_NODE_UNAUTHORIZED", "节点凭据无效");
    if (row.status === "revoked" || typeof authToken !== "string" || authToken.length < 16 || !timingSafeEqual(Buffer.from(row.auth_token_digest, "hex"), Buffer.from(digest(authToken), "hex"))) fail("CLUSTER_NODE_UNAUTHORIZED", "节点凭据无效");
    return row;
  }
  heartbeat(nodeId: string, authToken: string, input: { incarnation?: number; endpoint?: string; metadata?: Record<string, unknown> } = {}): ClusterNode {
    const row = this.verify(nodeId, authToken), incarnation = input.incarnation === undefined ? row.incarnation : Math.trunc(input.incarnation);
    if (incarnation !== row.incarnation) fail("CLUSTER_NODE_INCARNATION_STALE", "节点 incarnation 不匹配");
    const now = this.clock.now(), at = now.toISOString();
    const endpoint = input.endpoint ? new URL(input.endpoint).href : row.endpoint;
    this.db.query("UPDATE cluster_nodes SET status='active',last_seen=?,lease_expires_at=?,endpoint=?,metadata_json=? WHERE node_id=?")
      .run(at, new Date(now.getTime() + this.heartbeatTtlMs).toISOString(), endpoint, input.metadata ? JSON.stringify(input.metadata) : row.metadata_json, nodeId);
    this.event({ kind: row.status === "suspect" ? "node_reconnected" : "node_heartbeat", clusterId: row.cluster_id, nodeId, at });
    return this.get(nodeId)!;
  }
  revoke(nodeId: string, reason = "revoked") {
    const row = requiredRow(this.db.query<NodeRow>("SELECT * FROM cluster_nodes WHERE node_id=?").get(nodeId), "CLUSTER_NODE_NOT_FOUND", "节点不存在或已撤销");
    if (row.status === "revoked") fail("CLUSTER_NODE_NOT_FOUND", "节点不存在或已撤销");
    const at = this.clock.now().toISOString();
    this.db.transaction(() => {
      this.db.query("UPDATE cluster_nodes SET status='revoked',revoked_at=?,lease_expires_at=? WHERE node_id=?").run(at, at, nodeId);
      this.db.query("DELETE FROM cluster_node_projections WHERE node_id=?").run(nodeId);
      this.event({ kind: "node_revoked", clusterId: row.cluster_id, nodeId, reason, at });
    }).immediate();
  }
  rotateCredential(nodeId: string, currentToken: string) {
    const row = this.verify(nodeId, currentToken), token = randomBearerToken(), at = this.clock.now().toISOString();
    this.db.query("UPDATE cluster_nodes SET auth_token_digest=?,last_seen=?,lease_expires_at=? WHERE node_id=?")
      .run(digest(token), at, new Date(this.clock.now().getTime() + this.heartbeatTtlMs).toISOString(), nodeId);
    this.event({ kind: "credential_rotated", clusterId: row.cluster_id, nodeId, at });
    return { node: this.get(nodeId)!, authToken: token };
  }
  sweep(at = this.clock.now().toISOString()) {
    const rows = this.db.query<NodeRow>("SELECT * FROM cluster_nodes WHERE status='active' AND lease_expires_at<=?").all(at);
    for (const row of rows) {
      this.db.query("UPDATE cluster_nodes SET status='suspect' WHERE node_id=? AND status='active'").run(row.node_id);
      this.event({ kind: "node_suspect", clusterId: row.cluster_id, nodeId: row.node_id, at, reason: "heartbeat_timeout" });
    }
    return { suspect: rows.length, nodes: rows.map(row => this.get(row.node_id)!).filter(Boolean) };
  }
  get(nodeId: string): ClusterNode | undefined {
    const row = this.db.query<NodeRow>("SELECT * FROM cluster_nodes WHERE node_id=?").get(nodeId);
    if (!row) return undefined;
    return { nodeId: row.node_id, clusterId: row.cluster_id, endpoint: row.endpoint, status: row.status, incarnation: Number(row.incarnation), registeredAt: row.registered_at, lastSeen: row.last_seen, leaseExpiresAt: row.lease_expires_at, ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}), ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) } : {}) };
  }
  list(clusterId?: string) {
    const rows = clusterId === undefined ? this.db.query<NodeRow>("SELECT * FROM cluster_nodes ORDER BY registered_at,node_id").all() : this.db.query<NodeRow>("SELECT * FROM cluster_nodes WHERE cluster_id=? ORDER BY registered_at,node_id").all(clusterId);
    return rows.map(row => this.get(row.node_id)!);
  }
  claimProjection(input: { clusterId: string; machineId: string; surfaceId: string; nodeId: string; incarnation: number }) {
    const node = this.db.query<NodeRow>("SELECT * FROM cluster_nodes WHERE node_id=? AND cluster_id=?").get(input.nodeId, input.clusterId);
    if (!node || node.status !== "active" || Number(node.incarnation) !== input.incarnation) fail("CLUSTER_NODE_PROJECTION_REJECTED", "节点不可为投影提供所有权");
    const current = this.db.query<{ node_id: string; incarnation: number }>("SELECT node_id,incarnation FROM cluster_node_projections WHERE cluster_id=? AND machine_id=? AND surface_id=?").get(input.clusterId, input.machineId, input.surfaceId);
    if (current && (current.node_id !== input.nodeId || Number(current.incarnation) !== input.incarnation)) {
      this.event({ kind: "projection_rejected", clusterId: input.clusterId, nodeId: input.nodeId, machineId: input.machineId, surfaceId: input.surfaceId, reason: "split_brain" });
      fail("CLUSTER_NODE_PROJECTION_CONFLICT", "投影已由其他节点或 incarnation 占用");
    }
    const at = this.clock.now().toISOString();
    this.db.query(`INSERT INTO cluster_node_projections(cluster_id,machine_id,surface_id,node_id,incarnation,claimed_at) VALUES(?,?,?,?,?,?) ON CONFLICT(cluster_id,machine_id,surface_id) DO UPDATE SET node_id=excluded.node_id,incarnation=excluded.incarnation,claimed_at=excluded.claimed_at`)
      .run(input.clusterId, input.machineId, input.surfaceId, input.nodeId, input.incarnation, at);
    this.event({ kind: "projection_claimed", clusterId: input.clusterId, nodeId: input.nodeId, machineId: input.machineId, surfaceId: input.surfaceId, at });
    return { clusterId: input.clusterId, machineId: input.machineId, surfaceId: input.surfaceId, nodeId: input.nodeId, incarnation: input.incarnation, claimedAt: at };
  }
  releaseProjection(input: { clusterId: string; machineId: string; surfaceId: string; nodeId: string; incarnation: number }) {
    const current = this.db.query<{ node_id: string; incarnation: number }>("SELECT node_id,incarnation FROM cluster_node_projections WHERE cluster_id=? AND machine_id=? AND surface_id=?").get(input.clusterId, input.machineId, input.surfaceId);
    if (!current || current.node_id !== input.nodeId || Number(current.incarnation) !== input.incarnation) fail("CLUSTER_NODE_PROJECTION_STALE", "投影所有权已失效");
    this.db.query("DELETE FROM cluster_node_projections WHERE cluster_id=? AND machine_id=? AND surface_id=?").run(input.clusterId, input.machineId, input.surfaceId);
  }
  events(clusterId?: string) {
    const rows = clusterId === undefined ? this.db.query<any>("SELECT * FROM cluster_node_events ORDER BY rowid").all() : this.db.query<any>("SELECT * FROM cluster_node_events WHERE cluster_id=? ORDER BY rowid").all(clusterId);
    return rows.map((row: any) => ({ id: row.id, at: row.at, kind: row.kind, clusterId: row.cluster_id, nodeId: row.node_id, ...(row.machine_id ? { machineId: row.machine_id } : {}), ...(row.surface_id ? { surfaceId: row.surface_id } : {}), ...(row.reason ? { reason: row.reason } : {}) }));
  }
  close() { this.db.close(); }
}
