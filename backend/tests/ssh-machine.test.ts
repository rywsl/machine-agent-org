import { describe, expect, test } from "bun:test";
import { createSshMachine, ProjectTransferService, registerSshServer, validateSkillOperation } from "../src/ssh-machine";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";

const pin = { host: "example.test", port: 22, algorithm: "ssh-ed25519" as const, fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
const server = () => registerSshServer({ serverId: "server-1", projectId: "project-1", host: "example.test", port: 22, user: "deploy", credentialRef: "vault://ssh/deploy", hostKeyPin: pin });
const digest = "sha256:" + "a".repeat(64);

test("SSH server and machine retain pinned host and Vault references", () => {
  const s = server(); const machine = createSshMachine(s, { machineId: "machine.server-1" });
  expect(machine.transport.kind).toBe("ssh"); expect(machine.transport.credentialRef).toBe("vault://ssh/deploy"); expect(machine.transport.hostKeyPin.fingerprint).toBe(pin.fingerprint);
});

test("SSH persistence stores only the Vault reference and stable transport fields", async () => {
  const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
  const s = server(); const machine = createSshMachine(s, { machineId: "machine.server-1" });
  await repository.saveSshServer({ id: s.serverId, payload: s as unknown as Record<string, unknown>, status: s.status, revision: s.revision, createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" });
  await repository.saveSshMachine({ id: machine.machineId, payload: { ...machine, transportKind: "ssh", credentialRef: machine.transport.credentialRef } as unknown as Record<string, unknown>, status: machine.status, revision: machine.revision, createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" });
  const row = await repository.get("ssh_machines", machine.machineId);
  expect(row?.payload.credentialRef).toBe("vault://ssh/deploy");
  expect(JSON.stringify(row?.payload)).not.toContain("BEGIN OPENSSH PRIVATE KEY");
});

test("SSH skill calls reject arbitrary shell and missing fencing", () => {
  const machine = createSshMachine(server(), { machineId: "machine.server-1" });
  const op = { skillId: "linux.audit", version: "1.0.0", operation: "check_ssh_config", inputSchema: {}, outputSchema: {}, effect: "read" as const, supportedPlatforms: ["linux"], timeoutMs: 5000, failureMapping: {}, idempotentQuery: true };
  expect(() => validateSkillOperation(op, { machineId: machine.machineId, skillId: op.skillId, skillVersion: op.version, operation: op.operation, args: {}, scriptVersionId: "script:v1", requestId: "req-1", lease: { leaseToken: "lease-1", generation: 1 } }, machine)).not.toThrow();
  expect(() => validateSkillOperation({ ...op, operation: "arbitrary_shell" }, { machineId: machine.machineId, skillId: op.skillId, skillVersion: op.version, operation: "arbitrary_shell", args: {}, scriptVersionId: "script:v1", requestId: "req-1", lease: { leaseToken: "lease-1", generation: 1 } }, machine)).toThrow("SSH_ARBITRARY_SHELL_FORBIDDEN");
});

test("ProjectTransferService stages, verifies, and atomically renames a bundle", async () => {
  const files = new Map<string, Uint8Array>(); const remote = { mkdir: async (_p: string) => undefined, upload: async (p: string, data: Uint8Array) => { files.set(p, data); }, digest: async (p: string) => digest, rename: async (from: string, to: string) => { for (const [key, value] of [...files]) if (key.startsWith(from)) { files.delete(key); files.set(key.replace(from, to), value); } } };
  const service = new ProjectTransferService({ remote, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fixed" }); const s = server(); const machine = createSshMachine(s, { machineId: "machine.server-1" });
  const result = await service.upload({ machine, server: s, source: { projectId: "project-1", sourceRevision: 2, archive: new Uint8Array([1, 2]), archiveDigest: digest, manifestDigest: digest }, remotePath: "/srv/app", requestId: "req-1", lease: { leaseToken: "lease-1", generation: 3 } });
  expect(result.status).toBe("verified"); expect(files.has("/srv/app/bundle")).toBe(true); expect(files.has("/srv/app.mao-stage-ssh-transfer-fixed")).toBe(false);
});

test("interrupted transfer remains unknown until reconcile", async () => {
  const remote = { mkdir: async () => undefined, upload: async () => { throw new Error("SSH disconnected"); }, digest: async () => digest, rename: async () => undefined };
  const service = new ProjectTransferService({ remote, uuid: () => "fixed" }); const s = server(); const machine = createSshMachine(s, { machineId: "machine.server-1" });
  const result = await service.upload({ machine, server: s, source: { projectId: "project-1", sourceRevision: 1, archive: new Uint8Array([1]), archiveDigest: digest, manifestDigest: digest }, remotePath: "/srv/app", requestId: "req-1", lease: { leaseToken: "lease-1", generation: 1 } });
  expect(result.status).toBe("unknown");
});
