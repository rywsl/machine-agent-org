import { describe, expect, test } from "bun:test";
import { createSshMachine, ProjectTransferService, registerSshServer, sshDigest, validateSkillOperation } from "../src/ssh-machine";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";

const pin = { host: "example.test", port: 22, algorithm: "ssh-ed25519" as const, fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
const server = () => registerSshServer({ serverId: "server-1", projectId: "project-1", host: "example.test", port: 22, user: "deploy", credentialRef: "vault://ssh/deploy", hostKeyPin: pin });
const archive = new Uint8Array([1, 2]);
const source = { projectId: "project-1", sourceRevision: 2, archive, archiveDigest: sshDigest(archive) };
function fixture() {
  const files = new Map<string, Uint8Array>();
  const remote = {
    mkdir: async (_p: string) => undefined,
    upload: async (p: string, data: Uint8Array) => { files.set(p, data); },
    digest: async (p: string) => sshDigest(files.get(p)!),
    size: async (p: string) => files.get(p)!.length,
    rename: async (from: string, to: string) => {
      if (files.has(to + "/bundle")) throw new Error("SSH_DESTINATION_EXISTS");
      for (const [key, value] of [...files]) if (key.startsWith(from)) { files.delete(key); files.set(key.replace(from, to), value); }
    },
  };
  const s = server();
  const input = { machine: createSshMachine(s, { machineId: "machine.server-1" }), server: s, source,
    remotePath: "/srv/app", requestId: "req-1", lease: { leaseToken: "lease-1", generation: 3 } };
  return { files, remote, input };
}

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
  const { files, remote, input } = fixture();
  const service = new ProjectTransferService({ remote, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fixed" });
  const result = await service.upload(input);
  expect(result.status).toBe("verified");
  expect(files.has("/srv/app/bundle")).toBe(true);
  expect([...files.keys()].some(path => path.includes(".mao-stage-"))).toBe(false);
  expect(result.manifestDigest).toBe(sshDigest(files.get("/srv/app/manifest")!));
  expect(result.archiveDigest).toBe(source.archiveDigest);
  expect(result.archiveSize).toBe(2);
});

test("interrupted transfer remains unknown until reconcile", async () => {
  const { remote, input } = fixture();
  remote.upload = async () => { throw new Error("SSH disconnected"); };
  const service = new ProjectTransferService({ remote, uuid: () => "fixed" });
  const result = await service.upload(input);
  expect(result.status).toBe("unknown");
  expect((await service.reconcile(result)).status).toBe("needs_reconcile");
});

test("a mismatched size, digest or manifest blocks rename and false reconciliation", async () => {
  for (const kind of ["SIZE", "DIGEST", "MANIFEST"]) {
    const { files, remote, input } = fixture();
    const { upload } = remote;
    remote.upload = async (path, bytes) => {
      if (path.endsWith(kind === "MANIFEST" ? "/manifest" : "/bundle")) {
        bytes = kind === "SIZE" ? bytes.slice(1) : bytes.map(b => b ^ 1);
      }
      await upload(path, bytes);
    };
    const service = new ProjectTransferService({ remote });
    const result = await service.upload(input);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("SSH_TRANSFER_" + kind + "_MISMATCH");
    expect(files.has("/srv/app/bundle")).toBe(false);
    expect((await service.reconcile({ ...result, status: "unknown" })).status).toBe("needs_reconcile");
  }
});

test("lost rename acknowledgement reconciles both remote objects without replaying writes", async () => {
  const { remote, files, input } = fixture();
  let writes = 0;
  const { rename, upload } = remote;
  remote.upload = async (path, data) => { writes++; await upload(path, data); };
  remote.rename = async (from, to) => { await rename(from, to); throw new Error("SSH timed out"); };
  const service = new ProjectTransferService({ remote });
  const result = await service.upload(input);
  expect(result.status).toBe("unknown");
  const manifest = files.get("/srv/app/manifest")!;
  files.set("/srv/app/manifest", new Uint8Array());
  const invalid = await service.reconcile(result);
  expect(invalid.status).toBe("needs_reconcile");
  expect(invalid.error).toBe("SSH_TRANSFER_MANIFEST_MISMATCH");
  files.set("/srv/app/manifest", manifest);
  expect((await service.reconcile(invalid)).status).toBe("verified");
  expect(writes).toBe(2);
});
