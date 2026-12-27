import { expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
const { setInteractiveInterfaceBridgeForTests } = await import("../lib/bridge");
const { actorFromRequest, forwardedAuthorization } = await import("../lib/session");
const { GET: snapshotGet } = await import("../app/api/interactive-interfaces/[id]/snapshot/route");
const { POST: operationsPost } = await import("../app/api/interactive-interfaces/[id]/operations/route");

test("Next.js BFF route contracts preserve no-store snapshot and reject malformed operations", async () => {
  setInteractiveInterfaceBridgeForTests({
    getSnapshot: async () => ({ interfaceId: "ui-1", name: "Orders", lifecycle: "ready", observed: "ready", generation: "g-2", publicEndpoint: "https://ui.example.test/interfaces/orders", bindings: [], state: {}, updatedAt: "2026-12-27T00:00:00.000Z" }),
    execute: async (_id, _actor, operation) => ({ state: "returned", receiptId: operation.requestId, result: { ok: true } }),
  });
  try {
    const snapshot = await snapshotGet(new Request("http://localhost"), { params: Promise.resolve({ id: "ui-1" }) });
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get("cache-control")).toBe("no-store");
    expect(await snapshot.json()).toMatchObject({ interfaceId: "ui-1", generation: "g-2", publicEndpoint: "https://ui.example.test/interfaces/orders" });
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

test("BFF can opt into per-request bearer forwarding without trusting browser actor JSON", async () => {
  const previous = process.env.MAO_INTERFACE_FORWARD_AUTH;
  process.env.MAO_INTERFACE_FORWARD_AUTH = "1";
  let forwarded: string | undefined;
  let receivedActor: unknown;
  setInteractiveInterfaceBridgeForTests({
    getSnapshot: async (_id, actor, authorization) => {
      receivedActor = actor;
      forwarded = authorization;
      return { interfaceId: "ui-1", name: "Orders", lifecycle: "ready", observed: "ready", generation: "g-2", bindings: [], state: {}, updatedAt: "2026-12-27T00:00:00.000Z" };
    },
    execute: async (_id, _actor, operation) => ({ state: "returned", receiptId: operation.requestId, result: { ok: true } }),
  });
  try {
    const request = new Request("http://localhost", {
      headers: { authorization: "Bearer user-token", "x-mao-interface-actor": "forged-admin" },
    });
    const response = await snapshotGet(request, { params: Promise.resolve({ id: "ui-1" }) });
    expect(response.status).toBe(200);
    expect(forwarded).toBe("Bearer user-token");
    expect(JSON.stringify(receivedActor)).not.toContain("user-token");
    expect(receivedActor).toMatchObject({ role: "viewer" });
    expect(forwardedAuthorization(request)).toBe("Bearer user-token");
  } finally {
    if (previous === undefined) delete process.env.MAO_INTERFACE_FORWARD_AUTH; else process.env.MAO_INTERFACE_FORWARD_AUTH = previous;
    setInteractiveInterfaceBridgeForTests(undefined);
  }
});

test("BFF keeps the deployment actor boundary when bearer forwarding is disabled", async () => {
  const previous = process.env.MAO_INTERFACE_FORWARD_AUTH;
  delete process.env.MAO_INTERFACE_FORWARD_AUTH;
  try {
    const request = new Request("http://localhost", { headers: { authorization: "Bearer user-token" } });
    expect(forwardedAuthorization(request)).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.MAO_INTERFACE_FORWARD_AUTH; else process.env.MAO_INTERFACE_FORWARD_AUTH = previous;
  }
});
