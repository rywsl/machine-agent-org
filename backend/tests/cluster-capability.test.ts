import { expect, test } from "bun:test";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { FakeClock } from "../src/legacy/foundation";
import { ClusterCapabilityRegistry, handleClusterCapabilityApi } from "../src/capabilities/cluster";

const lifecycleRef = "sha256:" + "a".repeat(64);
const registration = {
  projectionId: "capability:remote",
  clusterId: "cluster-a",
  nodeId: "node-b",
  machineId: "machine-remote",
  runtimeId: "inside-7",
  sourceId: "remote-mcp",
  protocol: "mcp" as const,
  sourceRevision: "sha256:source-v1",
  sourceGeneration: "inside-generation-3",
  catalogDigest: "sha256:" + "b".repeat(64),
  lifecycleRef,
  endpoint: "https://node.example.invalid/api/v1/capabilities/relay",
  surfaces: { actions: ["native", "cli"] as Array<"native" | "cli">, resources: true, prompts: true },
};

test("cluster capability registry keeps projection credentials private and fences leases", async () => {
  const clock = new FakeClock(new Date("2026-12-26T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const registry = await new ClusterCapabilityRegistry(db, clock).open();
  try {
    const created = await registry.register(registration);
    expect(created.projection).toMatchObject({ projectionId: registration.projectionId, machineId: registration.machineId, connectionEpoch: 1 });
    expect(created.projection).not.toHaveProperty("token");
    expect(await registry.listRelayRegistrations("cluster-a")).toHaveLength(1);
    const lease = await registry.acquireLease(registration.projectionId, { holderId: "operator-a", kind: "agent" });
    await expect(registry.acquireLease(registration.projectionId, { holderId: "operator-b" })).rejects.toThrow("占用");
    const renewed = await registry.renewLease(registration.projectionId, { holderId: "operator-a", epoch: lease.lease.epoch, token: lease.token });
    expect(renewed.epoch).toBe(lease.lease.epoch);
    await registry.releaseLease(registration.projectionId, { holderId: "operator-a", epoch: renewed.epoch, token: lease.token });
    await registry.revoke(registration.projectionId);
    expect(await registry.list("cluster-a")).toEqual([]);
    expect((await registry.listEvents({ clusterId: "cluster-a" })).map(event => event.kind)).toEqual([
      "projection_registered", "lease_acquired", "lease_renewed", "lease_released", "projection_revoked",
    ]);
  } finally {
    await db.close();
  }
});

test("cluster capability projection listings require the management role", async () => {
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const registry = await new ClusterCapabilityRegistry(db).open();
  try {
    await registry.register(registration);
    const denied = await handleClusterCapabilityApi(new Request("http://localhost/api/v1/capabilities/projections?clusterId=cluster-a"), registry, false);
    expect(denied.status).toBe(403);
    const allowed = await handleClusterCapabilityApi(new Request("http://localhost/api/v1/capabilities/projections?clusterId=cluster-a"), registry, true);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ projections: [{ projectionId: registration.projectionId }] });
  } finally {
    await db.close();
  }
});
