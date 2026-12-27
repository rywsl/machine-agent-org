import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db";
import { MachineDevelopment, type MachineActor, type MachineDevelopmentRecord } from "../src/machine-development";
import { LocalBlobProvider } from "../src/providers";
import { assertMachineResponsibilityClosure } from "../src/mrl-responsibility-runtime";
import { createZip } from "../src/zip";

function times() {
  const now = Date.now();
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  return { claimBy: at(10), progressBy: at(20), totalDeadline: at(60) };
}

test("Foreman creation persists a real backup owner and legacy Machine can be upgraded", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-backup-owner-"));
  const store = new SqliteStore(":memory:", ":memory:");
  const blob = new LocalBlobProvider(join(root, "cas"));
  try {
    const system = store.createBusinessSystem({ name: "Backup owner" });
    const foreman: MachineActor = { role: "foreman", id: "foreman-backup", businessSystemId: system.id };
    const service = new MachineDevelopment({ root, store, blob });
    const created = await service.execute("machine.dev.create", { systemId: system.id, name: "Backup Machine" }, foreman) as MachineDevelopmentRecord;
    expect(created.state.backupOwner).toEqual({ role: "foreman", actor: foreman.id, context: `business:${system.id}` });

    const legacy = { ...created.state };
    delete legacy.backupOwner;
    await store.db.query("UPDATE machine_development SET state=? WHERE machine_id=?").run(JSON.stringify(legacy), created.machineId);
    await service.execute("machine.responsibility.assign_backup", { systemId: system.id, machineId: created.machineId }, foreman);
    expect((await service.get(created.machineId))?.state.backupOwner).toEqual({
      role: "foreman", actor: foreman.id, context: `business:${system.id}`,
    });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("a new supervisor-created Machine stays fail-closed while a legacy authored Machine gets one canonical upgrade", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-legacy-upgrade-"));
  const store = new SqliteStore(":memory:", ":memory:");
  const blob = new LocalBlobProvider(join(root, "cas"));
  try {
    const system = store.createBusinessSystem({ name: "Legacy upgrade" });
    const supervisor: MachineActor = { role: "foreman", id: "machine-supervisor", businessSystemId: system.id };
    const service = new MachineDevelopment({ root, store, blob });
    const fresh = await service.execute("machine.dev.create", { systemId: system.id, name: "Fresh supervisor machine" }, supervisor) as MachineDevelopmentRecord;
    expect(fresh.state.backupOwner).toBeUndefined();
    const now = Date.now();
    await expect(service.execute("machine.lifecycle.create", {
      systemId: system.id, machineId: fresh.machineId, taskId: "fresh-supervisor-task",
      claimBy: new Date(now + 10_000).toISOString(), progressBy: new Date(now + 20_000).toISOString(),
      totalDeadline: new Date(now + 60_000).toISOString(),
    }, supervisor)).rejects.toHaveProperty("code", "MACHINE_RESPONSIBILITY_BACKUP_REQUIRED");

    const projectId = "legacy-project";
    const projectAt = store.timestamp();
    await store.db.query("INSERT INTO projects (id,business_system_id,name,metadata,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run(projectId, system.id, "Legacy source", "{}", projectAt, projectAt);
    const archive = await createZip(new Map([["entry.ts", new TextEncoder().encode("export default () => 'legacy';")]]));
    const sourceRef = `cas://${await blob.put(archive)}`;
    const legacy = store.createBusinessUnit({
      id: "legacy-authored-machine", businessSystemId: system.id, projectId, kind: "machine",
      machineRef: sourceRef, name: "Legacy authored", status: "ready",
      metadata: { authoredMachine: { sourceRef, entrypoint: "entry.ts", access: "system" } },
    });
    const acquired = await service.acquireLocalRuntime(legacy.id, sourceRef, "legacy-release");
    expect(acquired.generation).toBe(0);
    const migrated = await service.get(legacy.id);
    expect(migrated?.state.backupOwner).toEqual({ role: "foreman", actor: "foreman", context: `business:${system.id}` });
    expect(migrated?.state.runtimeLifecycle).toMatchObject({ kind: "local", status: "ready" });
    await acquired.stop();
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("lifecycle writes fail closed until Foreman assigns a backup owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-backup-required-"));
  const store = new SqliteStore(":memory:", ":memory:");
  const blob = new LocalBlobProvider(join(root, "cas"));
  try {
    const system = store.createBusinessSystem({ name: "Backup required" });
    const foreman: MachineActor = { role: "foreman", id: "foreman-required", businessSystemId: system.id };
    const service = new MachineDevelopment({ root, store, blob });
    const created = await service.execute("machine.dev.create", { systemId: system.id, name: "Required Machine" }, foreman) as MachineDevelopmentRecord;
    const legacy = { ...created.state };
    delete legacy.backupOwner;
    await store.db.query("UPDATE machine_development SET state=? WHERE machine_id=?").run(JSON.stringify(legacy), created.machineId);
    const args = { systemId: system.id, machineId: created.machineId, taskId: "backup-required-task", ...times() };
    const missing = service.execute("machine.lifecycle.create", args, foreman);
    await expect(missing).rejects.toHaveProperty("code", "MACHINE_RESPONSIBILITY_BACKUP_REQUIRED");
    try { await missing; } catch (error) {
      expect((error as { detail?: { action?: string } }).detail?.action).toBe("machine.responsibility.assign_backup");
    }
    const operator: MachineActor = { role: "operator", id: "operator-backup", businessSystemId: system.id };
    await expect(service.execute("machine.responsibility.assign_backup", {
      systemId: system.id, machineId: created.machineId, backupActor: "foreman-other",
    }, operator)).rejects.toHaveProperty("code", "MACHINE_DEVELOPMENT_FORBIDDEN");
    await service.execute("machine.responsibility.assign_backup", {
      systemId: system.id, machineId: created.machineId, backupActor: "foreman-other",
    }, foreman);
    const result = await service.execute("machine.lifecycle.create", args, foreman) as { task: { status: string } };
    expect(result.task.status).toBe("draft");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("internal runtime acquisition reports the Foreman remediation action", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-backup-acquire-"));
  const store = new SqliteStore(":memory:", ":memory:");
  const blob = new LocalBlobProvider(join(root, "cas"));
  try {
    const system = store.createBusinessSystem({ name: "Backup acquire" });
    const foreman: MachineActor = { role: "foreman", id: "foreman-acquire", businessSystemId: system.id };
    const service = new MachineDevelopment({ root, store, blob });
    const created = await service.execute("machine.dev.create", { systemId: system.id, name: "Acquire Machine" }, foreman) as MachineDevelopmentRecord;
    const legacy = { ...created.state };
    delete legacy.backupOwner;
    await store.db.query("UPDATE machine_development SET state=? WHERE machine_id=?").run(JSON.stringify(legacy), created.machineId);
    try {
      await service.acquireLocalRuntime(created.machineId, `cas://sha256:${"a".repeat(64)}`);
      throw new Error("expected backup owner gate");
    } catch (error) {
      expect(error).toMatchObject({ code: "MACHINE_RESPONSIBILITY_BACKUP_REQUIRED" });
      expect((error as { detail?: { action?: string } }).detail?.action).toBe("machine.responsibility.assign_backup");
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("MRL rejects a missing or non-Foreman backup owner", () => {
  const codeOf = (run: () => unknown) => {
    try { run(); } catch (error) { return (error as { code?: string }).code; }
    return undefined;
  };
  expect(codeOf(() => assertMachineResponsibilityClosure({
    lifecycle: { status: "starting", accountableOwner: { role: "operator", actor: "operator-1" } },
  }))).toBe("MACHINE_RESPONSIBILITY_BACKUP_REQUIRED");
  expect(codeOf(() => assertMachineResponsibilityClosure({
    lifecycle: { status: "starting", accountableOwner: { role: "operator", actor: "operator-1" } },
    backup: { role: "operator", actor: "operator-2" },
  }))).toBe("MACHINE_RESPONSIBILITY_BACKUP_INVALID");
});
