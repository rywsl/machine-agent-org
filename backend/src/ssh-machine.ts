import { createHash } from "node:crypto";
import { SshCoreError, validSshRoot } from "./ssh-core";
import { validSshFingerprint } from "./git-ssh-policy";
import { randomUuid, SystemClock } from "./legacy/foundation";

/** Additive schema for SSH servers, SSH Machines, controlled skills and transfers. */
export const sshMachineSchema = `
  CREATE TABLE IF NOT EXISTS ssh_servers (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, user_name TEXT NOT NULL, credential_ref TEXT NOT NULL, host_key_pin TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ssh_machines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, server_id TEXT NOT NULL, transport_kind TEXT NOT NULL, transport_revision INTEGER NOT NULL, skill_pack_revision INTEGER NOT NULL, status TEXT NOT NULL, capability_profile TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ssh_machine_skills (id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, skill_id TEXT NOT NULL, skill_version TEXT NOT NULL, operations TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(machine_id, skill_id, skill_version));
  CREATE TABLE IF NOT EXISTS ssh_transfers (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, machine_id TEXT NOT NULL, server_id TEXT NOT NULL, source_revision INTEGER NOT NULL, archive_digest TEXT NOT NULL, remote_path TEXT NOT NULL, request_id TEXT NOT NULL, host_key_fingerprint TEXT NOT NULL, connection_generation INTEGER NOT NULL, lease_token TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ssh_call_receipts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, machine_id TEXT NOT NULL, server_id TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, status TEXT NOT NULL, effect_state TEXT NOT NULL, generation INTEGER NOT NULL, lease_token TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
`;

export type SshHostPin = { host: string; port: number; algorithm: "ssh-ed25519" | "ssh-rsa"; fingerprint: string };
export type SshServer = { serverId: string; projectId: string; host: string; port: number; user: string; credentialRef: string; hostKeyPin: SshHostPin; status: "active" | "revoked" | "offline"; revision: number; };
export type SshMachine = { machineId: string; projectId: string; serverId: string; transport: { kind: "ssh"; host: string; port: number; user: string; credentialRef: string; hostKeyPin: SshHostPin; transportRevision: number; }; skillPackRevision: number; status: "active" | "revoked" | "offline"; capabilityProfile: Record<string, unknown>; revision: number; };
export type SshSkillOperation = { skillId: string; version: string; operation: string; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown>; effect: "read" | "write"; supportedPlatforms: string[]; timeoutMs: number; requiredCapability?: string; failureMapping: Record<string, string>; idempotentQuery: boolean; };
export type SshTransferStatus = "queued" | "uploading" | "verified" | "failed" | "unknown" | "needs_reconcile";
export type SshTransferReceipt = { transferId: string; projectId: string; machineId: string; serverId: string; sourceRevision: number; sourceDigest: string; archiveDigest: string; archiveSize: number; manifestDigest: string; remotePath: string; requestId: string; hostKeyFingerprint: string; connectionGeneration: number; leaseToken: string; status: SshTransferStatus; error?: string; reconcileReceiptId?: string; createdAt: string; updatedAt: string; };
export type SshLease = { leaseToken: string; generation: number; };
export type SshMachineCall = { machineId: string; skillId: string; skillVersion: string; operation: string; args: Record<string, unknown>; scriptVersionId: string; requestId: string; lease: SshLease; };
export type SshCallReceipt = { receiptId: string; requestId: string; machineId: string; serverId: string; operation: string; status: "completed" | "failed" | "unknown" | "needs_reconcile"; effectState: "none" | "applied" | "unknown"; generation: number; leaseToken: string; outputDigest?: string; error?: string; createdAt: string; updatedAt: string; };

export function validateSshHostPin(pin: unknown, host: string, port: number): SshHostPin {
  if (!pin || typeof pin !== "object") throw new Error("SSH_HOST_KEY_UNKNOWN");
  const value = pin as Record<string, unknown>;
  if (value.host !== host || Number(value.port) !== port || (value.algorithm !== "ssh-ed25519" && value.algorithm !== "ssh-rsa") || !validSshFingerprint(value.fingerprint)) throw new Error("SSH_HOST_KEY_INVALID");
  return { host, port, algorithm: value.algorithm, fingerprint: value.fingerprint };
}
export function validateVaultReference(value: unknown): string {
  if (typeof value !== "string" || !/^vault:\/\/[A-Za-z0-9._:/-]+$/.test(value)) throw new Error("SSH_CREDENTIAL_REFERENCE_INVALID");
  return value;
}
export function registerSshServer(input: Omit<SshServer, "revision" | "status">): SshServer {
  const host = input.host.trim(); if (!host || host.length > 255 || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new Error("SSH_SERVER_INVALID");
  const credentialRef = validateVaultReference(input.credentialRef); const hostKeyPin = validateSshHostPin(input.hostKeyPin, host, input.port);
  return { ...input, host, credentialRef, hostKeyPin, status: "active", revision: 1 };
}
export function createSshMachine(server: SshServer, input: { machineId: string; capabilityProfile?: Record<string, unknown>; skillPackRevision?: number }): SshMachine {
  if (!input.machineId || !server.serverId || server.status !== "active") throw new Error("SSH_MACHINE_SERVER_UNAVAILABLE");
  return { machineId: input.machineId, projectId: server.projectId, serverId: server.serverId, transport: { kind: "ssh", host: server.host, port: server.port, user: server.user, credentialRef: server.credentialRef, hostKeyPin: server.hostKeyPin, transportRevision: 1 }, skillPackRevision: input.skillPackRevision ?? 1, status: "active", capabilityProfile: input.capabilityProfile ?? {}, revision: 1 };
}

/** Validates the small JSON-schema subset used by bound SSH skill operations.
 * The host owns the schema. Callers can only provide values for the bound schema.
 */
export function validateSshOperationSchema(value: unknown, schema: Record<string, unknown>, code: string): void {
  const type = typeof schema.type === "string" ? schema.type : undefined;
  const matches = type === undefined || type === "any"
    || (type === "object" && value !== null && typeof value === "object" && !Array.isArray(value))
    || (type === "array" && Array.isArray(value))
    || (type === "string" && typeof value === "string")
    || (type === "number" && typeof value === "number" && Number.isFinite(value))
    || (type === "integer" && typeof value === "number" && Number.isInteger(value))
    || (type === "boolean" && typeof value === "boolean");
  if (!matches) throw new Error(code);
  if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) throw new Error(code);
  if (type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required.filter(item => typeof item === "string") as string[] : [];
    for (const key of required) if (!(key in object)) throw new Error(code);
    const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties as Record<string, unknown> : {};
    if (schema.additionalProperties === false) for (const key of Object.keys(object)) if (!(key in properties)) throw new Error(code);
    for (const [key, child] of Object.entries(properties)) if (key in object && child && typeof child === "object" && !Array.isArray(child)) validateSshOperationSchema(object[key], child as Record<string, unknown>, code);
  }
  if (type === "array" && Array.isArray(value) && schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    for (const item of value) validateSshOperationSchema(item, schema.items as Record<string, unknown>, code);
  }
}

export function validateSkillOperation(operation: SshSkillOperation, call: SshMachineCall, machine: SshMachine): void {
  if (machine.status !== "active" || call.machineId !== machine.machineId) throw new Error("SSH_MACHINE_REVOKED");
  if (call.skillId !== operation.skillId || call.skillVersion !== operation.version || call.operation !== operation.operation) throw new Error("SSH_SKILL_BINDING_INVALID");
  if (!call.scriptVersionId || !call.requestId || !call.lease.leaseToken || !Number.isSafeInteger(call.lease.generation) || call.lease.generation < 1) throw new Error("SSH_MACHINE_CALL_FENCE_REQUIRED");
  if (operation.effect === "write" && machine.capabilityProfile[operation.requiredCapability ?? ""] !== true) throw new Error("SSH_SKILL_CAPABILITY_REQUIRED");
  if (operation.operation.toLowerCase().includes("shell") || operation.operation.toLowerCase().includes("command")) throw new Error("SSH_ARBITRARY_SHELL_FORBIDDEN");
  validateSshOperationSchema(call.args, operation.inputSchema ?? {}, "SSH_SKILL_INPUT_SCHEMA_INVALID");
}

/** An immutable CAS bundle resolved by the host, never bytes or a local path
 * from an HTTP request. A pre-built archive may be its own source object. */
export type ProjectTransferSource = {
  projectId: string; sourceRevision: number; archive: Uint8Array;
  sourceDigest?: string; archiveDigest?: string; manifestDigest?: string;
};
export type ProjectTransferRemote = {
  mkdir(path: string): Promise<void>;
  upload(path: string, data: Uint8Array): Promise<void>;
  size(path: string): Promise<number>;
  digest(path: string): Promise<string>;
  /** Same-filesystem atomic move, failing if the destination exists. */
  rename(from: string, to: string): Promise<void>;
};
export type ProjectTransferServiceOptions = {
  now?: () => string;
  uuid?: () => string;
  remote: ProjectTransferRemote;
  persist?: (receipt: SshTransferReceipt) => Promise<void>;
};
export const sshDigest = (bytes: Uint8Array | string) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
function transferError(error: unknown): string {
  const msg = error instanceof Error ? error.message : "";
  if (error instanceof SshCoreError && error.unknownEffect || /disconnect|timed? ?out|unknown|closed|abort/i.test(msg)) return "SSH_UNKNOWN_EFFECT";
  return /^SSH_[A-Z_]+$/.test(msg) ? msg : "SSH_TRANSFER_FAILED";
}
export class ProjectTransferService {
  private readonly now: () => string;
  private readonly uuid: () => string;
  constructor(private readonly options: ProjectTransferServiceOptions) {
    const clock = new SystemClock();
    this.now = options.now ?? (() => clock.now().toISOString());
    this.uuid = options.uuid ?? randomUuid;
  }

  private async verify(path: string, receipt: SshTransferReceipt): Promise<void> {
    const remote = this.options.remote;
    if (await remote.size(path + "/bundle") !== receipt.archiveSize) throw new Error("SSH_TRANSFER_SIZE_MISMATCH");
    if (await remote.digest(path + "/bundle") !== receipt.archiveDigest) throw new Error("SSH_TRANSFER_DIGEST_MISMATCH");
    if (await remote.digest(path + "/manifest") !== receipt.manifestDigest) throw new Error("SSH_TRANSFER_MANIFEST_MISMATCH");
  }

  async upload(input: {
    machine: SshMachine; server: SshServer; source: ProjectTransferSource;
    remotePath: string; requestId: string; lease: SshLease;
  }): Promise<SshTransferReceipt> {
    const { machine, server, source, remotePath, requestId, lease } = input;
    if (machine.projectId !== source.projectId || machine.projectId !== server.projectId || machine.serverId !== server.serverId) throw new Error("SSH_PROJECT_SCOPE_FORBIDDEN");
    if (server.status !== "active" || machine.status !== "active") throw new Error("SSH_SERVER_OFFLINE");
    const pin = validateSshHostPin(server.hostKeyPin, server.host, server.port);
    const binding = machine.transport;
    if (binding.host !== server.host || binding.port !== server.port || binding.user !== server.user || binding.credentialRef !== server.credentialRef
      || binding.hostKeyPin.algorithm !== pin.algorithm || binding.hostKeyPin.fingerprint !== pin.fingerprint) throw new Error("SSH_SERVER_IDENTITY_CHANGED");
    if (!validSshRoot(remotePath) || remotePath.includes(".mao-stage-")) throw new Error("SSH_REMOTE_PATH_INVALID");
    if (!requestId || !lease.leaseToken || !Number.isSafeInteger(lease.generation) || lease.generation < 1) throw new Error("SSH_TRANSFER_FENCE_REQUIRED");
    if (!Number.isSafeInteger(source.sourceRevision) || source.sourceRevision < 1 || !(source.archive instanceof Uint8Array)) throw new Error("SSH_SOURCE_INVALID");
    const archive = new Uint8Array(source.archive);
    const archiveDigest = sshDigest(archive);
    const sourceDigest = source.sourceDigest ?? archiveDigest;
    if (!/^sha256:[a-f0-9]{64}$/.test(sourceDigest) || (source.archiveDigest !== undefined && source.archiveDigest !== archiveDigest)) throw new Error("SSH_TRANSFER_DIGEST_INVALID");
    const transferId = "ssh-transfer:" + this.uuid();
    const stage = remotePath + ".mao-stage-" + sshDigest(transferId).slice(7, 39);
    const identity = {
      transferId, requestId, projectId: source.projectId, machineId: machine.machineId, serverId: server.serverId,
      sourceRevision: source.sourceRevision, sourceDigest, archiveDigest, archiveSize: archive.byteLength,
    };
    // The detached digest covers precisely the transmitted bytes. Including
    // transfer identity prevents adoption of a different upload of equal bytes.
    const manifest = new TextEncoder().encode(JSON.stringify({ schema: "mao.ssh-bundle/1", ...identity }));
    const manifestDigest = sshDigest(manifest);
    if (source.manifestDigest !== undefined && source.manifestDigest !== manifestDigest) throw new Error("SSH_TRANSFER_MANIFEST_MISMATCH");
    const at = this.now();
    const receipt: SshTransferReceipt = {
      ...identity, manifestDigest, remotePath, hostKeyFingerprint: pin.fingerprint, connectionGeneration: lease.generation,
      leaseToken: lease.leaseToken, status: "uploading", createdAt: at, updatedAt: at,
    };
    await this.options.persist?.(receipt);
    const remote = this.options.remote;
    let moved = false;
    try {
      await remote.mkdir(stage);
      await remote.upload(stage + "/manifest", manifest);
      await remote.upload(stage + "/bundle", archive);
      await this.verify(stage, receipt);
      await remote.rename(stage, remotePath);
      moved = true;
      await this.verify(remotePath, receipt);
      receipt.status = "verified";
    } catch (error) {
      receipt.error = transferError(error);
      receipt.status = receipt.error === "SSH_UNKNOWN_EFFECT" ? "unknown" : moved ? "needs_reconcile" : "failed";
    }
    receipt.updatedAt = this.now();
    await this.options.persist?.(receipt);
    return receipt;
  }

  async reconcile(receipt: SshTransferReceipt): Promise<SshTransferReceipt> {
    if (!["uploading", "unknown", "needs_reconcile"].includes(receipt.status)) return receipt;
    const next = { ...receipt, reconcileReceiptId: "ssh-reconcile:" + this.uuid(), updatedAt: this.now() };
    try {
      await this.verify(receipt.remotePath, receipt);
      next.status = "verified";
      delete next.error;
    } catch (error) {
      next.status = "needs_reconcile";
      next.error = transferError(error);
    }
    await this.options.persist?.(next);
    return next;
  }
}

export function archiveSshMachine(value: SshMachine): Record<string, unknown> { return { ...value, transport: { ...value.transport, credentialRef: "[REDACTED_CREDENTIAL_REF]" } }; }
