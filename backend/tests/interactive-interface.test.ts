import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";

test("interactive interface persists releases, bindings and fenced runtime", () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const system = store.createBusinessSystem({ name: "Interface system" });
    const unit = store.createBusinessUnit({ id: "unit-1", businessSystemId: system.id, kind: "operator", name: "Unit", status: "ready", metadata: {} });
    const created = store.createInteractiveInterface({ id: "interface-1", name: "Orders", status: "draft", desiredStatus: "stopped", metadata: { theme: "ops" } });
    store.createInteractiveInterfaceRelease({ id: "release-1", interfaceId: created.id, sourceRef: "cas://sha256:release", runtime: "bun", manifest: { entrypoint: "main.ts" }, publishedBy: "foreman", publishedAt: store.timestamp() });
    store.bindInteractiveInterface({ id: "binding-1", interfaceId: created.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    store.setInteractiveInterfaceRuntime({ interfaceId: created.id, generation: 2, releaseId: "release-1", observedStatus: "ready", instanceRef: "instance-2" });
    expect(store.getInteractiveInterface(created.id)).toMatchObject({ name: "Orders", bindings: [{ productionUnitId: unit.id, access: "control" }], release: { id: "release-1" }, runtime: { generation: 2, observedStatus: "ready" } });
    expect(() => store.setInteractiveInterfaceRuntime({ interfaceId: created.id, generation: 1, observedStatus: "starting" })).toThrow("INTERACTIVE_INTERFACE_STALE_GENERATION");
  } finally { store.close(); }
});

test("interactive interface rejects binding to another system", () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const system = store.createBusinessSystem({ name: "Interface system" });
    const other = store.createBusinessSystem({ name: "Other" });
    store.createInteractiveInterface({ id: "interface-1", name: "Orders", status: "draft", desiredStatus: "stopped", metadata: {} });
    expect(() => store.bindInteractiveInterface({ id: "binding-1", interfaceId: "interface-1", businessSystemId: other.id, productionUnitId: "missing", role: "required", access: "read", metadata: {} })).toThrow("INTERACTIVE_INTERFACE_PRODUCTION_UNIT_NOT_FOUND");
    expect(store.listInteractiveInterfaces()).toHaveLength(1);
    expect(system.id).not.toBe(other.id);
  } finally { store.close(); }
});

test("interactive interface runtime accepts only explicit secure public endpoints on ready generations", () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    store.createInteractiveInterface({ id: "interface-public", name: "Public", status: "published", desiredStatus: "running", metadata: {} });
    expect(() => store.setInteractiveInterfaceRuntime({ interfaceId: "interface-public", generation: 1, observedStatus: "starting", publicEndpoint: "https://ui.example.test/public" })).toThrow("INTERACTIVE_INTERFACE_PUBLIC_ENDPOINT_INVALID");
    expect(() => store.setInteractiveInterfaceRuntime({ interfaceId: "interface-public", generation: 1, observedStatus: "ready", publicEndpoint: "http://ui.example.test/public" })).toThrow("INTERACTIVE_INTERFACE_PUBLIC_ENDPOINT_INVALID");
    store.setInteractiveInterfaceRuntime({ interfaceId: "interface-public", generation: 1, observedStatus: "ready", publicEndpoint: "https://ui.example.test/public" });
    expect(store.getInteractiveInterface("interface-public")?.runtime).toMatchObject({ publicEndpoint: "https://ui.example.test/public" });
  } finally { store.close(); }
});
