import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAsyncApp } from "../src/async-server";

test("async interactive interface routes expose scoped snapshot, accepted control and SSE events", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-interactive-interface-async-"));
  const app = createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" } });
  try {
    const machineWeb = await app.machineWeb;
    machineWeb.invokeInteractiveInterface = async input => ({
      state: "accepted",
      result: { queued: true, machineId: input.machineId, operation: input.operation },
    });
    const store = await app.store;
    const system = await store.createBusinessSystem({ name: "Async Orders" });
    const unit = await store.createBusinessUnit({ id: "unit-async-orders", businessSystemId: system.id, kind: "operator", name: "Async Orders unit", status: "ready", metadata: {} });
    const ui = await store.createInteractiveInterface({ id: "ui-async-orders", name: "Async Orders UI", status: "published", desiredStatus: "running", metadata: { view: "orders" } });
    await store.bindInteractiveInterface({ id: "bind-async-orders", interfaceId: ui.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    await store.setInteractiveInterfaceRuntime({ interfaceId: ui.id, generation: 4, observedStatus: "ready", instanceRef: "instance-4" });

    const base = `http://localhost/api/async/interactive-interfaces/${encodeURIComponent(ui.id)}`;
    const snapshot = await app.fetch(new Request(`${base}/snapshot`, { method: "POST", body: "{}" }));
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toMatchObject({ interfaceId: ui.id, generation: "4", observed: "ready", bindings: [{ productionUnitId: unit.id, health: "ready" }] });

    const read = await app.fetch(new Request(`${base}/operations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operation: "health.check", requestId: "async-read-1" }) }));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ state: "returned", receiptId: "async-read-1" });

    const write = await app.fetch(new Request(`${base}/operations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operation: "orders.write", requestId: "async-write-1", bindingId: "bind-async-orders", productionUnitId: unit.id, machineId: unit.id, apiRevision: "current" }) }));
    expect(write.status).toBe(202);
    expect(await write.json()).toMatchObject({ state: "accepted", receiptId: "async-write-1", result: { queued: true } });
    expect(await store.getActionRequest("interactive-interface:async-write-1")).toMatchObject({ status: "accepted", source: "interactive_interface" });
    expect(await store.getActionReceipt("interactive-interface:async-write-1")).toMatchObject({ outcome: "accepted" });

    const events = await app.fetch(new Request(`${base}/events`, { headers: { accept: "text/event-stream" } }));
    expect(events.status).toBe(200);
    expect(events.headers.get("content-type")).toContain("text/event-stream");
    const reader = events.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain(": connected");
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toContain("interactive-interface.operation.accepted");
    await reader.cancel();
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});




