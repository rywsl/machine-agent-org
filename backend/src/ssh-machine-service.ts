import { withReviewTransaction } from "./human-lock-context";
import { randomUuid, SystemClock } from "./legacy/foundation";
import { SshCore, SshCoreError, sshReadOperation, validSshRoot, type SshCoreConnection, type SshCoreSession, type SshSessionFactory } from "./ssh-core";
import { SshTransportError, sshErrorCodes } from "./git-core/ssh/errors";
import type { GitSshSigner } from "./git-credentials";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { ProjectTransferService, createSshMachine, sshDigest, type ProjectTransferSource, type ProjectTransferRemote, type SshServer, type SshTransferReceipt } from "./ssh-machine";
import type { SshMachineService } from "./ssh-machine-http";
import { frameDeltaReference, verifyFrameDelta } from "./ssh-perf";
import { assertSshBenchmarkEnvironment, registerPerformanceSsh, type PerformanceSshAccess } from "./ssh-performance-command";

type Json = Record<string, unknown>;
type Request = { requestId: string; principalId?: string; principalKind?: string; generation?: number; leaseToken?: string; fence?: () => Promise<void> };
export type SshMachineServiceOptions = {
  /** Explicit, host-owned non-production environment binding and Operator grant. */
  performance?: PerformanceSshAccess;
  /** The resolver must authorize this exact server, user, project and pin. */
  resolveCredential: (ref: string, server: Readonly<SshServer>) => Promise<GitSshSigner>;
  remoteRoot: (server: Readonly<SshServer>) => string;
  resolveSource: (source: { projectId: string; sourceRevision?: number; bundleRef?: string }) => Promise<ProjectTransferSource>;
  /** Check a live Operator claim, promoted bundle, script version and action grant.
   * Called again before each wire effect including rename. */
  authorizeScript?: (input: { principalId?: string; principalKind?: string; machineId: string; projectId: string; generation: number; leaseToken: string;
    scriptVersionId: string; scriptBundleDigest: string; skillId: string; skillVersion: string; operation: string;
    requestId: string; write: boolean; args: Json }) => Promise<boolean>;
  factory?: SshSessionFactory;
  timeoutMs?: number;
  leaseMs?: number;
  now?: () => string;
  monotonic?: () => number;
};

function sourceSelector(input: Json) {
  const revision = String(input.sourceRevision ?? "").replace(/^rev-/, "");
  const bundleRef = input.bundleRef;
  if (revision && bundleRef === undefined && /^[1-9]\d*$/.test(revision) && Number.isSafeInteger(Number(revision))) {
    return { sourceRevision: Number(revision) };
  }
  if (!revision && typeof bundleRef === "string" && /^sha256:[a-f0-9]{64}$/.test(bundleRef)) return { bundleRef };
  throw new Error("SSH_PROJECT_SOURCE_REQUIRED");
}

function serviceError(error: unknown): Error {
  if (error instanceof SshCoreError) return new Error(error.code);
  if (error instanceof SshTransportError && error.code === sshErrorCodes.hostKeyChanged) return new Error("SSH_HOST_KEY_CHANGED");
  const message = error instanceof Error ? error.message : "";
  if (/^SSH_[A-Z_]+$/.test(message)) return new Error(message);
  if (/authenticat|public key/i.test(message)) return new Error("SSH_CREDENTIAL_UNAVAILABLE");
  if (/timed? ?out/i.test(message)) return new Error("SSH_TIMEOUT");
  return new Error("SSH_SERVER_OFFLINE");
}

/** Commands use independent channels. The shared Git TCP implementation supports
 * one exec per connection, so every channel is independently pinned and fenced. */
function transferRemote(withChannel: <T>(fn: (session: SshCoreSession) => Promise<T>) => Promise<T>): ProjectTransferRemote {
  const run = async (operation: string, executable: string, args: string[], effect: "read" | "write") => {
    const result = await withChannel(session => session.typedExec({ operation, executable, args, effect }));
    return new TextDecoder().decode(result.value).trim();
  };
  return {
    async mkdir(path) { await run("stage", "mkdir", [path], "write"); },
    async upload(path, bytes) { await withChannel(session => session.upload(path, bytes)); },
    async size(path) {
      const result = await run("size", "stat", [path], "read");
      if (!/^\d+$/.test(result)) throw new Error("SSH_TRANSFER_SIZE_MISMATCH");
      return Number(result);
    },
    async digest(path) {
      const result = await run("digest", "sha256sum", [path], "read");
      if (!/^[a-f0-9]{64}  /.test(result) || result.slice(66) !== path) throw new Error("SSH_TRANSFER_DIGEST_MISMATCH");
      return "sha256:" + result.slice(0, 64);
    },
    async rename(from, to) {
      try { await run("publish", "mv", [from, to], "write"); }
      catch (error) {
        if (error instanceof SshCoreError && error.code === "SSH_OPERATION_FAILED") throw new Error("SSH_PUBLISH_REFUSED");
        throw error;
      }
    },
  };
}

export function createSshMachineService(repo: ProfessorDevelopmentRepository, options: SshMachineServiceOptions): SshMachineService {
  const clock = new SystemClock();
  const now = options.now ?? (() => clock.now().toISOString());
  const db = repo.stateDatabase();

  async function withMachine<T>(row: Json, context: Request, script: Json | undefined,
    action: (machine: ReturnType<typeof createSshMachine>, server: SshServer, lease: { generation: number; leaseToken: string },
      root: string, remote: ProjectTransferRemote, read: (operation: string, bundle?: { path: string; digest: string }) => Promise<Json>) => Promise<T>): Promise<T> {
    const machineId = String(row.machineId ?? "");
    const current = await repo.get("ssh_machines", machineId);
    if (!current || current.payload.projectId !== row.projectId || current.payload.serverId !== row.serverId) throw new Error("SSH_PROJECT_SCOPE_FORBIDDEN");
    const machineRow = current.payload;
    if (!["ready", "active"].includes(String(current.status))) throw new Error("SSH_MACHINE_REVOKED");
    const generation = Number(machineRow.generation);
    if (!Number.isSafeInteger(generation) || generation < 1 || context.generation !== undefined && generation !== context.generation) throw new Error("SSH_GENERATION_CONFLICT");
    const serverId = String(machineRow.serverId);
    const loadServer = async () => {
      const persisted = await repo.get("ssh_servers", serverId);
      if (!persisted || persisted.status !== "active") throw new Error("SSH_SERVER_REVOKED");
      const server = persisted.payload as unknown as SshServer;
      if (server.serverId !== serverId || server.projectId !== machineRow.projectId
        || server.host !== machineRow.host || server.port !== machineRow.port || server.user !== machineRow.user
        || server.credentialRef !== machineRow.credentialRef || JSON.stringify(server.hostKeyPin) !== JSON.stringify(machineRow.hostKeyPin)) {
        throw new Error("SSH_SERVER_IDENTITY_CHANGED");
      }
      return server;
    };
    const server = await loadServer();
    const machine = createSshMachine(server, { machineId });
    const root = options.remoteRoot(server);
    if (!validSshRoot(root)) throw new Error("SSH_REMOTE_PATH_INVALID");
    const lease = { generation, leaseToken: randomUuid() };
    const expiry = Date.parse(now()) + (options.leaseMs ?? 120_000);
    if (!Number.isSafeInteger(expiry) || Number(machineRow.leaseUntil ?? 0) > Date.parse(now())) throw new Error("SSH_LEASE_BUSY");
    const claimed = { ...machineRow, leaseUntil: expiry, leaseToken: lease.leaseToken };
    const update = (expected: Json, payload: Json) => db.query("UPDATE ssh_machines SET payload=? WHERE id=? AND status=? AND payload=?")
      .run(JSON.stringify(payload), machineId, current.status, JSON.stringify(expected));
    const assertScript = async () => {
      if (!script) return;
      await context.fence?.();
      const { scriptVersionId, scriptBundleDigest, skillVersion, skillId, operation } = script;
      if (operation === "perf.benchmark") {
        const environment = options.performance?.environment(server.projectId, machineId);
        await assertSshBenchmarkEnvironment(repo, server.projectId, environment);
      }
      if (typeof scriptVersionId !== "string" || !scriptVersionId || typeof scriptBundleDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(scriptBundleDigest)
        || typeof skillId !== "string" || typeof skillVersion !== "string" || typeof operation !== "string" || !context.leaseToken
        || !await options.authorizeScript?.({ principalId: context.principalId, principalKind: context.principalKind, machineId, projectId: server.projectId, generation, leaseToken: context.leaseToken,
          scriptVersionId, scriptBundleDigest, skillId, skillVersion, operation, args: script.args as Json,
          requestId: context.requestId, write: script.effect === "write" })) throw new Error("SSH_SCRIPT_GRANT_REQUIRED");
    };
    await assertScript();
    if ((await update(machineRow, claimed)).changes !== 1) throw new Error("SSH_LEASE_CONFLICT");
    try {
      const validateLease = async () => {
        const live = await repo.get("ssh_machines", machineId);
        if (!live || live.status !== current.status || live.payload.generation !== generation || live.payload.leaseToken !== lease.leaseToken
          || Date.parse(now()) >= expiry) throw new Error("SSH_LEASE_EXPIRED");
        await loadServer();
        await assertScript();
      };
      const core = new SshCore({ factory: options.factory, validateLease, resolveCredential: ref => options.resolveCredential(ref, server) });
      const hostLimit = options.timeoutMs ?? 15_000;
      const timeoutMs = script ? Math.min(hostLimit, Number(script.timeoutMs ?? hostLimit)) : hostLimit;
      const connection: SshCoreConnection = { ...machine.transport, remoteRoot: root, maxOutputBytes: 64 * 1024, timeoutMs };
      async function channel<R>(run: (session: SshCoreSession) => Promise<R>): Promise<R> {
        const session = await core.connect(connection, { lease, requestId: context.requestId }).catch(error => { throw serviceError(error); });
        try { return await run(session); }
        finally { await session.close(); }
      }
      const read = async (operation: string, bundle?: { path: string; digest: string }) => {
        const op = bundle ? { operation, effect: "read" as const, executable: "/usr/bin/python3", args: [bundle.path, bundle.digest] } : sshReadOperation(operation);
        const result = await channel(session => session.typedExec(op));
        const output = new TextDecoder().decode(result.value).trim();
        return { operation, output, outputDigest: result.receipt.resultDigest };
      };
      return await action(machine, server, lease, root, transferRemote(channel), read);
    } finally {
      // A revoke or replacement fences this owner. Never restore its prior row.
      await update(claimed, machineRow);
    }
  }

  // Even the final post-rename receipt is fenced. If ownership is lost, the
  // persisted uploading receipt remains available to a read-only reconciler.
  const persistFor = (leaseToken: string) => async (receipt: SshTransferReceipt) => {
    await withReviewTransaction(repo, async tx => {
      const live = await tx.get("ssh_machines", receipt.machineId);
      const server = await tx.get("ssh_servers", receipt.serverId);
      if (!live || live.payload.generation !== receipt.connectionGeneration || live.payload.leaseToken !== leaseToken
        || server?.status !== "active" || !(Number(live.payload.leaseUntil) > Date.parse(now()))) throw new Error(
          receipt.status === "uploading" ? "SSH_LEASE_EXPIRED" : "SSH_RECONCILE_REQUIRED");
      const prior = await tx.get("ssh_transfers", receipt.transferId);
      const revision = Number(prior?.revision ?? 0) + 1;
      await tx.saveSshTransfer({ id: receipt.transferId, status: receipt.status, revision, payload: { ...receipt, revision },
        createdAt: receipt.createdAt, updatedAt: receipt.updatedAt });
    });
  };

  async function transfer(machineRow: Json, input: Json, request: Request, script?: Json) {
    const selector = sourceSelector(input);
    return withMachine(machineRow, request, script, async (machine, server, lease, root, remote) => {
      const source = await options.resolveSource({ projectId: machine.projectId, ...selector });
      if (!source || source.projectId !== machine.projectId || selector.sourceRevision !== undefined && source.sourceRevision !== selector.sourceRevision
        || selector.bundleRef !== undefined && selector.bundleRef !== sshDigest(source.archive)) throw new Error("SSH_PROJECT_SOURCE_MISMATCH");
      const remotePath = String(input.remotePath ?? root + "/release-" + source.sourceRevision);
      if (!remotePath.startsWith(root + "/") || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(remotePath.slice(root.length + 1))) throw new Error("SSH_REMOTE_PATH_INVALID");
      const history = await repo.list("ssh_transfers", "machine_id=? AND project_id=?", [machine.machineId, machine.projectId]);
      const prior = history.find(item => item.payload.requestId === request.requestId);
      if (prior) {
        if (prior.payload.sourceRevision !== source.sourceRevision || prior.payload.archiveDigest !== sshDigest(source.archive)
          || prior.payload.remotePath !== remotePath) throw new Error("SSH_REQUEST_CONFLICT");
        return prior.payload;
      }
      if (history.some(item => item.payload.remotePath === remotePath && ["uploading", "unknown", "needs_reconcile"].includes(String(item.status)))) {
        throw new Error("SSH_RECONCILE_REQUIRED");
      }
      return new ProjectTransferService({ remote, now, persist: persistFor(lease.leaseToken) }).upload({ machine, server, source, remotePath, requestId: request.requestId, lease });
    });
  }

  const service: SshMachineService = {
    durableTransfers: true,
    health: (row, context) => withMachine(row, context, undefined, (_m, _s, _l, _root, _r, read) => read("health")),
    inspect: (row, context) => withMachine(row, context, undefined, (_m, _s, _l, _root, _r, read) => read("inspect")),
    transfer: (row, input, context) => transfer(row, input, context),
    async reconcile(payload, context) {
      const row = await repo.get("ssh_machines", String(payload.machineId));
      if (!row || row.payload.projectId !== payload.projectId || row.payload.serverId !== payload.serverId) throw new Error("SSH_PROJECT_SCOPE_FORBIDDEN");
      return withMachine(row.payload, context, undefined, async (_machine, server, lease, root, remote) => {
        const current = (await repo.get("ssh_transfers", String(payload.transferId)))?.payload as unknown as SshTransferReceipt;
        if (!current || current.machineId !== row.id || current.projectId !== server.projectId || current.serverId !== server.serverId
          || !current.remotePath.startsWith(root + "/") || current.hostKeyFingerprint !== server.hostKeyPin.fingerprint
          || current.connectionGeneration !== row.payload.generation) throw new Error("SSH_GENERATION_CONFLICT");
        return new ProjectTransferService({ remote, now, persist: persistFor(lease.leaseToken) }).reconcile(current);
      });
    },
    async call(row, input, context) {
      const args = input.args as Json;
      if (input.operation === "perf.benchmark") {
        if (input.effect !== "read" || Object.keys(args).length !== 1 || typeof args.transferId !== "string") throw new Error("SSH_SKILL_INPUT_SCHEMA_INVALID");
        const id = args.transferId;
        return withMachine(row, context, input, async (machine, server, lease, root, remote, read) => {
          const environment = await assertSshBenchmarkEnvironment(repo, machine.projectId, options.performance?.environment(machine.projectId, machine.machineId));
          const transfer = (await repo.get("ssh_transfers", id))?.payload as unknown as SshTransferReceipt | undefined;
          if (!transfer || transfer.projectId !== machine.projectId || transfer.machineId !== machine.machineId || transfer.serverId !== machine.serverId
            || transfer.hostKeyFingerprint !== server.hostKeyPin.fingerprint || transfer.connectionGeneration !== lease.generation
            || !transfer.remotePath.startsWith(root + "/")) throw new Error("SSH_TRANSFER_IDENTITY_CHANGED");
          if (transfer.status !== "verified") throw new Error("SSH_RECONCILE_REQUIRED");
          const source = await options.resolveSource({ projectId: machine.projectId, sourceRevision: transfer.sourceRevision });
          if (source.projectId !== machine.projectId || source.sourceRevision !== transfer.sourceRevision ||
            sshDigest(source.archive) !== transfer.archiveDigest) throw new Error("SSH_PROJECT_SOURCE_MISMATCH");
          frameDeltaReference(source.archive);
          const start = options.monotonic?.() ?? 0;
          if (await remote.digest(transfer.remotePath + "/manifest") !== transfer.manifestDigest) throw new Error("SSH_TRANSFER_MANIFEST_MISMATCH");
          const result = await read("perf.benchmark", { path: transfer.remotePath + "/bundle", digest: transfer.archiveDigest });
          const comparison = verifyFrameDelta(String(result.output), source.archive);
          await context.fence?.();
          const current = await assertSshBenchmarkEnvironment(repo, machine.projectId, options.performance?.environment(machine.projectId, machine.machineId));
          if (current.environmentId !== environment.environmentId || current.kind !== environment.kind || current.revision !== environment.revision) throw new Error("SSH_PERF_ENVIRONMENT_FORBIDDEN");
          return { ...comparison, operation: input.operation, sourceTransferId: id, archiveDigest: transfer.archiveDigest, sourceRevision: transfer.sourceRevision,
            environment, outputDigest: result.outputDigest, remoteRoundTripMs: options.monotonic ? options.monotonic() - start : undefined };
        });
      }
      if (input.operation === "project.upload") {
        if (input.effect !== "write" || input.writeAllowed !== true || Object.keys(args).some(key => !["sourceRevision", "bundleRef"].includes(key))) throw new Error("SSH_SKILL_WRITE_FORBIDDEN");
        return transfer(row, args, context, input);
      }
      if (input.effect !== "read" || Object.keys(args).length !== 0) throw new Error("SSH_SKILL_INPUT_SCHEMA_INVALID");
      return withMachine(row, context, input, (_m, _s, _l, _root, _r, read) => read(String(input.operation)));
    },
  };
  if (options.performance) registerPerformanceSsh(repo, service, options.performance);
  return service;
}
