import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalBlobProvider } from "../src/providers";
import { SqliteStore } from "../src/db";
import { MachineDevelopment } from "../src/machine-development";

test("public Machine runtime management accepts only an evidence reference, not a forged lease summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-runtime-fencing-"));
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const blob = new LocalBlobProvider(join(root, "cas"));
    const service = new MachineDevelopment({ root, store, blob });
    const system = store.createBusinessSystem({ name: "Runtime fencing" });
    const foreman = { role: "foreman" as const, id: "foreman-fencing", businessSystemId: system.id };
    const created = await service.execute("machine.dev.create", { systemId: system.id, name: "Fenced machine" }, foreman) as { machineId: string };
    const deadline = new Date(Date.now() + 60_000).toISOString();
    const forged = { source: "mcp2cli", leaseEpoch: 9, tokenDigest: "sha256:" + "a".repeat(64), evidenceRef: "mcp2cli:fake:9" };
    await expect(service.execute("machine.runtime.create", {
      systemId: system.id, machineId: created.machineId, runtimeId: "runtime-fenced-public", kind: "inside", totalDeadline: deadline,
      fencing: forged,
    }, foreman)).rejects.toMatchObject({ code: "MACHINE_CONFIGURATION_INVALID" });
    await service.execute("machine.runtime.create", {
      systemId: system.id, machineId: created.machineId, runtimeId: "runtime-fenced-public", kind: "inside", totalDeadline: deadline,
    }, foreman);
    await service.execute("machine.runtime.transition", {
      systemId: system.id, machineId: created.machineId, type: "start", expectedGeneration: 0,
    }, foreman);
    await expect(service.execute("machine.runtime.transition", {
      systemId: system.id, machineId: created.machineId, type: "ready", expectedGeneration: 0,
      configurationRef: "sha256:" + "b".repeat(64), fencing: forged,
    }, foreman)).rejects.toMatchObject({ code: "MACHINE_CONFIGURATION_INVALID" });
    const accepted = await service.execute("machine.runtime.transition", {
      systemId: system.id, machineId: created.machineId, type: "ready", expectedGeneration: 0,
      configurationRef: "sha256:" + "b".repeat(64), fencing: { evidenceRef: "receipt:external-1" },
    }, foreman) as { runtime: { fencing?: unknown } };
    expect(accepted.runtime.fencing).toEqual({ source: "management", evidenceRef: "receipt:external-1" });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
