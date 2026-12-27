import { expect, test } from "bun:test";
import { ManagedDatabase } from "../src/sqlite";
import { executionCapabilities } from "../src/execution-capabilities";
import { PerceptionEventService, SyncPerceptionEventStore } from "../src/perception-events";
import { PerceptionSignalService, SyncPerceptionSignalStore, type PerceptionSignalSourceEvent } from "../src/perception-signals";
import { PerceptionRuntime, type PerceptionRuntimeGrant, type PerceptionRuntimeSession } from "../src/perception-runtime";

const scope = { businessSystemId: "business", projectId: "project", runId: "run", unitId: "agent", unitRunId: "task", attempt: 1 };
const grant: PerceptionRuntimeGrant = {
  authorityEpoch: 1, taskRevision: 1, sourceGeneration: "source", controlDomain: "keyboard", isolationDomain: "private", sharingPolicy: "private",
  permissions: { observe: true, pixels: false, input: false, execute: false, persist: true, continuous: true, experience: false, annotate: false },
  budget: { maxNewTokensPerDecision: 4096, maxVisualTokensPerMinute: 0, maxImagesPerDecision: 0, maxImagesPerMinute: 0,
    maxCaptureRate: 30, maxInferenceRate: 30, maxGpuMemoryBytes: 0, maxRetainedEvidenceBytes: 1024, maxLeaseDurationMs: 60_000, maxTaskCost: 10 },
};

const waitTurn = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test("runtime registers MCU signals, projects confirmed edges, and dispatches recipients independently", async () => {
  const db = new ManagedDatabase(":memory:");
  const events = new PerceptionEventService(new SyncPerceptionEventStore(db));
  const signals = new PerceptionSignalService(new SyncPerceptionSignalStore(db));
  let signalListener: ((event: PerceptionSignalSourceEvent) => void) | undefined;
  const native = { subscribe: 0, pause: 0, resume: 0, unsubscribe: 0 };
  const script: string[] = [];
  const session: PerceptionRuntimeSession = {
    capabilities: executionCapabilities({ supportedActions: ["observe"], supportedEvidence: [], supportsAsync: false, supportsRecovery: false, supportsCheckpoint: false }),
    async observe() { return { status: "ok" }; },
    async execute() { return { status: "denied" }; },
    async recover() { return { status: "denied" }; },
    async close() {},
    onSignal(listener) { signalListener = listener; return () => { signalListener = undefined; }; },
    async signalSubscribe() { native.subscribe++; return { baseline: "established" as const }; },
    async signalPause() { native.pause++; },
    async signalResume() { native.resume++; },
    async signalUnsubscribe() { native.unsubscribe++; },
  };
  const runtime = new PerceptionRuntime({
    events, signals, host: { async open() { return session; } }, authorize: async () => grant,
    signalDispatch: { script: async ({ event, delivery }) => { script.push(`${delivery.recipientId}:${event.signal}`); } },
  });
  const call = (args: Record<string, unknown>) => runtime.invoke(scope, { surfaceId: "surface", ...args }, () => true);
  try {
    const lease = await call({ op: "start", mode: "continuous", purpose: "watch dialog" }) as Record<string, unknown>;
    const created = await call({ op: "signalSubscribe", leaseId: lease.leaseId, subscription: {
      target: { objectId: "dialog", sourceGeneration: "source" }, condition: { kind: "dialog_appeared" },
      debounce: { stableForMs: 500, clearForMs: 1000, cooldownMs: 5000, minSamples: 3, mode: "edge" },
      dispatch: [
        { kind: "script", id: "capture-dialog" },
        { kind: "agent", id: "agent", policy: "notify_agent" },
      ], mergeWindowMs: 1000,
    } }) as Record<string, unknown>;
    const subscription = created.subscription as Record<string, unknown>;
    expect(native.subscribe).toBe(1);
    expect(subscription.status).toBe("active");
    expect(signalListener).toBeDefined();

    signalListener!({ subscriptionId: String(subscription.subscriptionId), eventKey: "dialog-1", signal: "dialog.appeared",
      sourceGeneration: "source", frameId: 7, observedAt: 100, payload: { title: "Confirm" } });
    await waitTurn();
    expect(script).toEqual(["capture-dialog:dialog.appeared"]);
    const page = await call({ op: "events", leaseId: lease.leaseId, after: 0 }) as Record<string, unknown>;
    expect(page.events).toMatchObject([{ type: "MCU_SIGNAL", payload: {
      signal: "dialog.appeared", payload: { title: "Confirm" },
    } }]);
    expect(typeof (page.events as Array<Record<string, unknown>>)[0]?.actionId).toBe("string");

    signalListener!({ subscriptionId: String(subscription.subscriptionId), eventKey: "dialog-1", signal: "dialog.appeared",
      sourceGeneration: "source", frameId: 7, observedAt: 101, payload: { title: "Confirm" } });
    await waitTurn();
    expect(script).toHaveLength(1);

    await call({ op: "signalPause", leaseId: lease.leaseId, subscriptionId: subscription.subscriptionId });
    await call({ op: "signalResume", leaseId: lease.leaseId, subscriptionId: subscription.subscriptionId });
    expect(native.pause).toBe(1);
    expect(native.resume).toBe(1);
    await call({ op: "signalUnsubscribe", leaseId: lease.leaseId, subscriptionId: subscription.subscriptionId });
    expect(native.unsubscribe).toBe(1);
    expect((await signals.get(String(subscription.subscriptionId)))?.status).toBe("closed");
  } finally {
    runtime.close();
    db.close();
  }
});

test("runtime owns causal depth instead of trusting an incoming source depth", async () => {
  const db = new ManagedDatabase(":memory:");
  const events = new PerceptionEventService(new SyncPerceptionEventStore(db));
  const signals = new PerceptionSignalService(new SyncPerceptionSignalStore(db));
  let listener: ((event: PerceptionSignalSourceEvent) => void) | undefined;
  let causation: string | undefined;
  const session: PerceptionRuntimeSession = {
    async observe() { return { status: "ok" }; }, async execute() { return { status: "denied" }; },
    async recover() { return { status: "denied" }; }, async close() {},
    onSignal(fn) { listener = fn; return () => { listener = undefined; }; },
    async signalSubscribe() { return { baseline: "established" as const }; },
  };
  const runtime = new PerceptionRuntime({
    events, signals, host: { async open() { return session; } }, authorize: async () => ({ ...grant, budget: { ...grant.budget, maxTaskCost: 20 } }),
    signalDispatch: { script: async ({ event }) => { causation = event.causationId; } },
  });
  const call = (args: Record<string, unknown>) => runtime.invoke(scope, { surfaceId: "surface", ...args }, () => true);
  try {
    const lease = await call({ op: "start", mode: "continuous", purpose: "causal" }) as Record<string, unknown>;
    const created = await call({ op: "signalSubscribe", leaseId: lease.leaseId, subscription: {
      target: { objectId: "dialog", sourceGeneration: "source" }, condition: { kind: "dialog_appeared" },
      dispatch: [{ kind: "script", id: "causal" }], maxChainDepth: 1,
    } }) as Record<string, unknown>;
    const subscription = created.subscription as Record<string, unknown>;
    listener!({ subscriptionId: String(subscription.subscriptionId), eventKey: "edge-1", signal: "dialog.appeared", sourceGeneration: "source", observedAt: 1_000, chainDepth: 99 });
    await waitTurn();
    expect(typeof causation).toBe("string");
    listener!({ subscriptionId: String(subscription.subscriptionId), eventKey: "edge-2", signal: "dialog.appeared", sourceGeneration: "source", observedAt: 2_001, causationId: causation });
    await waitTurn();
    listener!({ subscriptionId: String(subscription.subscriptionId), eventKey: "edge-3", signal: "dialog.appeared", sourceGeneration: "source", observedAt: 3_002, causationId: causation });
    await waitTurn();
    expect((await signals.get(String(subscription.subscriptionId)))?.status).toBe("circuit_open");
  } finally {
    runtime.close();
    db.close();
  }
});
