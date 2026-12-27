import { expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
const { setInteractiveInterfaceBridgeForTests } = await import("../lib/bridge");
const { GET: snapshotGet } = await import("../app/api/interactive-interfaces/[id]/snapshot/route");
const { POST: operationsPost } = await import("../app/api/interactive-interfaces/[id]/operations/route");

test("Next.js BFF route contracts preserve no-store snapshot and reject malformed operations", async () => {
  setInteractiveInterfaceBridgeForTests({
    getSnapshot: async () => ({ interfaceId: "ui-1", name: "Orders", lifecycle: "ready", observed: "ready", generation: "g-2", bindings: [], state: {}, updatedAt: "2026-12-27T00:00:00.000Z" }),
    execute: async (_id, _actor, operation) => ({ state: "returned", receiptId: operation.requestId, result: { ok: true } }),
  });
  try {
    const snapshot = await snapshotGet(new Request("http://localhost"), { params: Promise.resolve({ id: "ui-1" }) });
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get("cache-control")).toBe("no-store");
    expect(await snapshot.json()).toMatchObject({ interfaceId: "ui-1", generation: "g-2" });
    const invalid = await operationsPost(new Request("http://localhost", { method: "POST", body: "{}" }), { params: Promise.resolve({ id: "ui-1" }) });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "INTERACTIVE_INTERFACE_OPERATION_INVALID" });
  } finally {
    setInteractiveInterfaceBridgeForTests(undefined);
  }
});

test("Next.js operation route returns bridge receipt and no-store response", async () => {
  setInteractiveInterfaceBridgeForTests({
    getSnapshot: async () => { throw new Error("unused"); },
    execute: async (_id, _actor, operation) => ({ state: "returned", receiptId: operation.requestId, result: { accepted: true } }),
  });
  try {
    const response = await operationsPost(new Request("http://localhost", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "refresh", requestId: "request-1" }),
    }), { params: Promise.resolve({ id: "ui-1" }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ state: "returned", receiptId: "request-1", result: { accepted: true } });
  } finally {
    setInteractiveInterfaceBridgeForTests(undefined);
  }
});
