import { expect, test } from "bun:test";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { FakeClock, canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { ClusterCapabilityRegistry, type ClusterCapabilityProjection } from "../src/capabilities/cluster";
import type { Provider } from "../src/capabilities/common";

const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false };

function digest(value: unknown) {
  return digestBytes(canonicalBytes(value));
}

test("late in-flight relay completion cannot overwrite a reconciled pending receipt", async () => {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  let invocationStarted!: () => void;
  let releaseInvocation!: () => void;
  const started = new Promise<void>(resolve => { invocationStarted = resolve; });
  const paused = new Promise<void>(resolve => { releaseInvocation = resolve; });
  const provider: Provider = {
    actions: [{
      name: "update",
      description: "write",
      input: schema,
      binding: { effect: "write" },
      invoke: async () => {
        invocationStarted();
        await paused;
        return { updated: "late-inflight" };
      },
    }],
  };
  const registry = await new ClusterCapabilityRegistry(db, clock, async () => provider).open();
  const registration = await registry.register({
    projectionId: "capability:race",
    clusterId: "cluster-a",
    nodeId: "node-b",
    machineId: "machine.remote",
    runtimeId: "inside-1",
    sourceId: "remote",
    protocol: "mcp",
    sourceRevision: "sha256:source-v1",
    sourceGeneration: "generation-1",
    catalogDigest: "sha256:" + "b".repeat(64),
    lifecycleRef: "sha256:" + "a".repeat(64),
    endpoint: "https://node.example.invalid/api/v1/capabilities/relay",
    surfaces: { actions: ["cli"] },
  });
  const projection = registration.projection as ClusterCapabilityProjection;
  try {
    const catalog = await registry.relay({ operation: "catalog", ...projection, authToken: registration.authToken }) as { actions: Array<{ name: string; revision: string }> };
    const revision = catalog.actions.find(item => item.name === "update")?.revision;
    expect(revision).toBeString();
    const lease = await registry.acquireLease(projection.projectionId, { holderId: "operator-a", kind: "agent", ttlMs: 5_000 });
    const requestId = "pending-race-1";
    const input = { value: "requested" };
    const relayPromise = registry.relay({
      operation: "call",
      ...projection,
      authToken: registration.authToken,
      actionId: "update",
      surface: "cli",
      input,
      revision: revision!,
      requestId,
      lease: { ...lease.lease, token: lease.token },
    });
    await started;

    clock.advance(6);
    const reconciledResult = { updated: "reconciled" };
    const inputDigest = digest({ actionId: "update", input });
    const evidence = {
      sourceId: projection.sourceId,
      machineId: projection.machineId,
      actionId: "update",
      inputDigest,
      sourceGeneration: projection.sourceGeneration,
      connectionEpoch: projection.connectionEpoch,
      resultDigest: digest(reconciledResult),
    };
    const receipt = await registry.reconcile({
      ...projection,
      authToken: registration.authToken,
      requestId,
      actionId: "update",
      input,
      reconciliationId: "reconcile-race-1",
      reconcilerId: "foreman-1",
      state: "returned",
      result: reconciledResult,
      evidence,
    });
    expect(receipt).toMatchObject({ state: "returned", result: reconciledResult, reconciled: true });

    releaseInvocation();
    await expect(relayPromise).resolves.toEqual(reconciledResult);
    const row = await db.query<{ status: string; result_json: string | null; receipt_json: string | null }>(
      "SELECT status,result_json,receipt_json FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?",
    ).get(projection.projectionId, requestId);
    expect(row?.status).toBe("completed");
    expect(row?.result_json ? JSON.parse(row.result_json) : null).toEqual(reconciledResult);
    expect(row?.receipt_json ? JSON.parse(row.receipt_json) : null).toMatchObject({ reconciliationId: "reconcile-race-1", result: reconciledResult });
  } finally {
    releaseInvocation();
    await db.close();
  }
});