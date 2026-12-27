import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db";
import { MachineDevelopment, type MachineActor, type MachineDevelopmentRecord } from "../src/machine-development";
import { FakeClock } from "../src/legacy/foundation";
import { MachineWebPlatform } from "../src/machine-web-platform";
import { LocalBlobProvider } from "../src/providers";
import { LocalProvider } from "../src/legacy/sandbox";

test("supervisor recovery helpers apply failure and timeout with epoch or generation fencing", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-recovery-helper-"));
  const store = new SqliteStore(":memory:", ":memory:");
  const blob = new LocalBlobProvider(join(root, "cas"));
  try {
    const system = store.createBusinessSystem({ name: "Recovery helpers" });
    const foreman: MachineActor = { role: "foreman", id: "foreman-recovery", businessSystemId: system.id };
    const service = new MachineDevelopment({ root, store, blob });
    const created = await service.execute("machine.dev.create", { systemId: system.id, name: "Recovery Machine" }, foreman) as MachineDevelopmentRecord;
    const now = Date.parse(store.timestamp());
    const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
    await service.execute("machine.lifecycle.create", {
      systemId: system.id, machineId: created.machineId, taskId: "recovery-config", claimBy: at(1), progressBy: at(2), totalDeadline: at(4),
    }, foreman);
    const task = await service.transitionConfigurationTask(created.machineId, "failure", {
      expectedEpoch: 0, at: at(2), reason: "watchdog_failure_safe_fallback",
    });
    expect(task).toMatchObject({ status: "failed", epoch: 0 });
    expect(task?.evidence.some(item => item.type === "failure" && item.reason === "watchdog_failure_safe_fallback")).toBe(true);
    expect(await service.transitionConfigurationTask(created.machineId, "timeout", {
      expectedEpoch: 1, at: at(3), reason: "stale_generation",
    })).toMatchObject({ status: "failed", epoch: 0 });
    await service.transitionConfigurationTask(created.machineId, "retire", {
      expectedEpoch: 0, at: at(3), reason: "recovery_fixture_cleanup",
    });

    await service.execute("machine.runtime.create", {
      systemId: system.id, machineId: created.machineId, runtimeId: "recovery-runtime", kind: "local", totalDeadline: at(4),
    }, foreman);
    await service.transitionRuntimeLifecycle(created.machineId, "start", { at: at(1) });
    const runtime = await service.transitionRuntimeLifecycle(created.machineId, "timeout", {
      expectedGeneration: 0, at: at(4), reason: "watchdog_timeout_safe_fallback",
    });
    expect(runtime).toMatchObject({ status: "blocked", generation: 0 });
    expect(runtime?.evidence.some(item => item.type === "timeout" && item.reason === "watchdog_timeout_safe_fallback")).toBe(true);
    expect(await service.transitionRuntimeLifecycle(created.machineId, "failure", {
      expectedGeneration: 1, at: at(4), reason: "stale_generation",
    })).toMatchObject({ status: "blocked", generation: 0 });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("Machine Web watchdog applies a due timeout once and records the safe hold", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-watchdog-"));
  const clock = new FakeClock(new Date("2026-12-27T00:00:00.000Z"));
  const store = new SqliteStore(":memory:", ":memory:", { clock });
  const platform = new MachineWebPlatform({
    root, store, blob: new LocalBlobProvider(join(root, "cas")), provider: () => new LocalProvider(),
  });
  try {
    const system = store.createBusinessSystem({ name: "Watchdog" });
    const foreman: MachineActor = { role: "foreman", id: "watchdog-foreman", businessSystemId: system.id };
    const created = await platform.development.execute("machine.dev.create", { systemId: system.id, name: "Watchdog Machine" }, foreman) as MachineDevelopmentRecord;
    await platform.development.execute("machine.runtime.create", {
      systemId: system.id, machineId: created.machineId, runtimeId: "watchdog-runtime", kind: "local",
      totalDeadline: "2026-12-27T00:00:10.000Z",
    }, foreman);
    await platform.development.transitionRuntimeLifecycle(created.machineId, "start", { at: "2026-12-27T00:00:01.000Z" });
    clock.advance(20);
    await platform.superviseLifecycles();
    const first = (await platform.development.get(created.machineId))?.state.runtimeLifecycle;
    expect(first).toMatchObject({ status: "blocked", generation: 0 });
    expect(first?.evidence.some(item => item.type === "timeout" && item.reason === "watchdog_timeout_safe_fallback")).toBe(true);
    await platform.superviseLifecycles();
    const second = (await platform.development.get(created.machineId))?.state.runtimeLifecycle;
    expect(second?.generation).toBe(0);
    expect(second?.evidence.filter(item => item.type === "timeout")).toHaveLength(1);
  } finally {
    await platform.close();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("explicit unknown effect is delegated to Agent while lifecycle state stays unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-machine-watchdog-unknown-"));
  const clock = new FakeClock(new Date("2026-12-27T00:00:00.000Z"));
  const store = new SqliteStore(":memory:", ":memory:", { clock });
  const platform = new MachineWebPlatform({
    root, store, blob: new LocalBlobProvider(join(root, "cas")), provider: () => new LocalProvider(),
  });
  try {
    const system = store.createBusinessSystem({ name: "Watchdog unknown" });
    const foreman: MachineActor = { role: "foreman", id: "unknown-foreman", businessSystemId: system.id };
    const created = await platform.development.execute("machine.dev.create", { systemId: system.id, name: "Unknown Machine" }, foreman) as MachineDevelopmentRecord;
    await platform.development.execute("machine.runtime.create", {
      systemId: system.id, machineId: created.machineId, runtimeId: "unknown-runtime", kind: "local",
      totalDeadline: "2026-12-27T00:00:10.000Z",
    }, foreman);
    await platform.development.transitionRuntimeLifecycle(created.machineId, "start", { at: "2026-12-27T00:00:01.000Z" });
    const current = await platform.development.get(created.machineId);
    const state = current!.state as Record<string, unknown>;
    const runtime = { ...(state.runtimeLifecycle as Record<string, unknown>), recoveryEvent: "unknown_effect" };
    store.db.query("UPDATE machine_development SET state=? WHERE machine_id=?").run(JSON.stringify({ ...state, runtimeLifecycle: runtime }), created.machineId);
    clock.advance(20);
    await platform.superviseLifecycles();
    expect((await platform.development.get(created.machineId))?.state.runtimeLifecycle).toMatchObject({ status: "starting", generation: 0 });
    const alerts = store.db.query<{ metadata: string }>("SELECT metadata FROM business_talk_messages WHERE metadata LIKE '%unknown_effect%'").all();
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(alerts[0].metadata)).toMatchObject({ dispatch: "agent", ownerRole: "agent", delegated: true, foremanRequired: true });
  } finally {
    await platform.close();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
