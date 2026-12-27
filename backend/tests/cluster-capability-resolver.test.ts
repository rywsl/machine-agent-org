import { expect, test } from "bun:test";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { FakeClock } from "../src/legacy/foundation";
import { Catalog } from "../src/capabilities/catalog";
import { ClusterCapabilityRegistry } from "../src/capabilities/cluster";
import { inProcessClusterCapabilityRelayClient, registryBackedClusterCapabilityResolver, guardedClusterCapabilityTargetResolver } from "../src/capabilities/cluster-resolver";
import { clusterCapabilityProvider } from "../src/capabilities/cluster";
import type { Provider } from "../src/capabilities/common";

const lifecycleRef = "sha256:" + "b".repeat(64);
const digest = "sha256:" + "c".repeat(64);
const base = {
  projectionId: "capability:remote",
  clusterId: "cluster-a",
  nodeId: "node-b",
  machineId: "machine-remote",
  runtimeId: "inside-7",
  sourceId: "remote",
  protocol: "mcp" as const,
  sourceRevision: "sha256:source-v1",
  sourceGeneration: "inside-generation-3",
  catalogDigest: digest,
  lifecycleRef,
  endpoint: "https://node.example.invalid/api/v1/capabilities/relay",
  surfaces: { actions: ["native", "cli"] as Array<"native" | "cli">, resources: true, prompts: true },
};

async function db() {
  return AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
}

test("registry-backed resolver traverses a local two-node relay for tools, resources and prompts", async () => {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const targetDb = await db();
  const sourceDb = await db();
  let ready = true;
  const provider: Provider = {
    actions: [
      { name: "inspect", description: "Inspect", input: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
        binding: { effect: "read" }, invoke: async input => ({ id: input.id, state: "ready" }) },
      { name: "mutate", description: "Mutate", input: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
        binding: { effect: "write" }, invoke: async (input, requestId) => ({ id: input.id, requestId }) },
    ],
    resources: [{ uri: "memo://remote", name: "remote memo" }],
    prompts: [{ name: "summarize", description: "Summarize" }],
    readResource: async uri => ({ uri, text: "hello" }),
    getPrompt: async (name, input) => ({ name, input }),
  };
  const target = await new ClusterCapabilityRegistry(targetDb, clock, guardedClusterCapabilityTargetResolver(
    () => provider,
    () => ready,
  )).open();
  const source = await new ClusterCapabilityRegistry(sourceDb, clock).open();
  try {
    const published = await target.register(base);
    await source.register({ ...base, authToken: published.authToken });
    const resolver = registryBackedClusterCapabilityResolver(source, {
      clientFactory: registration => inProcessClusterCapabilityRelayClient(target, registration),
    });
    const projection = { projectionId: base.projectionId, clusterId: base.clusterId, nodeId: base.nodeId, machineId: base.machineId,
      runtimeId: base.runtimeId, sourceRevision: base.sourceRevision, sourceGeneration: base.sourceGeneration, lifecycleRef,
      sourceId: base.sourceId, catalogDigest: base.catalogDigest, connectionEpoch: 1 };
    const catalog = await new Catalog([{
      id: "remote", machine: "machine-remote", protocol: "mcp", clusterProjection: projection,
      allow: { inspect: { effect: "read", surface: "cli" }, mutate: { effect: "write", surface: "cli" } },
      surfaces: { resources: { surface: "cli", allow: ["memo://remote"] }, prompts: { surface: "cli", allow: ["summarize"] } },
    }], undefined, undefined, resolver).open();
    try {
      expect(catalog.list("cli").map(item => item.id)).toEqual(["remote.inspect", "remote.mutate"]);
      const inspect = catalog.describe("remote.inspect", "cli");
      expect(await catalog.invoke(inspect.id, "cli", { id: "A" }, inspect.revision)).toEqual({ id: "A", state: "ready" });
      const mutate = catalog.describe("remote.mutate", "cli");
      await expect(catalog.invoke(mutate.id, "cli", { id: "B" }, mutate.revision, "request-B")).resolves.toMatchObject({ id: "B", requestId: "request-B" });
      expect(await catalog.readResource("memo://remote")).toEqual({ uri: "memo://remote", text: "hello" });
      expect(await catalog.getPrompt("summarize", { text: "hello" })).toEqual({ name: "summarize", input: { text: "hello" } });
      ready = false;
      await expect(catalog.reopen()).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_LIFECYCLE_UNAVAILABLE" });
    } finally { await catalog.close(); }
  } finally {
    await sourceDb.close();
    await targetDb.close();
  }
});

test("registry-backed resolver fails closed on stale and revoked projections", async () => {
  const targetDb = await db();
  const sourceDb = await db();
  const target = await new ClusterCapabilityRegistry(targetDb).open();
  const source = await new ClusterCapabilityRegistry(sourceDb).open();
  try {
    const published = await target.register(base);
    await source.register({ ...base, authToken: published.authToken });
    const resolver = registryBackedClusterCapabilityResolver(source, { clientFactory: registration => inProcessClusterCapabilityRelayClient(target, registration) });
    const projection = { projectionId: base.projectionId, clusterId: base.clusterId, nodeId: base.nodeId, runtimeId: base.runtimeId,
      sourceRevision: base.sourceRevision, sourceGeneration: base.sourceGeneration, lifecycleRef };
    await expect(resolver(projection)).resolves.toBeDefined();
    await expect(resolver({ ...projection, machineId: "machine-other" })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_PROJECTION_UNAVAILABLE" });
    await source.heartbeat(base.projectionId, published.authToken, { sourceGeneration: "inside-generation-4" });
    await expect(resolver(projection)).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_PROJECTION_UNAVAILABLE" });
    await source.revoke(base.projectionId);
    await expect(resolver(projection)).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_PROJECTION_UNAVAILABLE" });
  } finally {
    await sourceDb.close();
    await targetDb.close();
  }
});

test("resolver rejects a relay client whose protected registration does not match the source", async () => {
  const sourceDb = await db();
  const targetDb = await db();
  const source = await new ClusterCapabilityRegistry(sourceDb).open();
  const target = await new ClusterCapabilityRegistry(targetDb).open();
  try {
    const published = await target.register(base);
    const registration = { ...published.projection, endpoint: base.endpoint, token: published.authToken };
    const resolver = registryBackedClusterCapabilityResolver(source, {
      clientFactory: () => ({
        registration: { ...registration, machineId: "machine-other" },
        connectionEpoch: registration.connectionEpoch,
        relay: async () => ({ catalogDigest: digest, actions: [], resources: [], prompts: [] }),
      }),
    });
    await source.register(base);
    const projection = { projectionId: base.projectionId, clusterId: base.clusterId, nodeId: base.nodeId, runtimeId: base.runtimeId,
      sourceRevision: base.sourceRevision, sourceGeneration: base.sourceGeneration, lifecycleRef, machineId: base.machineId };
    await expect(clusterCapabilityProvider({ id: "remote", machine: base.machineId, protocol: "mcp", clusterProjection: projection, allow: {} }, resolver))
      .rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_RESOLVER_METADATA_MISMATCH" });
  } finally {
    await sourceDb.close();
    await targetDb.close();
  }
});
