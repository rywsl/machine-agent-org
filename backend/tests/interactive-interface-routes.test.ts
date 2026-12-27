import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { FactoryError } from "../src/legacy/errors";

test("interactive interface snapshot and operation routes expose scoped state", async () => {
  const previous = process.env.MAO_AUTH_TOKEN; const previousCsrf = process.env.MAO_CSRF_TOKEN;
  process.env.MAO_AUTH_TOKEN = "test-token"; process.env.MAO_CSRF_TOKEN = "test-csrf";
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  const appStore = app.store;
  try {
    app.machineWeb.invokeInteractiveInterface = async input => ({
      state: "accepted",
      result: { queued: true, machineId: input.machineId, operation: input.operation },
    });
    const system = appStore.createBusinessSystem({ name: "Orders" });
    const unit = appStore.createBusinessUnit({ id: "unit-orders", businessSystemId: system.id, kind: "operator", name: "Orders unit", status: "ready", metadata: {} });
    const ui = appStore.createInteractiveInterface({ id: "ui-orders", name: "Orders UI", status: "published", desiredStatus: "running", metadata: { view: "orders" } });
    appStore.bindInteractiveInterface({ id: "bind-orders", interfaceId: ui.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    appStore.setInteractiveInterfaceRuntime({ interfaceId: ui.id, generation: 2, observedStatus: "ready", instanceRef: "instance-2" });
    const headers = { authorization: "Bearer test-token", "x-mao-csrf": "test-csrf", "content-type": "application/json" };
    const snapshot = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/snapshot`, { method: "POST", headers, body: JSON.stringify({ actor: { id: "forged", role: "viewer" } }) }));
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toMatchObject({ interfaceId: ui.id, observed: "ready", generation: "2", bindings: [{ productionUnitId: unit.id, health: "ready", access: "control" }] });
    const read = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers, body: JSON.stringify({ requestId: "request-read", operation: "read" }) }));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ state: "returned", receiptId: "request-read" });
    const operation = { requestId: "request-write", operation: "orders.write", bindingId: "bind-orders", productionUnitId: unit.id, machineId: unit.id, instanceRef: "instance-2", apiRevision: "current", args: { value: 1 } };
    const write = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers, body: JSON.stringify(operation) }));
    expect(write.status).toBe(202);
    expect(await write.json()).toMatchObject({ state: "accepted", receiptId: "request-write" });
    expect(appStore.getActionRequest("interactive-interface:request-write")).toMatchObject({ status: "accepted", source: "interactive_interface" });
    expect(appStore.getActionReceipt("interactive-interface:request-write")).toMatchObject({ outcome: "accepted" });
    const replay = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers, body: JSON.stringify(operation) }));
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({ state: "accepted", receiptId: "request-write" });
    app.machineWeb.invokeInteractiveInterface = async () => { throw new FactoryError("MACHINE_UNAVAILABLE", "fixture unavailable"); };
    const fallback = { ...operation, requestId: "request-fallback" };
    const queued = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers, body: JSON.stringify(fallback) }));
    expect(queued.status).toBe(202);
    expect(await queued.json()).toMatchObject({ state: "accepted", receiptId: "request-fallback", result: { queued: true } });
    expect(appStore.getActionRequest("interactive-interface:request-fallback")).toMatchObject({ status: "open", source: "interactive_interface" });
  } finally {
    if (previous === undefined) delete process.env.MAO_AUTH_TOKEN; else process.env.MAO_AUTH_TOKEN = previous;
    if (previousCsrf === undefined) delete process.env.MAO_CSRF_TOKEN; else process.env.MAO_CSRF_TOKEN = previousCsrf;
    appStore.close();
  }
});

test("interactive interface control ignores forged browser actor headers", async () => {
  const previousToken = process.env.MAO_AUTH_TOKEN; const previousScopes = process.env.MAO_AUTH_SCOPES_JSON; const previousCsrf = process.env.MAO_CSRF_TOKEN;
  delete process.env.MAO_AUTH_TOKEN; process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({ viewerToken: { role: "viewer", business_systems: ["orders-scope"] } }); process.env.MAO_CSRF_TOKEN = "test-csrf";
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    app.machineWeb.invokeInteractiveInterface = async () => ({ state: "accepted", result: { shouldNotRun: true } });
    const system = app.store.createBusinessSystem({ id: "orders-scope", name: "Orders" });
    const unit = app.store.createBusinessUnit({ id: "unit-orders-viewer", businessSystemId: system.id, kind: "operator", name: "Orders unit", status: "ready", metadata: {} });
    const ui = app.store.createInteractiveInterface({ id: "ui-orders-viewer", name: "Orders UI", status: "published", desiredStatus: "running", metadata: {} });
    app.store.bindInteractiveInterface({ id: "bind-orders-viewer", interfaceId: ui.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    app.store.setInteractiveInterfaceRuntime({ interfaceId: ui.id, generation: 1, observedStatus: "ready", instanceRef: "instance-viewer" });
    const response = await app.fetch(new Request(`http://remote.example/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers: { authorization: "Bearer viewerToken", "x-mao-csrf": "test-csrf", "content-type": "application/json" }, body: JSON.stringify({ requestId: "viewer-write", operation: "orders.write", bindingId: "bind-orders-viewer", productionUnitId: unit.id, machineId: unit.id, instanceRef: "instance-viewer", apiRevision: "current", actor: { id: "forged-admin", role: "admin" }, args: {} }) }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "INTERACTIVE_INTERFACE_FORBIDDEN" });
  } finally {
    if (previousToken === undefined) delete process.env.MAO_AUTH_TOKEN; else process.env.MAO_AUTH_TOKEN = previousToken;
    if (previousScopes === undefined) delete process.env.MAO_AUTH_SCOPES_JSON; else process.env.MAO_AUTH_SCOPES_JSON = previousScopes;
    if (previousCsrf === undefined) delete process.env.MAO_CSRF_TOKEN; else process.env.MAO_CSRF_TOKEN = previousCsrf;
    app.store.close();
  }
});

test("interactive interface preserves unknown Machine effects for reconciliation", async () => {
  const previous = process.env.MAO_AUTH_TOKEN; const previousCsrf = process.env.MAO_CSRF_TOKEN;
  process.env.MAO_AUTH_TOKEN = "test-token"; process.env.MAO_CSRF_TOKEN = "test-csrf";
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    app.machineWeb.invokeInteractiveInterface = async () => { throw new FactoryError("MACHINE_OPERATION_UNKNOWN", "transport lost"); };
    const system = app.store.createBusinessSystem({ name: "Unknown effect" });
    const unit = app.store.createBusinessUnit({ id: "unit-unknown", businessSystemId: system.id, kind: "operator", name: "Unknown unit", status: "ready", metadata: {} });
    const ui = app.store.createInteractiveInterface({ id: "ui-unknown", name: "Unknown UI", status: "published", desiredStatus: "running", metadata: {} });
    app.store.bindInteractiveInterface({ id: "bind-unknown", interfaceId: ui.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    app.store.setInteractiveInterfaceRuntime({ interfaceId: ui.id, generation: 1, observedStatus: "ready", instanceRef: "instance-unknown" });
    const response = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers: { authorization: "Bearer test-token", "x-mao-csrf": "test-csrf", "content-type": "application/json" }, body: JSON.stringify({ requestId: "unknown-write", operation: "orders.write", bindingId: "bind-unknown", productionUnitId: unit.id, machineId: unit.id, instanceRef: "instance-unknown", apiRevision: "current", args: {} }) }));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ state: "unknown", receiptId: "unknown-write", errorCode: "MACHINE_OPERATION_UNKNOWN" });
    expect(app.store.db.query<{ status: string; outcome: string }>("SELECT action.status,receipt.outcome FROM action_requests action JOIN action_receipts receipt ON receipt.action_id=action.id WHERE action.id=?").get("interactive-interface:unknown-write"))
      .toEqual({ status: "unknown", outcome: "unknown" });
  } finally {
    if (previous === undefined) delete process.env.MAO_AUTH_TOKEN; else process.env.MAO_AUTH_TOKEN = previous;
    if (previousCsrf === undefined) delete process.env.MAO_CSRF_TOKEN; else process.env.MAO_CSRF_TOKEN = previousCsrf;
    app.store.close();
  }
});
