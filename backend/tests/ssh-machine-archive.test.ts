import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";
import { archiveSshMachine, createSshMachine, registerSshServer } from "../src/ssh-machine";

const pin = { host: "example.test", port: 22, algorithm: "ssh-ed25519" as const, fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
const at = "2027-01-01T00:00:00.000Z";

test("SSH archive keeps project identity and redacts Vault references across restore", async () => {
  const source = new SqliteStore(":memory:", ":memory:");
  const sourceRepo = professorDevelopmentRepository(source.db);
  const server = registerSshServer({ serverId: "server-archive", projectId: "project-source", host: "example.test", port: 22, user: "deploy", credentialRef: "vault://ssh/deploy", hostKeyPin: pin });
  const machine = createSshMachine(server, { machineId: "machine.server-archive" });
  await sourceRepo.saveSshServer({ id: server.serverId, status: server.status, revision: 1, payload: server as unknown as Record<string, unknown>, createdAt: at, updatedAt: at });
  await sourceRepo.saveSshMachine({ id: machine.machineId, status: machine.status, revision: 1, payload: { ...machine, transportKind: "ssh", credentialRef: machine.transport.credentialRef } as unknown as Record<string, unknown>, createdAt: at, updatedAt: at });
  await sourceRepo.saveSshTransfer({ id: "transfer-archive", status: "unknown", revision: 1, payload: { transferId: "transfer-archive", projectId: "project-source", machineId: machine.machineId, serverId: server.serverId, sourceRevision: 2, archiveDigest: "sha256:" + "a".repeat(64), remotePath: "/srv/app", requestId: "request-archive", hostKeyFingerprint: pin.fingerprint, connectionGeneration: 3, leaseToken: "lease-secret", status: "unknown" }, createdAt: at, updatedAt: at });

  const safeMachine = archiveSshMachine(machine);
  expect(JSON.stringify(safeMachine)).not.toContain("vault://ssh/deploy");
  const archive = captureProfessorDevelopmentArchiveSync(source.db, ["project-source"], at);
  expect(archive).toBeDefined();
  expect(JSON.stringify(archive)).not.toContain("vault://ssh/deploy");
  expect(archive?.rows.some(row => row.table === "ssh_servers")).toBe(true);
  expect(archive?.rows.some(row => row.table === "ssh_machines")).toBe(true);
  expect(archive?.rows.some(row => row.table === "ssh_transfers")).toBe(true);

  const target = new SqliteStore(":memory:", ":memory:");
  const restored = restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["project-source", "project-target"]]));
  expect(restored.restored).toBe(3);
  expect((target.db.query<{ project_id: string }>("SELECT project_id FROM ssh_machines WHERE id=?").get(machine.machineId))?.project_id).toBe("project-target");
  expect((target.db.query<{ status: string }>("SELECT status FROM ssh_transfers WHERE id=?").get("transfer-archive"))?.status).toBe("unknown");
  expect((target.db.query<{ credential_ref: string }>("SELECT credential_ref FROM ssh_servers WHERE id=?").get(server.serverId))?.credential_ref).toBe("[REDACTED_CREDENTIAL_REF]");
  source.db.close();
  target.db.close();
});
