import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { createHash } from "node:crypto";
import { sshReadOperation, SshCoreError } from "./ssh-core";
import { registerSshServer, validateSshOperationSchema, type SshHostPin } from "./ssh-machine";
import { withReviewTransaction } from "./human-lock-context";
import { savePerformanceRecord } from "./performance-store";
export { performanceSshCommand } from "./ssh-performance-command";

type Principal = { role?: string; principalId?: string; principalKind?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
export type SshMachineService = {
  durableTransfers?: boolean;
  call?: (machine: Record<string, unknown>, input: Record<string, unknown>, context: { requestId: string; principalId?: string; principalKind?: string; leaseToken?: string; generation: number; fence?: () => Promise<void> }) => Promise<unknown>;
  transfer?: (machine: Record<string, unknown>, input: Record<string, unknown>, context: { requestId: string; leaseToken?: string; generation: number }) => Promise<unknown>;
  reconcile?: (transfer: Record<string, unknown>, context: { requestId: string; leaseToken?: string; generation: number }) => Promise<unknown>;
  health?: (machine: Record<string, unknown>, context: { requestId: string }) => Promise<unknown>;
  inspect?: (machine: Record<string, unknown>, context: { requestId: string }) => Promise<unknown>;
};
type Options = { clock?: Clock; uuid?: () => string; service?: SshMachineService; fence?: () => Promise<void>; runId?: string };
const allowed = (p: Principal) => ["admin", "foreman", "professor", "user"].includes(String(p.role));
const actor = (p: Principal) => ({ principalId: p.principalId ?? p.role ?? "unknown", principalKind: p.role === "professor" ? "agent" : p.principalKind ?? (p.role === "foreman" ? "foreman" : p.role === "admin" ? "admin" : "human") });
const scope = (p: Principal, projectId: string) => !p.scoped || p.role === "admin" || Boolean(p.projects?.has("*") || p.projects?.has(projectId));
const json = (respond: Respond, body: unknown, status = 200) => respond(body, status);
const fail = (respond: Respond, code: string, status = 400) => respond({ code }, status);
const digest = (value: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
const entity = (id: string, payload: Record<string, unknown>, status: string, at: string): PersistedEntity => ({ id, payload, status, revision: Number(payload.revision ?? 1), createdAt: String(payload.createdAt ?? at), updatedAt: at });
const bodyOf = async (request: Request) => { const value = await request.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const rows = (repository: ProfessorDevelopmentRepository, table: string, where = "1=1", params: unknown[] = []) => repository.list(table, where, params);
const one = (repository: ProfessorDevelopmentRepository, table: string, id: string) => repository.get(table, id);
const vaultRef = (value: unknown) => typeof value === "string" && /^vault:\/\/[A-Za-z0-9._:/-]+$/.test(value) ? value : undefined;
const requestId = (input: Record<string, unknown>, uuid: () => string) => typeof input.requestId === "string" && /^[\w.:/-]{1,128}$/.test(input.requestId) ? input.requestId : `ssh:${uuid()}`;
const redact = (value: unknown): unknown => {
  if (typeof value === "string" && /vault:\/\/|-----BEGIN .*PRIVATE KEY-----|(?:token|password|cookie|secret|authorization)\s*[:=]/i.test(value)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "leaseUntil" || key === "leaseToken" || key === "credentialRef") continue;
    if (key === "hostKeyPin" && item && typeof item === "object" && !Array.isArray(item)) {
      const fingerprint = (item as Record<string, unknown>).fingerprint;
      result[key] = typeof fingerprint === "string" ? { fingerprint } : { fingerprint: "[REDACTED]" };
    } else if (key.toLowerCase().includes("secret") || key.toLowerCase().includes("token") || key.toLowerCase().includes("password") || key.toLowerCase().includes("credential") || key.toLowerCase().includes("privatekey") || key.toLowerCase().includes("private_key")) result[key] = "[REDACTED]";
    else result[key] = redact(item);
  }
  return result;
};
const projectPayload = (row: PersistedEntity) => redact({ id: row.id, ...row.payload, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt }) as Record<string, unknown>;
const publicPayload = (row: PersistedEntity) => projectPayload(row);
async function writeReceipt(repository: ProfessorDevelopmentRepository, p: Principal, input: Record<string, unknown>, at: string, uuid: () => string) {
  const safeInput = redact(input) as Record<string, unknown>;
  const value = { ...safeInput, receiptId: `ssh-receipt:${uuid()}`, actor: actor(p), createdAt: at, digest: digest(safeInput) };
  await repository.saveSshCallReceipt(entity(String(value.receiptId), value, String(safeInput.status ?? "completed"), at));
  await writeAudit(repository, p, String(input.operation), String(input.projectId), String(input.machineId ?? input.serverId ?? input.projectId), value.receiptId, at);
  return value;
}
async function writeAudit(repository: ProfessorDevelopmentRepository, p: Principal, action: string, projectId: string, target: string, receiptId: string, at: string) {
  await repository.saveProfessorAuditEvent(entity(`ssh-audit:${randomUuid()}`, { projectId, actorId: actor(p).principalId, actorKind: actor(p).principalKind, action, target, receiptId, digest: digest({ action, target, projectId, receiptId }) }, "completed", at));
}

export async function handleSshMachineHttp(request: Request, pathname: string, principal: Principal, repository: ProfessorDevelopmentRepository, respond: Respond, prefix: "/api/v1" | "/api/async", options: Options = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/ssh/`)) return undefined;
  const operator = principal.role === "operator" && options.service?.durableTransfers && principal.principalId &&
    request.method === "POST" && /^\/ssh\/machines\/[^/]+\/call$/.test(pathname.slice(prefix.length));
  if (!allowed(principal) && !operator) return respond({ code: "FORBIDDEN_ROLE" }, 403);
  type Json = Record<string, unknown>;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? new SystemClock();
  const at = () => clock.now().toISOString();
  const uuid = options.uuid ?? randomUuid;
  const collection = /^\/ssh\/(servers|machines|transfers|receipts)(?:\/([^/]+))?$/.exec(relative);
  const action = /^\/ssh\/machines\/([^/]+)\/(call|health|inspect|skills|revoke)$/.exec(relative);
  const revoke = /^\/ssh\/servers\/([^/]+)\/(revoke|revoke-credential)$/.exec(relative);
  const reconcile = /^\/ssh\/transfers\/([^/]+)\/reconcile$/.exec(relative);
  const command = /^\/ssh\/commands\/(server\.(?:list|status|inspect|health|upload-bundle|reconcile)|project\.upload)$/.exec(relative);
  const input = method === "POST" ? await bodyOf(request) : {};
  const rid = requestId(input, uuid);
  const visible = (row: PersistedEntity) => scope(principal, String(row.payload.projectId));
  const record = (details: Json) => writeReceipt(repository, principal, { requestId: rid, ...details }, at(), uuid);
  const issue = (code: string, status = 400) => fail(respond, code, status);
  const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
  const service = options.service;
  let audit: Json | undefined;
  try {
    if (collection && method === "GET") {
      const resource = collection[1]!;
      const table = resource === "receipts" ? "ssh_call_receipts" : "ssh_" + resource;
      if (collection[2]) {
        const row = await one(repository, table, decodeURIComponent(collection[2]));
        if (!row || !visible(row)) return issue("SSH_RESOURCE_NOT_FOUND", 404);
        return json(respond, { [resource.slice(0, -1)]: publicPayload(row) });
      }
      const project = new URL(request.url).searchParams.get("projectId");
      const list = (await rows(repository, table)).filter(visible).filter(row => !project || row.payload.projectId === project);
      return json(respond, { [resource]: list.map(publicPayload) });
    }
    if (action?.[2] === "skills" && method === "GET") {
      const machineId = decodeURIComponent(action[1]!);
      const row = await one(repository, "ssh_machines", machineId);
      if (!row || !visible(row)) return issue("SSH_MACHINE_NOT_FOUND", 404);
      return json(respond, { skills: (await rows(repository, "ssh_machine_skills", "machine_id=?", [machineId])).map(publicPayload) });
    }
    if (method !== "POST") return issue("METHOD_NOT_ALLOWED", 405);
    if (input.requestId !== undefined && input.requestId !== rid) return issue("SSH_REQUEST_ID_INVALID");
    if (Object.keys(input).some(key => /^(?:command|shell|env|environment|sudo|agentForwarding|portForwarding|password|privateKey|sshAgent)$/i.test(key))) return issue("SSH_ARBITRARY_SHELL_FORBIDDEN");
    if (principal.role === "professor" && (collection || revoke || action?.[2] === "skills" || action?.[2] === "revoke" || /upload/.test(command?.[1] ?? ""))) return issue("FORBIDDEN_SCOPE", 403);
    if (collection && (collection[1] === "servers" || collection[1] === "machines")) {
      const projectId = String(input.projectId ?? "");
      if (!projectId || !scope(principal, projectId)) return issue("FORBIDDEN_SCOPE", 403);
      const id = collection[2] && decodeURIComponent(collection[2]);
      if (collection[1] === "servers") {
        const host = String(input.host ?? ""), user = String(input.user ?? ""), port = Number(input.port ?? 22);
        if (!/^[A-Za-z0-9._:-]{1,255}$/.test(host) || !/^[A-Za-z0-9._@-]{1,128}$/.test(user) || user === "root") return issue("SSH_SERVER_INPUT_INVALID");
        const credentialRef = vaultRef(input.credentialRef);
        if (!credentialRef) return issue("SSH_CREDENTIAL_REF_INVALID");
        const serverId = id ?? "ssh-server:" + uuid();
        if (await one(repository, "ssh_servers", serverId)) return issue("SSH_SERVER_EXISTS", 409);
        const server = registerSshServer({ serverId, projectId, host, user, port, credentialRef, hostKeyPin: input.hostKeyPin as SshHostPin });
        await repository.saveSshServer(entity(serverId, server, server.status, at()));
        const safe = redact(server);
        const receipt = await record({ operation: "ssh.server.register", projectId, serverId, revision: 1, status: "completed", result: safe });
        return json(respond, { server: safe, receipt }, 201);
      }
      const machineId = id ?? "ssh-machine:" + uuid(), serverId = String(input.serverId ?? "");
      const server = await one(repository, "ssh_servers", serverId);
      if (!server || server.payload.projectId !== projectId) return issue("SSH_SERVER_NOT_FOUND", 404);
      if (server.status !== "active") return issue("SSH_SERVER_REVOKED", 409);
      if (await one(repository, "ssh_machines", machineId)
        || (await rows(repository, "ssh_machines", "server_id=?", [serverId])).some(row => row.status !== "revoked")) return issue("SSH_MACHINE_EXISTS", 409);
      const { host, port, user, credentialRef, hostKeyPin } = server.payload;
      const machine = { machineId, projectId, serverId, host, port, user, credentialRef, hostKeyPin, transportKind: "ssh",
        transportRevision: 1, skillPackRevision: 1, status: "ready", generation: 1, revision: 1, capabilityProfile: { transport: "ssh" } };
      await repository.saveSshMachine(entity(machineId, machine, "ready", at()));
      const safe = redact(machine);
      const receipt = await record({ operation: "ssh.machine.register", projectId, machineId, serverId, revision: 1, status: "completed", result: safe });
      return json(respond, { machine: safe, receipt }, 201);
    }
    const revokeMachine = async (row: PersistedEntity) => {
      const next: Json = { ...row.payload, status: "revoked", revokedAt: at(), revision: (row.revision ?? 1) + 1, generation: Number(row.payload.generation) + 1 };
      delete next.leaseToken;
      delete next.leaseUntil;
      await repository.saveSshMachine(entity(row.id, next, "revoked", at()));
      return redact(next);
    };
    if (revoke) {
      const serverId = decodeURIComponent(revoke[1]!);
      const row = await one(repository, "ssh_servers", serverId);
      if (!row || !visible(row)) return issue("SSH_SERVER_NOT_FOUND", 404);
      const credential = revoke[2] === "revoke-credential";
      const server = { ...row.payload, status: "revoked", revision: (row.revision ?? 1) + 1, revokedAt: at(),
        ...(credential ? { credentialRef: "[REVOKED]", credentialRevokedAt: at() } : {}) };
      await repository.saveSshServer(entity(serverId, server, "revoked", at()));
      for (const machine of await rows(repository, "ssh_machines", "server_id=?", [serverId])) await revokeMachine(machine);
      const receipt = await record({ operation: "ssh.server." + revoke[2], projectId: row.payload.projectId, serverId, revision: server.revision, status: "completed" });
      return json(respond, { server: redact(server), receipt });
    }
    const operation = command?.[1] ?? (reconcile ? "server.reconcile" : action?.[2]);
    if (!operation) return undefined;
    if (command && (!input.projectId || !scope(principal, String(input.projectId)))) return issue("FORBIDDEN_SCOPE", 403);
    if (operation === "server.list") {
      const result = (await rows(repository, "ssh_servers", "project_id=?", [input.projectId])).map(publicPayload);
      return json(respond, { result, receipt: await record({ projectId: input.projectId, operation: "ssh.server.list", status: "completed", result }) }, 201);
    }
    const previous = operation === "server.reconcile" ? await one(repository, "ssh_transfers", reconcile ? decodeURIComponent(reconcile[1]!) : String(input.transferId)) : undefined;
    if (operation === "server.reconcile" && (!previous || !visible(previous))) return issue("SSH_TRANSFER_NOT_FOUND", 404);
    const target = action ? decodeURIComponent(action[1]!) : String(input.machineId ?? previous?.payload.machineId ?? "");
    const row = await one(repository, "ssh_machines", target) ?? (command && (await rows(repository, "ssh_machines", "server_id=?", [target])).find(item => item.status !== "revoked"));
    if (!row) return issue("SSH_MACHINE_NOT_FOUND", 404);
    const machine = row.payload;
    const machineId = row.id, projectId = String(machine.projectId), serverId = String(machine.serverId);
    if (!visible(row) || input.projectId !== undefined && input.projectId !== projectId || previous && (previous.payload.projectId !== projectId
      || previous.payload.machineId !== machineId || previous.payload.serverId !== serverId)) return issue("FORBIDDEN_SCOPE", 403);
    const generation = Number(machine.generation);
    audit = { operation: "ssh." + (action ? "machine." : "") + operation, projectId, machineId, serverId, revision: row.revision, generation,
      hostKeyFingerprint: (machine.hostKeyPin as SshHostPin)?.fingerprint };
    if (operation === "revoke") {
      const result = await revokeMachine(row);
      return json(respond, { machine: result, receipt: await record({ ...audit, status: "completed", result }) });
    }
    if (operation === "server.status") {
      const result = publicPayload(row);
      return json(respond, { result, receipt: await record({ ...audit, status: "completed", result }) }, 201);
    }
    const server = await one(repository, "ssh_servers", serverId);
    if (!server || server.payload.projectId !== projectId || server.status !== "active") throw new Error("SSH_SERVER_REVOKED");
    if (!["ready", "active"].includes(String(row.status))) throw new Error("SSH_MACHINE_REVOKED");
    if (input.generation !== undefined && input.generation !== generation || previous && previous.payload.connectionGeneration !== generation) throw new Error("SSH_GENERATION_CONFLICT");
    if (operation === "skills") {
      const { skillId, skillVersion, operation: name } = input;
      if (typeof skillId !== "string" || typeof skillVersion !== "string" || typeof name !== "string" ||
        ![skillId, skillVersion, name].every(value => /^[A-Za-z0-9_.:-]{1,128}$/.test(value)) || /shell|command/i.test(name)) return issue("SSH_ARBITRARY_SHELL_FORBIDDEN");
      if (name !== "project.upload" && name !== "perf.benchmark") sshReadOperation(name);
      const write = name === "project.upload";
      if (write !== (input.effect === "write") || write && input.writeAllowed !== true) return issue("SSH_SKILL_WRITE_FORBIDDEN", 403);
      const id = "ssh-skill:" + digest([machineId, skillId, skillVersion]);
      if ((await rows(repository, "ssh_machine_skills", "machine_id=? AND skill_id=? AND skill_version=?", [machineId, skillId, skillVersion])).length) return issue("SSH_SKILL_VERSION_EXISTS", 409);
      const binding = { machineId, projectId, skillId, skillVersion, operation: name, inputSchema: isObject(input.inputSchema) ? input.inputSchema : {},
        outputSchema: isObject(input.outputSchema) ? input.outputSchema : {}, effect: write ? "write" : "read",
        supportedPlatforms: Array.isArray(input.supportedPlatforms) ? input.supportedPlatforms.filter(item => typeof item === "string") : ["linux"],
        timeoutMs: Number.isSafeInteger(input.timeoutMs) && Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : 30000,
        requiredCapability: typeof input.requiredCapability === "string" ? input.requiredCapability : name,
        failureMapping: isObject(input.failureMapping) ? input.failureMapping : {}, idempotentQuery: input.idempotentQuery === true, writeAllowed: write, revision: 1 };
      await repository.saveSshMachineSkill(entity(id, binding, "active", at()));
      return json(respond, { skill: redact(binding), receipt: await record({ ...audit, status: "completed", result: binding }) }, 201);
    }
    let result: unknown;
    const context = { ...actor(principal), requestId: rid, generation, leaseToken: typeof input.leaseToken === "string" ? input.leaseToken : undefined, fence: options.fence };
    if (operation === "call") {
      if (typeof input.operation !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.operation)) return issue("SSH_OPERATION_INVALID");
      const skill = (await rows(repository, "ssh_machine_skills", "machine_id=? AND skill_id=? AND skill_version=?", [machineId, String(input.skillId), String(input.skillVersion)]))[0];
      if (!skill || skill.status !== "active") return issue("SSH_SKILL_UNAVAILABLE", 409);
      const binding = skill.payload;
      if (input.operation !== binding.operation) return issue("SSH_SKILL_BINDING_INVALID", 409);
      if (!input.scriptVersionId || !context.leaseToken || input.generation !== generation) return issue("SSH_MACHINE_CALL_FENCE_REQUIRED", 409);
      if (binding.effect === "write" && !binding.writeAllowed) return issue("SSH_SKILL_WRITE_FORBIDDEN", 403);
      const args = input.args ?? {};
      if (!isObject(args)) return issue("SSH_SKILL_INPUT_SCHEMA_INVALID");
      validateSshOperationSchema(args, binding.inputSchema as Json, "SSH_SKILL_INPUT_SCHEMA_INVALID");
      if (typeof input.scriptVersionId !== "string" || input.scriptBundleDigest !== undefined && typeof input.scriptBundleDigest !== "string") return issue("SSH_MACHINE_CALL_FENCE_REQUIRED", 409);
      const script = { scriptVersionId: input.scriptVersionId, scriptBundleDigest: input.scriptBundleDigest };
      Object.assign(audit, script, { skillId: binding.skillId, skillVersion: binding.skillVersion, skillOperation: binding.operation, argsDigest: digest(args) });
      result = await service?.call?.(machine, { ...binding, ...script, args, bindingRevision: skill.revision }, context);
      if (result !== undefined) {
        try { validateSshOperationSchema(result, binding.outputSchema as Json, "SSH_SKILL_OUTPUT_SCHEMA_INVALID"); }
        catch {
          const unknown = binding.effect === "write";
          const code = "SSH_SKILL_OUTPUT_SCHEMA_INVALID";
          const receipt = await record({ ...audit, status: unknown ? "unknown" : "failed", effectState: unknown ? "unknown" : "none", result: { error: code } });
          return json(respond, { code, receipt }, unknown ? 503 : 502);
        }
      }
    } else if (operation.endsWith("health")) result = await service?.health?.(machine, context);
    else if (operation.endsWith("inspect")) result = await service?.inspect?.(machine, context);
    else if (previous) {
      const response = await service?.reconcile?.(previous.payload, context);
      if (isObject(response) && response.transferId === previous.id && response.requestId === previous.payload.requestId
        && response.archiveDigest === previous.payload.archiveDigest && response.manifestDigest === previous.payload.manifestDigest
        && response.remotePath === previous.payload.remotePath && response.hostKeyFingerprint === previous.payload.hostKeyFingerprint) result = response;
      else result = { ...previous.payload, status: "needs_reconcile", error: "SSH_RECONCILE_REQUIRED" };
    } else result = await service?.transfer?.(machine, input, context);
    const transfer = isObject(result) && typeof result.transferId === "string" ? result : undefined;
    if (transfer) {
      if (transfer.projectId !== projectId || transfer.machineId !== machineId || transfer.serverId !== serverId
        || transfer.connectionGeneration !== generation || transfer.hostKeyFingerprint !== audit.hostKeyFingerprint
        || transfer.requestId !== (previous?.payload.requestId ?? rid)) throw new Error("SSH_TRANSFER_IDENTITY_CHANGED");
      if (!service?.durableTransfers) {
        const id = String(transfer.transferId);
        const existing = await one(repository, "ssh_transfers", id);
        if (existing && (existing.payload.machineId !== machineId || existing.payload.requestId !== transfer.requestId)) throw new Error("SSH_TRANSFER_IDENTITY_CHANGED");
        await repository.saveSshTransfer(entity(id, { ...transfer, revision: (existing?.revision ?? 0) + 1 }, String(transfer.status ?? "unknown"), at()));
      }
      Object.assign(audit, { sourceDigest: transfer.sourceDigest, archiveDigest: transfer.archiveDigest, transferId: transfer.transferId });
    }
    const status = result === undefined || !transfer && /upload|reconcile/.test(operation) ? "unknown" :
      !transfer || transfer.status === "verified" ? "completed" : transfer.status === "failed" ? "failed" :
      transfer.status === "needs_reconcile" ? "needs_reconcile" : "unknown";
    const safe = redact(result);
    const detail = { ...audit, status, effectState: status === "completed" ? "applied" : status === "failed" ? "none" : "unknown", result: safe };
    const receipt = audit.skillOperation === "perf.benchmark" && status === "completed" && service?.durableTransfers && isObject(safe)
      ? await withReviewTransaction(repository, async tx => {
        const stamp = at();
        const run = options.runId ? (await tx.get("professor_runs", options.runId))?.payload : undefined;
        const snapshot = run?.snapshot as { snapshotDigest?: string } | undefined;
        const rec = await writeReceipt(tx, principal, { ...detail, requestId: rid, runId: options.runId }, stamp, uuid);
        await savePerformanceRecord(tx, {
          id: "ssh-benchmark:" + rec.receiptId, projectId, subjectId: machineId, requestId: rid, kind: "ssh_benchmark",
          receiptId: rec.receiptId, actorPrincipalId: rec.actor.principalId, runId: options.runId, runSnapshotDigest: snapshot?.snapshotDigest,
          serverId, machineRevision: row.revision, measurement: safe, status, generation, revision: 1, createdAt: stamp, updatedAt: stamp,
        });
        return rec;
      }) : await record(detail);
    return json(respond, { result: safe, receipt, ...(previous ? { transfer: safe } : {}),
      ...(status === "completed" ? {} : { code: transfer?.error ?? "SSH_SERVICE_UNAVAILABLE" }) },
      status === "completed" ? command || operation === "call" ? 201 : 200 : status === "failed" ? 409 : 503);
  } catch (error) {
    const message = error instanceof SshCoreError ? error.code : error instanceof Error ? error.message : "";
    const code = /^SSH_[A-Z_]+$/.test(message) ? message : "SSH_REQUEST_INVALID";
    const receipt = audit && await record({ ...audit, status: code === "SSH_RECONCILE_REQUIRED" ? "needs_reconcile" : "failed", effectState: code === "SSH_RECONCILE_REQUIRED" ? "unknown" : "none", result: { error: code } });
    return json(respond, { code, receipt }, /INVALID/.test(code) ? 400 : /FORBIDDEN|GRANT/.test(code) ? 403 : /OFFLINE|TIMEOUT|CREDENTIAL/.test(code) ? 503 : 409);
  }
}
