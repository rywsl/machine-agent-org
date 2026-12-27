import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { FactoryError } from "../src/legacy/errors";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enqueueInteractiveInterfaceAction,
  recoverInteractiveInterfaceActions,
} from "../src/interactive-interface-http";

function input(requestId: string) {
  return {
    interfaceId: "ui-recovery",
    bindingId: "binding-recovery",
    productionUnitId: "unit-recovery",
    machineId: "machine-recovery",
    instanceRef: "instance-recovery",
    apiRevision: "current",
    requestId,
    operation: "orders.write",
    args: { value: 1 },
    actor: { id: "operator-1", role: "operator" as const },
  };
}

test("interactive interface recovery claims one worker and preserves the request id", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    await enqueueInteractiveInterfaceAction(app.store.db, input("recovery-one"), app.store.timestamp());
    let dispatches = 0;
    const dispatch: Parameters<typeof recoverInteractiveInterfaceActions>[1] = async value => {
      dispatches += 1;
      return { state: "accepted" as const, result: { machineId: value.machineId } };
    };
    await Promise.all([
      recoverInteractiveInterfaceActions(app.store.db, dispatch, () => app.store.timestamp()),
      recoverInteractiveInterfaceActions(app.store.db, dispatch, () => app.store.timestamp()),
    ]);
    expect(dispatches).toBe(1);
    expect(app.store.getActionRequest("interactive-interface:recovery-one")).toMatchObject({ status: "accepted" });
    expect(app.store.getActionReceipt("interactive-interface:recovery-one")).toMatchObject({ outcome: "accepted" });
  } finally {
    app.store.close();
  }
});

test("interactive interface unavailable recovery reopens and later accepts the original request", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    await enqueueInteractiveInterfaceAction(app.store.db, input("recovery-two"), app.store.timestamp());
    let available = false;
    const dispatch: Parameters<typeof recoverInteractiveInterfaceActions>[1] = async value => {
      if (!available) throw new FactoryError("MACHINE_UNAVAILABLE", "offline");
      return { state: "accepted" as const, result: { requestId: value.requestId } };
    };
    await recoverInteractiveInterfaceActions(app.store.db, dispatch, () => app.store.timestamp());
    expect(app.store.getActionRequest("interactive-interface:recovery-two")).toMatchObject({ status: "open" });
    available = true;
    await recoverInteractiveInterfaceActions(app.store.db, dispatch, () => app.store.timestamp());
    expect(app.store.getActionRequest("interactive-interface:recovery-two")).toMatchObject({ status: "accepted" });
    expect(app.store.getActionReceipt("interactive-interface:recovery-two")).toMatchObject({ outcome: "accepted" });
  } finally {
    app.store.close();
  }
});

test("interactive interface unknown effects are terminal and never replayed", async () => {
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    await enqueueInteractiveInterfaceAction(app.store.db, input("recovery-three"), app.store.timestamp());
    let dispatches = 0;
    const dispatch = async () => {
      dispatches += 1;
      throw new FactoryError("MACHINE_OPERATION_UNKNOWN", "transport lost");
    };
    await recoverInteractiveInterfaceActions(app.store.db, dispatch, () => app.store.timestamp());
    await recoverInteractiveInterfaceActions(app.store.db, dispatch, () => app.store.timestamp());
    expect(dispatches).toBe(1);
    expect(app.store.getActionRequest("interactive-interface:recovery-three")).toMatchObject({ status: "unknown" });
    expect(app.store.getActionReceipt("interactive-interface:recovery-three")).toMatchObject({ outcome: "unknown" });
  } finally {
    app.store.close();
  }
});

test("Machine final receipt callback closes an accepted action and is idempotent", async () => {
  const previousToken = process.env.MAO_AUTH_TOKEN;
  const previousCsrf = process.env.MAO_CSRF_TOKEN;
  const previousCallbackToken = process.env.MAO_MACHINE_CALLBACK_TOKEN;
  process.env.MAO_AUTH_TOKEN = "test-token";
  process.env.MAO_CSRF_TOKEN = "test-csrf";
  process.env.MAO_MACHINE_CALLBACK_TOKEN = "machine-callback-token";
  const app = createApp({ dbPath: ":memory:", dispatchWork: false });
  try {
    app.machineWeb.invokeInteractiveInterface = async () => ({ state: "accepted", result: { accepted: true } });
    app.machineWeb.interactiveInterfaceState = async () => ({ observed: "ready", instanceRef: "instance-recovery", releaseId: "current" } as never);
    const system = app.store.createBusinessSystem({ id: "system-recovery", name: "Recovery" });
    const unit = app.store.createBusinessUnit({ id: "unit-recovery", businessSystemId: system.id, kind: "operator", name: "Recovery unit", status: "ready", metadata: {} });
    const ui = app.store.createInteractiveInterface({ id: "ui-recovery", name: "Recovery UI", status: "published", desiredStatus: "running", metadata: {} });
    app.store.bindInteractiveInterface({ id: "binding-recovery", interfaceId: ui.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    app.store.setInteractiveInterfaceRuntime({ interfaceId: ui.id, generation: 1, observedStatus: "ready", instanceRef: "instance-recovery" });
    const headers = { authorization: "Bearer test-token", "x-mao-csrf": "test-csrf", "content-type": "application/json" };
    const operation = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/operations`, {
      method: "POST", headers, body: JSON.stringify({ requestId: "callback-one", operation: "orders.write", bindingId: "binding-recovery", productionUnitId: unit.id,
        machineId: unit.id, instanceRef: "instance-recovery", apiRevision: "current", args: { value: 1 } }),
    }));
    expect(operation.status).toBe(202);
    expect(app.store.getActionReceipt("interactive-interface:callback-one")).toMatchObject({ outcome: "accepted" });
    const denied = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/receipts`, {
      method: "POST", headers: { "content-type": "application/json", "x-mao-machine-callback-token": "wrong-token" }, body: JSON.stringify({ requestId: "callback-one", bindingId: "binding-recovery", productionUnitId: unit.id, machineId: unit.id,
        instanceRef: "instance-recovery", apiRevision: "current", outcome: "returned", result: { applied: true } }),
    }));
    expect(denied.status).toBe(401);
    const callback = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/receipts`, {
      method: "POST", headers: { "content-type": "application/json", "x-mao-machine-callback-token": "machine-callback-token" }, body: JSON.stringify({ requestId: "callback-one", bindingId: "binding-recovery", productionUnitId: unit.id, machineId: unit.id,
        instanceRef: "instance-recovery", apiRevision: "current", outcome: "returned", result: { applied: true } }),
    }));
    expect(callback.status).toBe(200);
    expect(await callback.json()).toMatchObject({ status: "resolved", outcome: "returned" });
    expect(app.store.getActionRequest("interactive-interface:callback-one")).toMatchObject({ status: "resolved" });
    const duplicate = await app.fetch(new Request(`http://localhost/api/v1/interactive-interfaces/${ui.id}/receipts`, {
      method: "POST", headers, body: JSON.stringify({ requestId: "callback-one", bindingId: "binding-recovery", productionUnitId: unit.id, machineId: unit.id,
        instanceRef: "instance-recovery", apiRevision: "current", outcome: "returned", result: { ignored: true } }),
    }));
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ status: "resolved", outcome: "returned", result: { applied: true } });
  } finally {
    if (previousToken === undefined) delete process.env.MAO_AUTH_TOKEN; else process.env.MAO_AUTH_TOKEN = previousToken;
    if (previousCsrf === undefined) delete process.env.MAO_CSRF_TOKEN; else process.env.MAO_CSRF_TOKEN = previousCsrf;
    if (previousCallbackToken === undefined) delete process.env.MAO_MACHINE_CALLBACK_TOKEN; else process.env.MAO_MACHINE_CALLBACK_TOKEN = previousCallbackToken;
    app.store.close();
  }
});

test("async Machine final receipt callback applies the same identity fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-interactive-interface-receipt-async-"));
  const app = createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" } });
  try {
    const machineWeb = await app.machineWeb;
    machineWeb.invokeInteractiveInterface = async () => ({ state: "accepted", result: { accepted: true } });
    machineWeb.interactiveInterfaceState = async () => ({ observed: "ready", instanceRef: "instance-async", releaseId: "current" } as never);
    const store = await app.store;
    const system = await store.createBusinessSystem({ id: "system-async-receipt", name: "Async receipt" });
    const unit = await store.createBusinessUnit({ id: "unit-async-receipt", businessSystemId: system.id, kind: "operator", name: "Async unit", status: "ready", metadata: {} });
    const ui = await store.createInteractiveInterface({ id: "ui-async-receipt", name: "Async receipt UI", status: "published", desiredStatus: "running", metadata: {} });
    await store.bindInteractiveInterface({ id: "binding-async-receipt", interfaceId: ui.id, businessSystemId: system.id, productionUnitId: unit.id, role: "required", access: "control", metadata: {} });
    await store.setInteractiveInterfaceRuntime({ interfaceId: ui.id, generation: 1, observedStatus: "ready", instanceRef: "instance-async" });
    const base = `http://localhost/api/async/interactive-interfaces/${ui.id}`;
    const operation = await app.fetch(new Request(`${base}/operations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "async-callback-one", operation: "orders.write", bindingId: "binding-async-receipt", productionUnitId: unit.id, machineId: unit.id, instanceRef: "instance-async", apiRevision: "current", args: { value: 1 } }) }));
    expect(operation.status).toBe(202);
    const callback = await app.fetch(new Request(`${base}/receipts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "async-callback-one", bindingId: "binding-async-receipt", productionUnitId: unit.id, machineId: unit.id, instanceRef: "instance-async", apiRevision: "current", outcome: "applied", result: { applied: true } }) }));
    expect(callback.status).toBe(200);
    expect(await store.getActionRequest("interactive-interface:async-callback-one")).toMatchObject({ status: "applied" });
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
