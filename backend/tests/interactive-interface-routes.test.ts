import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { SqliteStore } from "../src/db";

test("interactive interface snapshot and operation routes expose scoped state", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const previous = process.env.MAO_AUTH_TOKEN; const previousCsrf = process.env.MAO_CSRF_TOKEN; process.env.MAO_AUTH_TOKEN = "test-token"; process.env.MAO_CSRF_TOKEN = "test-csrf";
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  const appStore = app.store;
  try {
    const system = appStore.createBusinessSystem({ name: "Orders" });
    const unit = appStore.createBusinessUnit({ id: "unit-orders", businessSystemId: system.id, kind: "operator", name: "Orders unit", status: "ready", metadata: {} });
    const ui = appStore.createInteractiveInterface({ id: "ui-orders", name: "Orders UI", status: "published", desiredStatus: "running", metadata: { view: "orders" } });
    appStore.bindInteractiveInterface({ id: "bind-orders", interfaceId: ui.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    appStore.setInteractiveInterfaceRuntime({ interfaceId: ui.id, generation: 2, observedStatus: "ready", instanceRef: "instance-2" });
    const headers = { authorization: "Bearer test-token", "x-mao-csrf": "test-csrf", "content-type": "application/json" };
    const snapshot = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/snapshot`, { method: "POST", headers, body: JSON.stringify({ actor: { id: "viewer", role: "viewer" } }) }));
    if (snapshot.status !== 200) console.log("snapshot-failure", snapshot.status, await snapshot.clone().text() );
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toMatchObject({ interfaceId: ui.id, observed: "ready", generation: "2", bindings: [{ productionUnitId: unit.id, health: "ready" }] });
    const read = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers, body: JSON.stringify({ requestId: "request-read", operation: "read" }) }));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ state: "returned", receiptId: "request-read" });
    const write = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, { method: "POST", headers, body: JSON.stringify({ requestId: "request-write", operation: "orders.write" }) }));
    expect(write.status).toBe(501);
  } finally { if (previous === undefined) delete process.env.MAO_AUTH_TOKEN; else process.env.MAO_AUTH_TOKEN = previous; if (previousCsrf === undefined) delete process.env.MAO_CSRF_TOKEN; else process.env.MAO_CSRF_TOKEN = previousCsrf; appStore.close(); }
});
