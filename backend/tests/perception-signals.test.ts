import { expect, test } from "bun:test";
import { ManagedDatabase } from "../src/sqlite";
import { PerceptionSignalService, SyncPerceptionSignalStore } from "../src/perception-signals";

const input = {
  scope: { businessSystemId: "business", projectId: "project", unitId: "operator", unitRunId: "run", attempt: "1" },
  leaseId: "lease-1", surfaceId: "surface-1", sourceGeneration: "generation-1",
  target: { objectId: "object-1", instanceId: "object-1.1", sourceGeneration: "generation-1" },
  condition: { kind: "object_visible" as const },
  dispatch: [
    { kind: "script" as const, id: "script-a" },
    { kind: "agent" as const, id: "agent-a", session: "session-a", policy: "notify_agent" as const },
  ],
};

function fixture() {
  const db = new ManagedDatabase(":memory:");
  let now = 10_000;
  const service = new PerceptionSignalService(new SyncPerceptionSignalStore(db), () => now);
  return { db, service, advance(ms: number) { now += ms; } };
}

test("signal subscriptions establish a baseline before producing events", () => {
  const f = fixture();
  try {
    const subscription = f.service.create(input);
    expect(subscription.status).toBe("baseline_pending");
    expect(f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_000 }).status).toBe("suppressed");
    expect(f.service.establishBaseline(subscription.subscriptionId).status).toBe("active");
    const result = f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_000 });
    expect(result.status).toBe("created");
    expect(result.event).toMatchObject({ signal: "object.visible", state: "VERIFIED", coalescedCount: 0 });
    expect(result.deliveries).toHaveLength(2);
    expect(new Set(result.deliveries.map(item => item.recipientKind))).toEqual(new Set(["script", "agent"]));
  } finally { f.db.close(); }
});

test("events coalesce within the merge window and create a new edge after it", () => {
  const f = fixture();
  try {
    const subscription = f.service.create({ ...input, mergeWindowMs: 1_000 });
    f.service.establishBaseline(subscription.subscriptionId);
    expect(f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_000 }).status).toBe("created");
    expect(f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_500 }).status).toBe("coalesced");
    f.advance(1_001);
    const next = f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 11_501 });
    expect(next.status).toBe("created");
    expect(f.service.pending()).toHaveLength(4);
  } finally { f.db.close(); }
});

test("deliveries have independent state and idempotency", () => {
  const f = fixture();
  try {
    const subscription = f.service.create(input);
    f.service.establishBaseline(subscription.subscriptionId);
    const created = f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_000 });
    const [first, second] = created.deliveries;
    expect(f.service.claim(first.deliveryId)?.status).toBe("DELIVERED");
    expect(f.service.settle(first.deliveryId, { status: "COMPLETED" }).status).toBe("COMPLETED");
    expect(f.service.claim(first.deliveryId)).toBeUndefined();
    expect(f.service.claim(second.deliveryId)?.status).toBe("DELIVERED");
    expect(f.service.settle(second.deliveryId, { status: "RETRYING", error: "temporary", nextAttemptAt: 11_000 }).status).toBe("RETRYING");
    expect(f.service.pending()).toHaveLength(0);
    f.advance(1_000);
    expect(f.service.pending()).toHaveLength(1);
  } finally { f.db.close(); }
});

test("causal depth opens a circuit and source changes make subscriptions uncertain", () => {
  const f = fixture();
  try {
    const subscription = f.service.create({ ...input, maxChainDepth: 1 });
    f.service.establishBaseline(subscription.subscriptionId);
    const blocked = f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "loop", signal: "loop", sourceGeneration: input.sourceGeneration, observedAt: 10_000, chainDepth: 2 });
    expect(blocked.status).toBe("circuit_open");
    expect(f.service.get(subscription.subscriptionId)?.status).toBe("circuit_open");
    const next = f.service.create({ ...input, leaseId: "lease-2" });
    expect(f.service.closeForSource(next.subscriptionId, input.sourceGeneration).status).toBe("uncertain");
  } finally { f.db.close(); }
});
