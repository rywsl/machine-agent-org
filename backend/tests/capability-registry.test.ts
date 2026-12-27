import { expect, test } from "bun:test";
import { validateSources } from "../src/capabilities/common";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { FakeClock } from "../src/legacy/foundation";
import { ClusterCapabilityRegistry, handleClusterCapabilityApi } from "../src/cluster-capability-registry";

const lifecycleRef = "sha256:" + "a".repeat(64);
const projection = {
  projectionId: "desktop:remote",
  clusterId: "cluster-a",
  nodeId: "node-b",
  runtimeId: "runtime-7",
  sourceRevision: "sha256:source-v1",
  sourceGeneration: "desktop-generation-3",
  lifecycleRef,
};

test("capability registry accepts a reviewed cluster projection without relay credentials", () => {
  expect(() => validateSources([{
    id: "remote",
    machine: "machine.remote",
    protocol: "mcp",
    clusterProjection: projection,
    allow: { "remote.inspect": { surface: "cli", effect: "read" } },
  }])).not.toThrow();
});

test("capability registry rejects cluster projections that smuggle transport or application endpoints", () => {
  expect(() => validateSources([{
    id: "remote",
    machine: "machine.remote",
    protocol: "mcp",
    clusterProjection: projection,
    url: "https://node.example.invalid/mcp",
    allow: { "remote.inspect": { surface: "cli", effect: "read" } },
  }])).toThrow("BAD_CLUSTER_PROJECTION");
  expect(() => validateSources([{
    id: "remote",
    machine: "machine.remote",
    protocol: "mcp",
    clusterProjection: { ...projection, lifecycleRef: "bad" },
    application: { mode: "custom", template: "crossdesk_app_mcp", recipeRef: "fixture", revision: lifecycleRef },
    allow: { "remote.inspect": { surface: "cli", effect: "read" } },
  }])).toThrow("BAD_CLUSTER_PROJECTION");
});

function registrationInput() {
  return {
    projectionId: "capability:remote", clusterId: "cluster-a", nodeId: "node-b", machineId: "machine.remote", runtimeId: "inside-runtime-7",
    sourceId: "orders", protocol: "mcp" as const, sourceRevision: "sha256:source-v1", sourceGeneration: "generation-3",
    catalogDigest: "sha256:" + "b".repeat(64), lifecycleRef, endpoint: "https://node.example.invalid/api/v1/capabilities/relay",
    surfaces: { actions: ["cli" as const], resources: true, prompts: true },
  };
}

test("cluster capability registry persists redacted projections, heartbeats and revocation", async () => {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const registry = await new ClusterCapabilityRegistry(db, clock).open();
  try {
    const first = await registry.register(registrationInput());
    expect(first.projection).toMatchObject({ projectionId: "capability:remote", machineId: "machine.remote", connectionEpoch: 1, status: "active" });
    expect((await registry.list("cluster-a"))[0]).not.toHaveProperty("endpoint");
    expect((await registry.listRelayRegistrations("cluster-a"))[0]).toMatchObject({ endpoint: "https://node.example.invalid/api/v1/capabilities/relay", token: first.authToken });
    await expect(registry.heartbeat(first.projection.projectionId, "wrong-token-value")).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_FORBIDDEN");
    const next = await registry.heartbeat(first.projection.projectionId, first.authToken, { sourceGeneration: "generation-4" });
    expect(next).toMatchObject({ sourceGeneration: "generation-4", connectionEpoch: 2 });
    await registry.revoke(first.projection.projectionId);
    expect(await registry.list("cluster-a")).toEqual([]);
    expect((await registry.listEvents({ clusterId: "cluster-a" })).map(item => item.kind)).toEqual(["projection_registered", "projection_heartbeat", "projection_revoked"]);
  } finally { await db.close(); }
});

test("a heartbeat already reading a projection cannot resurrect it after revoke", async () => {
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const registry = await new ClusterCapabilityRegistry(db).open();
  try {
    const first = await registry.register(registrationInput());
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const register = registry.register.bind(registry);
    let started = false;
    registry.register = (async input => {
      started = true;
      await gate;
      return register(input);
    }) as typeof registry.register;

    const heartbeat = registry.heartbeat(first.projection.projectionId, first.authToken);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started).toBe(true);
    await registry.revoke(first.projection.projectionId);
    release();

    await expect(heartbeat).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_NOT_FOUND");
    expect((await registry.get(first.projection.projectionId))?.status).toBe("revoked");
  } finally { await db.close(); }
});

test("cluster capability registry fences one write lease and records event cursor", async () => {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const registry = await new ClusterCapabilityRegistry(db, clock).open();
  try {
    const registered = await registry.register(registrationInput());
    const one = await registry.acquireLease(registered.projection.projectionId, { holderId: "operator-a", kind: "agent" });
    await expect(registry.acquireLease(registered.projection.projectionId, { holderId: "operator-b", kind: "agent" })).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_LEASE_HELD");
    const renewed = await registry.renewLease(registered.projection.projectionId, { holderId: "operator-a", epoch: one.lease.epoch, token: one.token });
    expect(renewed).toMatchObject({ holderId: "operator-a", epoch: one.lease.epoch });
    await registry.releaseLease(registered.projection.projectionId, { holderId: "operator-a", epoch: one.lease.epoch, token: one.token });
    const events = await registry.listEvents({ projectionId: registered.projection.projectionId });
    expect(events.map(item => item.kind)).toEqual(["projection_registered", "lease_acquired", "lease_renewed", "lease_released"]);
    const page = await registry.listEvents({ projectionId: registered.projection.projectionId, after: events[0]!.id });
    expect(page.map(item => item.kind)).toEqual(["lease_acquired", "lease_renewed", "lease_released"]);
  } finally { await db.close(); }
});

test("cluster capability fixture API keeps relay credentials behind the protected listing", async () => {
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const registry = await new ClusterCapabilityRegistry(db).open();
  try {
    const created = await handleClusterCapabilityApi(new Request("http://localhost/api/v1/capabilities/register", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(registrationInput()),
    }), registry, true);
    expect(created.status).toBe(201);
    const publicList = await handleClusterCapabilityApi(new Request("http://localhost/api/v1/capabilities/projections?clusterId=cluster-a"), registry, true);
    expect(publicList.status).toBe(200);
    expect((await publicList.json()).projections[0]).not.toHaveProperty("token");
    const denied = await handleClusterCapabilityApi(new Request("http://localhost/api/v1/capabilities/relay-projections?clusterId=cluster-a"), registry, false);
    expect(denied.status).toBe(403);
  } finally { await db.close(); }
});

test("concurrent capability lease acquisition has one winner", async () => {
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const registry = await new ClusterCapabilityRegistry(db).open();
  try {
    const created = await registry.register(registrationInput());
    const results = await Promise.allSettled([
      registry.acquireLease(created.projection.projectionId, { holderId: "operator-a", kind: "agent" }),
      registry.acquireLease(created.projection.projectionId, { holderId: "operator-b", kind: "agent" }),
    ]);
    expect(results.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(item => item.status === "rejected")).toHaveLength(1);
    expect(results.find(item => item.status === "rejected")).toMatchObject({
      status: "rejected",
      reason: { code: "CLUSTER_CAPABILITY_LEASE_HELD" },
    });
  } finally { await db.close(); }
});






