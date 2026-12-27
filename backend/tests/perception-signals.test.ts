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
    expect(new Set(result.deliveries.map((item: { recipientKind: string }) => item.recipientKind))).toEqual(new Set(["script", "agent"]));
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
    const firstClaim = f.service.claim(first.deliveryId);
    expect(firstClaim?.status).toBe("DELIVERED");
    expect(f.service.settle(first.deliveryId, { status: "COMPLETED", claimToken: firstClaim?.claimToken }).status).toBe("COMPLETED");
    expect(f.service.claim(first.deliveryId)).toBeUndefined();
    const secondClaim = f.service.claim(second.deliveryId);
    expect(secondClaim?.status).toBe("DELIVERED");
    expect(f.service.settle(second.deliveryId, { status: "RETRYING", claimToken: secondClaim?.claimToken, error: "temporary", nextAttemptAt: 11_000 }).status).toBe("RETRYING");
    expect(f.service.pending()).toHaveLength(0);
    f.advance(1_000);
    expect(f.service.pending()).toHaveLength(1);
  } finally { f.db.close(); }
});

test("delivery claims recover after expiry and stale settlements are rejected", () => {
  const f = fixture();
  try {
    const subscription = f.service.create(input);
    f.service.establishBaseline(subscription.subscriptionId);
    const created = f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "expired", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_000 });
    const first = created.deliveries[0]!;
    const claim = f.service.claim(first.deliveryId, "worker-a");
    expect(claim?.claimToken).toBeString();
    f.advance(60_001);
    expect(f.service.pending()).toContainEqual(expect.objectContaining({ deliveryId: first.deliveryId, status: "RETRYING" }));
    expect(() => f.service.settle(first.deliveryId, { status: "COMPLETED", claimToken: claim?.claimToken })).toThrow("PERCEPTION_SIGNAL_DELIVERY_STATE_INVALID");
    const reclaimed = f.service.claim(first.deliveryId, "worker-b");
    expect(reclaimed?.claimToken).not.toBe(claim?.claimToken);
    expect(() => f.service.settle(first.deliveryId, { status: "COMPLETED", claimToken: claim?.claimToken })).toThrow("PERCEPTION_SIGNAL_DELIVERY_CLAIM_STALE");
    expect(f.service.settle(first.deliveryId, { status: "COMPLETED", claimToken: reclaimed?.claimToken }).status).toBe("COMPLETED");
  } finally { f.db.close(); }
});

test("delivery settle cannot overwrite a terminal receipt", () => {
  const f = fixture();
  try {
    const subscription = f.service.create(input);
    f.service.establishBaseline(subscription.subscriptionId);
    const created = f.service.append({ subscriptionId: subscription.subscriptionId, eventKey: "terminal", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_000 });
    const claim = f.service.claim(created.deliveries[0]!.deliveryId)!;
    f.service.settle(claim.deliveryId, { status: "COMPLETED", claimToken: claim.claimToken });
    expect(() => f.service.settle(claim.deliveryId, { status: "RETRYING", claimToken: claim.claimToken, nextAttemptAt: 11_000 })).toThrow("PERCEPTION_SIGNAL_DELIVERY_STATE_INVALID");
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

test("closed subscriptions cannot be reactivated", () => {
  const f = fixture();
  try {
    const subscription = f.service.create(input);
    f.service.close(subscription.subscriptionId);
    expect(() => f.service.activate(subscription.subscriptionId)).toThrow("PERCEPTION_SIGNAL_SUBSCRIPTION_STATE_INVALID");
    expect(() => f.service.resume(subscription.subscriptionId)).toThrow("PERCEPTION_SIGNAL_SUBSCRIPTION_STATE_INVALID");
    expect(f.service.get(subscription.subscriptionId)?.status).toBe("closed");
  } finally { f.db.close(); }
});

test("legacy event uniqueness is removed so merge windows can create later edges", () => {
  const db = new ManagedDatabase(":memory:");
  db.exec(`CREATE TABLE perception_signal_subscriptions (
    subscription_id VARCHAR(128) PRIMARY KEY, scope_json TEXT NOT NULL, lease_id VARCHAR(128) NOT NULL,
    surface_id VARCHAR(128) NOT NULL, kind VARCHAR(16) NOT NULL, source_generation VARCHAR(256) NOT NULL,
    target_json TEXT NOT NULL, condition_json TEXT NOT NULL, debounce_json TEXT NOT NULL, dispatch_json TEXT NOT NULL,
    merge_window_ms BIGINT NOT NULL, status VARCHAR(32) NOT NULL, baseline VARCHAR(32) NOT NULL, origin VARCHAR(255),
    max_chain_depth INTEGER NOT NULL, self_trigger_policy VARCHAR(16) NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
  )`);
  db.exec(`CREATE TABLE perception_signal_events (
    event_id VARCHAR(128) PRIMARY KEY, subscription_id VARCHAR(128) NOT NULL, event_key VARCHAR(512) NOT NULL,
    signal VARCHAR(255) NOT NULL, state VARCHAR(16) NOT NULL, priority VARCHAR(2) NOT NULL, source_generation VARCHAR(256) NOT NULL,
    frame_id BIGINT, structure_revision BIGINT, observed_at BIGINT NOT NULL, causation_id VARCHAR(128), origin VARCHAR(255),
    chain_depth INTEGER NOT NULL, max_chain_depth INTEGER NOT NULL, coalesced_count BIGINT NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL, created_at BIGINT NOT NULL, UNIQUE(subscription_id,event_key),
    FOREIGN KEY(subscription_id) REFERENCES perception_signal_subscriptions(subscription_id) ON DELETE CASCADE
  )`);
  try {
    const service = new PerceptionSignalService(new SyncPerceptionSignalStore(db), () => 10_000);
    const subscription = service.create({ ...input, mergeWindowMs: 1000 });
    service.establishBaseline(subscription.subscriptionId);
    expect(service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 10_000 }).status).toBe("created");
    expect(service.append({ subscriptionId: subscription.subscriptionId, eventKey: "visible", signal: "object.visible", sourceGeneration: input.sourceGeneration, observedAt: 12_000 }).status).toBe("created");
  } finally { db.close(); }
});
