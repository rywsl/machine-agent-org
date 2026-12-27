import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { Fault, check, type Obj } from "./common";

export type LedgerInput = {
  requestId: string; sourceId: string; machineId: string; sourceGeneration?: string;
  actionId: string; surface: "native" | "cli"; revision: string; input: unknown;
};
export type LedgerReceipt = LedgerInput & {
  inputDigest: string; state: "returned" | "failed"; result?: unknown; errorCode?: string;
  reconciliationId?: string; reconcilerId?: string; evidenceDigest?: string; at: string;
};
type Operation = LedgerInput & { inputDigest: string; state: "pending" | "leased" | "returned" | "unknown" | "failed"; leaseId?: string; leaseEpoch: number; receipt?: LedgerReceipt; };
type Lease = { leaseId: string; requestId: string; owner: string; epoch: number; expiresAt: number };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = (value: string, field: string) => { check(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/.test(value), "INVALID_IDENTIFIER", field); return value; };
const now = () => Date.now();

/** Small Bun-only durable ledger used by the review prototype. It deliberately
 * mirrors the production mcp2cli state machine without importing MAO modules. */
export class Mcp2CliLedger {
  readonly db: Database;
  constructor(readonly path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp2cli_operations(
        request_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, machine_id TEXT NOT NULL,
        source_generation TEXT, action_id TEXT NOT NULL, surface TEXT NOT NULL,
        revision TEXT NOT NULL, input_digest TEXT NOT NULL, state TEXT NOT NULL,
        lease_id TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, receipt_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp2cli_leases(
        lease_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, owner TEXT NOT NULL,
        epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL
      );
    `);
  }
  private row(requestId: string): Operation | undefined {
    const row = this.db.query<any, [string]>("SELECT * FROM mcp2cli_operations WHERE request_id=?").get(requestId);
    if (!row) return undefined;
    return { requestId: row.request_id, sourceId: row.source_id, machineId: row.machine_id,
      ...(row.source_generation ? { sourceGeneration: row.source_generation } : {}), actionId: row.action_id,
      surface: row.surface, revision: row.revision, inputDigest: row.input_digest, state: row.state,
      ...(row.lease_id ? { leaseId: row.lease_id } : {}), leaseEpoch: row.lease_epoch,
      ...(row.receipt_json ? { receipt: JSON.parse(row.receipt_json) } : {}) };
  }
  private assertIdentity(existing: Operation, input: LedgerInput) {
    const generation = existing.sourceGeneration ?? undefined;
    if (generation !== input.sourceGeneration) throw new Fault("SOURCE_CHANGED");
    if (existing.inputDigest !== digest(input.input) || existing.sourceId !== input.sourceId || existing.machineId !== input.machineId
      || existing.actionId !== input.actionId || existing.surface !== input.surface || existing.revision !== input.revision)
      throw new Fault("REQUEST_CONFLICT");
  }
  begin(input: LedgerInput): Operation {
    id(input.requestId, "requestId"); id(input.sourceId, "sourceId"); id(input.machineId, "machineId"); id(input.actionId, "actionId"); id(input.revision, "revision");
    const existing = this.row(input.requestId);
    if (existing) { this.assertIdentity(existing, input); return existing; }
    const inputDigest = digest(input.input);
    this.db.query("INSERT INTO mcp2cli_operations(request_id,source_id,machine_id,source_generation,action_id,surface,revision,input_digest,state,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(input.requestId, input.sourceId, input.machineId, input.sourceGeneration ?? null, input.actionId, input.surface, input.revision, inputDigest, "pending", now());
    return this.row(input.requestId)!;
  }
  claim(requestId: string, owner: string, leaseSeconds = 30): Lease {
    id(requestId, "requestId"); id(owner, "owner"); check(Number.isFinite(leaseSeconds) && leaseSeconds > 0 && leaseSeconds <= 86400, "LEASE_INVALID");
    const operation = this.row(requestId); check(operation, "OPERATION_NOT_FOUND");
    if (operation.state === "returned" || operation.state === "failed") throw new Fault("OPERATION_TERMINAL");
    const current = operation.leaseId ? this.db.query<any, [string]>("SELECT * FROM mcp2cli_leases WHERE lease_id=?").get(operation.leaseId) : undefined;
    const at = now();
    if (current?.status === "active" && current.expires_at > at) {
      if (current.owner === owner) return { leaseId: current.lease_id, requestId, owner, epoch: current.epoch, expiresAt: current.expires_at };
      throw new Fault("LEASE_HELD");
    }
    if (current?.status === "active") {
      this.db.query("UPDATE mcp2cli_leases SET status='expired' WHERE lease_id=?").run(current.lease_id);
      this.db.query("UPDATE mcp2cli_operations SET state='unknown',lease_id=NULL,updated_at=? WHERE request_id=? AND state='leased'").run(at, requestId);
    }
    const epoch = operation.leaseEpoch + 1, leaseId = randomUUID(), expiresAt = at + leaseSeconds * 1000;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.query("INSERT INTO mcp2cli_leases(lease_id,request_id,owner,epoch,expires_at,status) VALUES(?,?,?,?,?,'active')").run(leaseId, requestId, owner, epoch, expiresAt);
      const changed = this.db.query("UPDATE mcp2cli_operations SET state='leased',lease_id=?,lease_epoch=?,updated_at=? WHERE request_id=? AND state IN ('pending','unknown') AND lease_id IS NULL").run(leaseId, epoch, at, requestId).changes;
      if (changed !== 1) throw new Fault("LEASE_CONFLICT");
      this.db.exec("COMMIT");
    } catch (error) { try { this.db.exec("ROLLBACK"); } catch {} throw error; }
    return { leaseId, requestId, owner, epoch, expiresAt };
  }
  renew(leaseId: string, owner: string, leaseSeconds = 30): Lease {
    const lease = this.db.query<any, [string]>("SELECT * FROM mcp2cli_leases WHERE lease_id=?").get(leaseId);
    check(lease && lease.owner === owner && lease.status === "active" && lease.expires_at > now(), "LEASE_EXPIRED");
    const operation = this.row(lease.request_id); check(operation?.state === "leased" && operation.leaseId === leaseId && operation.leaseEpoch === lease.epoch, "LEASE_CONFLICT");
    const expiresAt = now() + leaseSeconds * 1000;
    this.db.query("UPDATE mcp2cli_leases SET expires_at=? WHERE lease_id=?").run(expiresAt, leaseId);
    return { leaseId, requestId: lease.request_id, owner, epoch: lease.epoch, expiresAt };
  }
  returned(leaseId: string, owner: string, result: unknown): LedgerReceipt { return this.finish(leaseId, owner, "returned", result); }
  unknown(leaseId: string, owner: string, errorCode = "EFFECT_UNKNOWN"): void {
    const lease = this.currentLease(leaseId, owner); const operation = this.row(lease.request_id); check(operation?.state === "leased", "LEASE_CONFLICT");
    this.db.query("UPDATE mcp2cli_operations SET state='unknown',lease_id=NULL,updated_at=? WHERE request_id=? AND lease_epoch=?").run(now(), lease.request_id, lease.epoch);
    this.db.query("UPDATE mcp2cli_leases SET status='released' WHERE lease_id=?").run(leaseId);
    void errorCode;
  }
  reconcile(requestId: string, outcome: { state: "returned" | "failed"; result?: unknown; errorCode?: string; evidence: Obj; reconciliationId: string; reconcilerId: string }): LedgerReceipt {
    const operation = this.row(requestId); check(operation, "OPERATION_NOT_FOUND"); check(operation.state === "unknown", "RECONCILIATION_REQUIRED");
    id(outcome.reconciliationId, "reconciliationId"); id(outcome.reconcilerId, "reconcilerId");
    const evidence = outcome.evidence; check(evidence?.sourceId === operation.sourceId && evidence.machineId === operation.machineId && evidence.actionId === operation.actionId
      && evidence.revision === operation.revision && evidence.inputDigest === operation.inputDigest && (evidence.sourceGeneration ?? undefined) === operation.sourceGeneration, "EVIDENCE_MISMATCH");
    const evidenceDigest = digest(evidence), at = new Date().toISOString();
    const receipt: LedgerReceipt = { ...operation, input: undefined, inputDigest: operation.inputDigest, state: outcome.state,
      ...(outcome.state === "returned" ? { result: outcome.result } : { errorCode: outcome.errorCode ?? "EFFECT_FAILED" }),
      reconciliationId: outcome.reconciliationId, reconcilerId: outcome.reconcilerId, evidenceDigest, at } as LedgerReceipt;
    this.db.query("UPDATE mcp2cli_operations SET state=?,receipt_json=?,updated_at=? WHERE request_id=? AND state='unknown'").run(outcome.state, JSON.stringify(receipt), now(), requestId);
    return receipt;
  }
  private currentLease(leaseId: string, owner: string): any { const lease = this.db.query<any, [string]>("SELECT * FROM mcp2cli_leases WHERE lease_id=?").get(leaseId); check(lease && lease.owner === owner && lease.status === "active" && lease.expires_at > now(), "LEASE_EXPIRED"); return lease; }
  private finish(leaseId: string, owner: string, state: "returned", result: unknown): LedgerReceipt {
    const lease = this.currentLease(leaseId, owner), operation = this.row(lease.request_id); check(operation?.state === "leased" && operation.leaseEpoch === lease.epoch, "LEASE_CONFLICT");
    const receipt: LedgerReceipt = { ...operation, state, result, at: new Date().toISOString() };
    this.db.query("UPDATE mcp2cli_operations SET state='returned',receipt_json=?,lease_id=NULL,updated_at=? WHERE request_id=? AND lease_epoch=?").run(JSON.stringify(receipt), now(), lease.request_id, lease.epoch);
    this.db.query("UPDATE mcp2cli_leases SET status='released' WHERE lease_id=?").run(leaseId);
    return receipt;
  }
  get(requestId: string) { return this.row(requestId); }
  receipt(requestId: string) { return this.row(requestId)?.receipt; }
  close() { this.db.close(); }
}
