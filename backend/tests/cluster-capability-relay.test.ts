import { expect, test } from "bun:test";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { FakeClock } from "../src/legacy/foundation";
import { Catalog } from "../src/capabilities/catalog";
import {
  ClusterCapabilityRegistry,
  clusterCapabilityProvider,
  handleClusterCapabilityApi,
  httpClusterCapabilityRelayClient,
  type ClusterCapabilityProjection,
  type ClusterCapabilityRelayClient,
  type ClusterCapabilityRelayRegistration,
} from "../src/capabilities/cluster";
import type { Provider, Source } from "../src/capabilities/common";

const lifecycleRef = "sha256:" + "a".repeat(64);
const catalogDigest = "sha256:" + "b".repeat(64);
const input = { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false };

function targetProvider(calls: { inspect: number; update: number }): Provider {
  return {
    actions: [
      {
        name: "inspect", description: "read", input, binding: { effect: "read" },
        invoke: async args => ({ inspected: args.value }),
      },
      {
        name: "update", description: "write", input, binding: { effect: "write" },
        invoke: async args => ({ updated: args.value, sequence: ++calls.update }),
      },
    ],
    resources: [{ uri: "memo://one", name: "one" }],
    prompts: [{ name: "summarize", description: "summary" }],
    readResource: async uri => ({ uri, text: "fixture" }),
    getPrompt: async (name, args) => ({ name, arguments: args }),
  };
}

async function fixture(protocol: "mcp" | "openapi" | "graphql") {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const calls = { inspect: 0, update: 0 };
  const provider = targetProvider(calls);
  const registry = await new ClusterCapabilityRegistry(db, clock, async () => provider).open();
  const registration = await registry.register({
    projectionId: `capability:${protocol}`,
    clusterId: "cluster-a", nodeId: "node-b", machineId: "machine.remote", runtimeId: "inside-1",
    sourceId: "remote", protocol, sourceRevision: "sha256:source-v1", sourceGeneration: "generation-1",
    catalogDigest, lifecycleRef, endpoint: "https://node.example.invalid/api/v1/capabilities/relay",
    surfaces: { actions: ["native", "cli"], resources: true, prompts: true },
  });
  const relayRegistration: ClusterCapabilityRelayRegistration = { ...registration.projection, endpoint: "https://node.example.invalid/api/v1/capabilities/relay", token: registration.authToken };
  const client: ClusterCapabilityRelayClient = {
    registration: relayRegistration,
    connectionEpoch: relayRegistration.connectionEpoch,
    leaseTtlMs: 1_000,
    relay: request => registry.relay({ ...request, authToken: registration.authToken }),
    acquireLease: async input => {
      const grant = await registry.acquireLease(registration.projection.projectionId, { holderId: input?.holderId ?? "operator-a", kind: "agent", ttlMs: input?.ttlMs });
      return { ...grant.lease, token: grant.token };
    },
    releaseLease: async lease => registry.releaseLease(registration.projection.projectionId, lease),
    renewLease: async (lease, ttlMs) => ({ ...(await registry.renewLease(registration.projection.projectionId, { ...lease, ttlMs })), token: lease.token }),
  };
  const projection: ClusterCapabilityProjection = registration.projection;
  const source: Source = {
    id: "remote", machine: "machine.remote", protocol,
    clusterProjection: {
      projectionId: projection.projectionId, clusterId: projection.clusterId, nodeId: projection.nodeId,
      runtimeId: projection.runtimeId, sourceRevision: projection.sourceRevision, sourceGeneration: projection.sourceGeneration,
      lifecycleRef: projection.lifecycleRef, machineId: projection.machineId, sourceId: projection.sourceId,
      catalogDigest: projection.catalogDigest, connectionEpoch: projection.connectionEpoch,
    },
    ...(protocol === "mcp" ? { surfaces: { resources: { surface: "cli" as const, allow: ["memo://one"] }, prompts: { surface: "cli" as const, allow: ["summarize"] } } } : {}),
    allow: {
      inspect: { effect: "read", surface: "cli" },
      update: { effect: "write", surface: "cli" },
    },
  };
  return { db, clock, registry, registration, client, source, calls };
}

async function runProtocol(protocol: "mcp" | "openapi" | "graphql") {
  const f = await fixture(protocol);
  try {
    const catalog = new Catalog([f.source], undefined, undefined, async () => f.client);
    await catalog.open();
    expect(catalog.list("cli").map(item => item.id)).toEqual(["remote.inspect", "remote.update"]);
    const inspectRevision = catalog.describe("remote.inspect", "cli").revision;
    const inspected = await catalog.invoke("remote.inspect", "cli", { value: "x" }, inspectRevision);
    expect(inspected).toEqual({ inspected: "x" });
    const resource = await catalog.readResource("memo://one");
    expect(resource).toMatchObject({ uri: "memo://one", text: "fixture" });
    await expect(catalog.getPrompt("summarize", { value: "x" })).resolves.toMatchObject({ name: "summarize" });
    const updateRevision = catalog.describe("remote.update", "cli").revision;
    await expect(catalog.invoke("remote.update", "cli", { value: "x" }, updateRevision, "request-1")).resolves.toMatchObject({ updated: "x", sequence: 1 });
    await expect(catalog.invoke("remote.update", "cli", { value: "x" }, updateRevision, "request-1")).resolves.toMatchObject({ updated: "x", sequence: 1 });
    expect(f.calls.update).toBe(1);
  } finally { await f.db.close(); }
}

test("cluster projection relays mcp through the unified Catalog", () => runProtocol("mcp"));
test("cluster projection relays openapi through the unified Catalog", () => runProtocol("openapi"));
test("cluster projection relays graphql through the unified Catalog", () => runProtocol("graphql"));

test("cluster relay fences catalog digest, connection epoch and write lease", async () => {
  const f = await fixture("mcp");
  try {
    const p = f.registration.projection;
    const base = {
      operation: "catalog" as const, projectionId: p.projectionId, clusterId: p.clusterId, nodeId: p.nodeId,
      machineId: p.machineId, runtimeId: p.runtimeId, sourceId: p.sourceId, sourceRevision: p.sourceRevision,
      sourceGeneration: p.sourceGeneration, catalogDigest: p.catalogDigest, lifecycleRef: p.lifecycleRef, connectionEpoch: p.connectionEpoch,
    };
    await expect(f.registry.relay({ ...base, catalogDigest: "sha256:" + "c".repeat(64), authToken: f.registration.authToken }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_PROJECTION_STALE");
    await expect(f.registry.relay({ ...base, connectionEpoch: p.connectionEpoch + 1, authToken: f.registration.authToken }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_PROJECTION_STALE");
    const catalog = await f.registry.relay({ ...base, authToken: f.registration.authToken });
    const revision = (catalog as any).actions.find((item: any) => item.name === "update").revision;
    await expect(f.registry.relay({ ...base, operation: "call", actionId: "update", surface: "cli", input: { value: "x" }, revision,
      requestId: "without-lease", authToken: f.registration.authToken })).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_LEASE_REQUIRED");
  } finally { await f.db.close(); }
});

test("node heartbeat loss expires capability projections and reconnect advances epoch", async () => {
  const f = await fixture("mcp");
  try {
    const before = f.registration.projection;
    await expect(f.registry.relay({
      operation: "catalog", projectionId: before.projectionId, clusterId: before.clusterId, nodeId: before.nodeId,
      machineId: before.machineId, runtimeId: before.runtimeId, sourceId: before.sourceId, sourceRevision: before.sourceRevision,
      sourceGeneration: before.sourceGeneration, catalogDigest: before.catalogDigest, lifecycleRef: before.lifecycleRef,
      connectionEpoch: before.connectionEpoch, authToken: f.registration.authToken,
    })).resolves.toBeDefined();
    await expect(f.registry.expireByNode(before.nodeId)).resolves.toMatchObject({ projections: 1 });
    await expect(f.registry.relay({
      operation: "catalog", projectionId: before.projectionId, clusterId: before.clusterId, nodeId: before.nodeId,
      machineId: before.machineId, runtimeId: before.runtimeId, sourceId: before.sourceId, sourceRevision: before.sourceRevision,
      sourceGeneration: before.sourceGeneration, catalogDigest: before.catalogDigest, lifecycleRef: before.lifecycleRef,
      connectionEpoch: before.connectionEpoch, authToken: f.registration.authToken,
    })).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_NOT_FOUND");
    const reconnected = await f.registry.register({
      projectionId: before.projectionId, clusterId: before.clusterId, nodeId: before.nodeId, machineId: before.machineId,
      runtimeId: before.runtimeId, sourceId: before.sourceId, protocol: before.protocol, sourceRevision: before.sourceRevision,
      sourceGeneration: before.sourceGeneration, catalogDigest: before.catalogDigest, lifecycleRef: before.lifecycleRef,
      endpoint: "https://node.example.invalid/api/v1/capabilities/relay", authToken: f.registration.authToken,
    });
    expect(reconnected.projection.connectionEpoch).toBe(before.connectionEpoch + 1);
  } finally { await f.db.close(); }
});

test("cluster relay renews a short write lease during a long target call", async () => {
  const f = await fixture("mcp");
  try {
    let renewals = 0;
    const client = f.client;
    const renew = client.renewLease!;
    client.renewLease = async (lease, ttlMs) => { renewals += 1; return renew(lease, ttlMs); };
    const catalog = new Catalog([f.source], undefined, undefined, async () => client);
    await catalog.open();
    const revision = catalog.describe("remote.update", "cli").revision;
    const originalInvoke = f.registry.relay.bind(f.registry);
    f.registry.relay = async request => {
      if (request.operation === "call") await new Promise(resolve => setTimeout(resolve, 1_400));
      return originalInvoke(request);
    };
    await expect(catalog.invoke("remote.update", "cli", { value: "slow" }, revision, "request-slow")).resolves.toMatchObject({ updated: "slow" });
    expect(renewals).toBeGreaterThan(0);
    await catalog.close();
  } finally { await f.db.close(); }
});

test("HTTP cluster relay covers catalog, lease lifecycle and stale or revoked fencing", async () => {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const calls = { inspect: 0, update: 0 };
  const provider = targetProvider(calls);
  const registry = await new ClusterCapabilityRegistry(db, clock, async () => provider).open();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: request => handleClusterCapabilityApi(request, registry, false),
  });
  try {
    const endpoint = `http://127.0.0.1:${server.port}/api/v1/capabilities/relay`;
    const created = await registry.register({
      projectionId: "capability:http",
      clusterId: "cluster-a", nodeId: "node-b", machineId: "machine.remote", runtimeId: "inside-1",
      sourceId: "remote", protocol: "mcp", sourceRevision: "sha256:source-v1", sourceGeneration: "generation-1",
      catalogDigest, lifecycleRef, endpoint, surfaces: { actions: ["native", "cli"], resources: true, prompts: true },
    });
    const client = httpClusterCapabilityRelayClient({ ...created.projection, endpoint, token: created.authToken });
    const catalog = await client.relay({
      operation: "catalog", projectionId: created.projection.projectionId, clusterId: created.projection.clusterId,
      nodeId: created.projection.nodeId, machineId: created.projection.machineId, runtimeId: created.projection.runtimeId,
      sourceId: created.projection.sourceId, sourceRevision: created.projection.sourceRevision,
      sourceGeneration: created.projection.sourceGeneration, catalogDigest: created.projection.catalogDigest,
      lifecycleRef: created.projection.lifecycleRef, connectionEpoch: created.projection.connectionEpoch,
    }) as { actions: Array<{ name: string; revision?: string }> };
    expect(catalog.actions.map(action => action.name)).toEqual(["inspect", "update"]);

    const lease = await client.acquireLease!({ holderId: "http-agent", ttlMs: 5_000 });
    expect(lease).toMatchObject({ holderId: "http-agent", epoch: 1 });
    const renewed = await client.renewLease!(lease, 5_000);
    expect(renewed).toMatchObject({ holderId: "http-agent", epoch: lease.epoch });
    await client.releaseLease!(renewed);
    await expect(client.renewLease!(renewed, 5_000)).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_LEASE_STALE" });

    await registry.heartbeat(created.projection.projectionId, created.authToken, { sourceGeneration: "generation-2" });
    await expect(client.relay({
      operation: "catalog", projectionId: created.projection.projectionId, clusterId: created.projection.clusterId,
      nodeId: created.projection.nodeId, machineId: created.projection.machineId, runtimeId: created.projection.runtimeId,
      sourceId: created.projection.sourceId, sourceRevision: created.projection.sourceRevision,
      sourceGeneration: created.projection.sourceGeneration, catalogDigest: created.projection.catalogDigest,
      lifecycleRef: created.projection.lifecycleRef, connectionEpoch: created.projection.connectionEpoch,
    })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_PROJECTION_STALE" });

    await registry.revoke(created.projection.projectionId);
    await expect(client.acquireLease!({ holderId: "http-agent" })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_NOT_FOUND" });
  } finally {
    server.stop(true);
    await db.close();
  }
});
