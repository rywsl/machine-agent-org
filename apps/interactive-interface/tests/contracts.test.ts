import { expect, test } from "bun:test";
import type { InteractiveInterfaceOperation, InteractiveInterfaceSnapshot } from "../types/contracts";

test("interactive interface contracts preserve binding identity and lifecycle state", () => {
  const snapshot: InteractiveInterfaceSnapshot = {
    interfaceId: "ii:orders",
    name: "订单交互界面",
    lifecycle: "published",
    observed: "ready",
    generation: "g-1",
    publicEndpoint: "https://ui.example.test/interfaces/orders",
    bindings: [{
      bindingId: "binding:orders",
      productionUnitId: "unit:orders",
      productionUnitName: "订单处理",
      businessSystemId: "system:orders",
      machineId: "machine:orders",
      machineName: "订单 Machine",
      required: true,
      health: "ready",
      instanceRef: "instance-ref",
      apiRevision: "api-v1",
      lastUpdatedAt: "2026-12-27T00:00:00.000Z",
    }],
    state: { pending: 3 },
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
  const operation: InteractiveInterfaceOperation = {
    operation: "health.check",
    requestId: "request-1",
    bindingId: snapshot.bindings[0]!.bindingId,
    productionUnitId: snapshot.bindings[0]!.productionUnitId,
    machineId: snapshot.bindings[0]!.machineId,
    instanceRef: snapshot.bindings[0]!.instanceRef,
    apiRevision: snapshot.bindings[0]!.apiRevision,
  };
  expect(snapshot.bindings).toHaveLength(1);
  expect(operation.bindingId).toBe("binding:orders");
  expect(snapshot.observed).toBe("ready");
});
