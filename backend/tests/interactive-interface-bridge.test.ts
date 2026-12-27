import { expect, test } from "bun:test";
import { FactoryError } from "../src/legacy/errors";
import { InteractiveInterfaceBridge, type InteractiveInterfaceSnapshot } from "../src/interactive-interface-bridge";

const snapshot: InteractiveInterfaceSnapshot = {
  interfaceId: "ui-orders", name: "Orders UI", status: "ready", updatedAt: "2026-12-27T12:00:00.000Z",
  bindings: [{ bindingId: "bind-orders", productionUnitId: "unit-orders", machineId: "machine-orders", status: "ready", access: "control", instanceRef: "instance-v1", apiRevision: "api-v1" }],
};

test("interactive interface bridge fences stale binding and instance generations", async () => {
  const bridge = new InteractiveInterfaceBridge({ transport: {
    snapshot: async () => snapshot,
    invoke: async () => ({ ok: true }),
  } });
  await expect(bridge.execute({ interfaceId: "ui-orders", bindingId: "bind-orders", productionUnitId: "unit-orders", machineId: "machine-orders", instanceRef: "instance-v0", apiRevision: "api-v1", requestId: "request-1", operation: "orders.read", args: {}, actor: { id: "viewer-1", role: "viewer" } }))
    .rejects.toMatchObject({ code: "INTERACTIVE_INTERFACE_INSTANCE_STALE" });
  await expect(bridge.execute({ interfaceId: "ui-orders", bindingId: "bind-orders", productionUnitId: "unit-orders", machineId: "machine-orders", instanceRef: "instance-v1", apiRevision: "api-v0", requestId: "request-2", operation: "orders.read", args: {}, actor: { id: "viewer-1", role: "viewer" } }))
    .rejects.toMatchObject({ code: "INTERACTIVE_INTERFACE_API_STALE" });
});

test("interactive interface bridge authorizes and returns a machine result", async () => {
  const calls: unknown[] = [];
  const bridge = new InteractiveInterfaceBridge({
    transport: { snapshot: async () => snapshot, invoke: async input => { calls.push(input); return { count: 3 }; } },
    authorize: ({ actor, operation }) => actor.role === "operator" && operation === "orders.read",
  });
  await expect(bridge.execute({ interfaceId: "ui-orders", bindingId: "bind-orders", productionUnitId: "unit-orders", machineId: "machine-orders", instanceRef: "instance-v1", apiRevision: "api-v1", requestId: "request-3", operation: "orders.read", args: { limit: 10 }, actor: { id: "operator-1", role: "operator" } }))
    .resolves.toMatchObject({ state: "returned", receiptId: "request-3", result: { count: 3 } });
  expect(calls).toHaveLength(1);
  await expect(bridge.execute({ interfaceId: "ui-orders", bindingId: "bind-orders", productionUnitId: "unit-orders", machineId: "machine-orders", instanceRef: "instance-v1", apiRevision: "api-v1", requestId: "request-4", operation: "orders.read", args: {}, actor: { id: "viewer-1", role: "viewer" } }))
    .rejects.toMatchObject({ code: "INTERACTIVE_INTERFACE_FORBIDDEN" });
});

test("interactive interface bridge records idempotent writes through the mcp2cli ledger", async () => {
  const { ManagedDatabase } = await import("../src/sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { Mcp2CliLedger } = await import("../src/mcp2cli-ledger");
  const root = mkdtempSync(join(tmpdir(), "mao-interface-bridge-"));
  const db = new ManagedDatabase(join(root, "ledger.db"), { create: true });
  let invoked = 0;
  try {
    const ledger = await new Mcp2CliLedger(db, () => "2026-12-27T12:00:00.000Z").open();
    const bridge = new InteractiveInterfaceBridge({ transport: { snapshot: async () => snapshot, invoke: async () => { invoked += 1; return { accepted: true }; } }, ledger, owner: actor => actor.id });
    const input = { interfaceId: "ui-orders", bindingId: "bind-orders", productionUnitId: "unit-orders", machineId: "machine-orders", instanceRef: "instance-v1", apiRevision: "api-v1", requestId: "request-5", operation: "orders.write", args: { id: "A-1" }, actor: { id: "operator-1", role: "operator" as const } };
    await expect(bridge.execute(input)).resolves.toMatchObject({ state: "returned" });
    await expect(bridge.execute(input)).resolves.toMatchObject({ state: "returned" });
    expect(invoked).toBe(1);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("interactive interface bridge turns transport failures into unknown effects", async () => {
  const bridge = new InteractiveInterfaceBridge({ transport: { snapshot: async () => snapshot, invoke: async () => { throw new FactoryError("MACHINE_TIMEOUT", "timeout"); } } });
  await expect(bridge.execute({ interfaceId: "ui-orders", bindingId: "bind-orders", productionUnitId: "unit-orders", machineId: "machine-orders", instanceRef: "instance-v1", apiRevision: "api-v1", requestId: "request-6", operation: "orders.write", args: {}, actor: { id: "operator-1", role: "operator" } }))
    .resolves.toMatchObject({ state: "unknown", receiptId: "request-6", errorCode: "MACHINE_TIMEOUT" });
});
