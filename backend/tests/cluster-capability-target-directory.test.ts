import { expect, test } from "bun:test";
import { ClusterCapabilityTargetDirectory } from "../src/capabilities/cluster-target-directory";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClusterCapabilityProjection } from "../src/capabilities/cluster";
import type { Provider } from "../src/capabilities/common";

const projection = (overrides: Partial<ClusterCapabilityProjection> = {}): ClusterCapabilityProjection => ({
  projectionId: "capability:remote",
  clusterId: "cluster-a",
  nodeId: "node-b",
  machineId: "machine-remote",
  runtimeId: "runtime-1",
  sourceId: "source-remote",
  protocol: "mcp",
  sourceRevision: "source-revision-1",
  sourceGeneration: "source-generation-1",
  catalogDigest: "sha256:" + "a".repeat(64),
  lifecycleRef: "sha256:" + "b".repeat(64),
  surfaces: { actions: ["native", "cli"], resources: true, prompts: true },
  status: "active",
  lastSeen: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  connectionEpoch: 1,
  ...overrides,
});

const provider = (closed: string[] = [], name = "provider"): Provider => ({
  actions: [{ name, description: name, input: { type: "object" }, invoke: async () => ({ name }) }],
  close: async () => { closed.push(name); },
});

test("target directory fails closed for an unregistered projection", async () => {
  const directory = new ClusterCapabilityTargetDirectory();
  await expect(directory.resolve(projection(), "catalog")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_UNAVAILABLE" });
});

test("target directory rejects revoked and expired registrations", async () => {
  const directory = new ClusterCapabilityTargetDirectory();
  await expect(directory.register({ projection: projection({ status: "revoked" }), provider: provider() }))
    .rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_INVALID" });
  await expect(directory.register({ projection: projection({ status: "expired" }), provider: provider() }))
    .rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_INVALID" });
});

test("target directory requires an exact machine/runtime/source identity", async () => {
  const directory = new ClusterCapabilityTargetDirectory();
  await directory.register({ projection: projection(), provider: provider() });
  const fields: Array<keyof ClusterCapabilityProjection> = [
    "machineId", "runtimeId", "sourceId", "sourceRevision", "sourceGeneration", "lifecycleRef", "catalogDigest", "connectionEpoch",
  ];
  for (const field of fields) {
    const value = field === "connectionEpoch" ? 2 : `${String(projection()[field])}-changed`;
    await expect(directory.resolve(projection({ [field]: value } as Partial<ClusterCapabilityProjection>), "catalog"))
      .rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_STALE" });
  }
});

test("target directory snapshots projection metadata until an explicit replace", async () => {
  const directory = new ClusterCapabilityTargetDirectory();
  const registered = projection();
  await directory.register({ projection: registered, provider: provider() });
  registered.sourceGeneration = "mutated-outside-directory";
  await expect(directory.resolve(projection({ sourceGeneration: "mutated-outside-directory" }), "catalog"))
    .rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_STALE" });
  await expect(directory.resolve(projection(), "catalog")).resolves.toBeDefined();
});

test("target directory fails closed when the runtime is not ready", async () => {
  const directory = new ClusterCapabilityTargetDirectory();
  await directory.register({ projection: projection(), provider: provider(), isReady: () => false });
  await expect(directory.resolve(projection(), "call")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_LIFECYCLE_UNAVAILABLE" });

  const throwing = new ClusterCapabilityTargetDirectory();
  await throwing.register({ projection: projection(), provider: provider(), isReady: () => { throw new Error("runtime stopped"); } });
  await expect(throwing.resolve(projection(), "call")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_LIFECYCLE_UNAVAILABLE" });
});

test("replace fences the old projection before closing its provider", async () => {
  const closed: string[] = [];
  const directory = new ClusterCapabilityTargetDirectory();
  const first = projection();
  const second = projection({ sourceGeneration: "source-generation-2", connectionEpoch: 2 });
  await directory.register({ projection: first, provider: provider(closed, "first") });
  await directory.replace({ projection: second, provider: provider(closed, "second") });
  expect(closed).toEqual(["first"]);
  await expect(directory.resolve(first, "catalog")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_STALE" });
  await expect(directory.resolve(second, "catalog")).resolves.toMatchObject({ actions: [{ name: "second" }] });
});

test("an in-flight readiness probe cannot return a revoked or replaced provider", async () => {
  let release!: (ready: boolean) => void;
  const pending = new Promise<boolean>(resolve => { release = resolve; });
  const directory = new ClusterCapabilityTargetDirectory();
  const first = projection();
  const second = projection({ sourceGeneration: "source-generation-2", connectionEpoch: 2 });
  await directory.register({ projection: first, provider: provider(), isReady: () => pending });
  const resolving = directory.resolve(first, "catalog");
  await directory.replace({ projection: second, provider: provider() });
  release(true);
  await expect(resolving).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_STALE" });
});

test("revoke removes the target and closes its provider", async () => {
  const closed: string[] = [];
  const directory = new ClusterCapabilityTargetDirectory();
  const current = projection();
  await directory.register({ projection: current, provider: provider(closed, "revoked") });
  await expect(directory.revoke(projection({ machineId: "machine-other" }))).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_STALE" });
  expect(directory.has(current.projectionId)).toBe(true);
  await expect(directory.revoke(current)).resolves.toBe(true);
  expect(closed).toEqual(["revoked"]);
  expect(directory.has(current.projectionId)).toBe(false);
  await expect(directory.resolve(current, "catalog")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_UNAVAILABLE" });
  await expect(directory.revoke(current.projectionId)).resolves.toBe(false);
});

test("close shuts down every provider and permanently fences the directory", async () => {
  const closed: string[] = [];
  const directory = new ClusterCapabilityTargetDirectory();
  const first = projection({ projectionId: "capability:first" });
  const second = projection({ projectionId: "capability:second" });
  await directory.register({ projection: first, provider: provider(closed, "first") });
  await directory.register({ projection: second, provider: provider(closed, "second") });
  const close = directory.close();
  await expect(directory.close()).resolves.toBeUndefined();
  await close;
  expect(closed.sort()).toEqual(["first", "second"]);
  expect(directory.has(first.projectionId)).toBe(false);
  await expect(directory.resolve(first, "catalog")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_DIRECTORY_CLOSED" });
  await expect(directory.register({ projection: first, provider: provider() })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_DIRECTORY_CLOSED" });
});

test("sync server shutdown closes its target directory", async () => {
  const closed: string[] = [];
  const directory = new ClusterCapabilityTargetDirectory();
  const current = projection();
  await directory.register({ projection: current, provider: provider(closed, "sync") });
  const app = createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false, clusterCapabilityTargetDirectory: directory });
  await app.shutdown();
  expect(closed).toEqual(["sync"]);
  await expect(directory.resolve(current, "catalog")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_DIRECTORY_CLOSED" });
});

test("async server shutdown closes its target directory", async () => {
  const closed: string[] = [];
  const directory = new ClusterCapabilityTargetDirectory();
  const current = projection();
  await directory.register({ projection: current, provider: provider(closed, "async") });
  const root = mkdtempSync(join(tmpdir(), "mao-target-directory-"));
  const app = createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" }, clusterCapabilityTargetDirectory: directory });
  await app.shutdown();
  expect(closed).toEqual(["async"]);
  await expect(directory.resolve(current, "catalog")).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_TARGET_DIRECTORY_CLOSED" });
});

