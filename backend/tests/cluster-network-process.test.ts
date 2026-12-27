import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crossDeskProjectionSource } from "../src/crossdesk-device-source";
import { DesktopSharingHub } from "../src/desktop-sharing";
import { httpClusterCapabilityRelayClient, type ClusterCapabilityRelayRegistration } from "../src/capabilities/cluster";

type Child = { process: ReturnType<typeof Bun.spawn>; info: any };
async function start(root: string, nodeId: string): Promise<Child> {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "cluster-network-process.fixture.ts"), "serve"], {
    cwd: process.cwd(), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, MAO_CLUSTER_FIXTURE_ROOT: root, MAO_CLUSTER_FIXTURE_NODE: nodeId, MAO_CLUSTER_FIXTURE_CLUSTER: "cluster-network" },
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });
  const reader = child.stdout!.getReader();
  const read = reader.read();
  const timeout = new Promise<{ done: true; value: Uint8Array }>(resolve => setTimeout(() => resolve({ done: true, value: new Uint8Array() }), 10_000));
  const next = await Promise.race([read, timeout]);
  reader.releaseLock();
  if (!next.done && next.value?.length) {
    const line = new TextDecoder().decode(next.value).split(/\r?\n/).find(item => item.trim());
    if (line) return { process: child, info: JSON.parse(line) };
  }
  const error = child.stderr ? await new Response(child.stderr).text() : "";
  child.kill();
  throw new Error(`cluster fixture did not start: ${error}`);
}

async function stop(child: Child) {
  child.process.kill();
  await child.process.exited;
}

test("real Bun MAO processes share CrossDesk desktops and fenced MCP capabilities over HTTP", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-network-cluster-"));
  let first: Child | undefined, second: Child | undefined;
  try {
    first = await start(join(root, "node-a"), "node-a");
    second = await start(join(root, "node-b"), "node-b");
    const peer = crossDeskProjectionSource({
      clusterId: "cluster-network",
      endpoint: `${second.info.endpoint}/api/v1/crossdesk/devices/relay-projections`,
      token: second.info.relayToken,
    });
    const projections = await peer();
    expect(projections).toHaveLength(1);
    expect(projections[0]).toMatchObject({ nodeId: "node-b", machineId: "machine.node-b", platform: "linux" });
    const hub = new DesktopSharingHub();
    const result = hub.syncRemotes(projections);
    expect(result.added).toHaveLength(1);
    const target = hub.list()[0]!.desktop;
    await target.enable();
    const tab = target.tab()!;
    const bound = await target.frame();
    expect(bound).toMatchObject({ generation: "node-b", width: 2, height: 1 });
    const takeover = await target.claim(tab.accountId, tab.id, async () => true);
    expect(target.controlStatus()).toBe("human");
    await target.input(tab.accountId, tab.id, takeover.token, { type: "text", text: "network" } as any, async () => true);
    await target.finishControl(tab.accountId, tab.id, takeover.token, "handback", async () => true);
    expect(target.controlStatus()).toBe("free");

    const registration = second.info.capability as ClusterCapabilityRelayRegistration;
    const client = httpClusterCapabilityRelayClient(registration);
    const catalog = await client.relay({
      operation: "catalog", projectionId: registration.projectionId, clusterId: registration.clusterId, nodeId: registration.nodeId,
      machineId: registration.machineId, runtimeId: registration.runtimeId, sourceId: registration.sourceId,
      sourceRevision: registration.sourceRevision, sourceGeneration: registration.sourceGeneration, catalogDigest: registration.catalogDigest,
      lifecycleRef: registration.lifecycleRef, connectionEpoch: registration.connectionEpoch,
    }) as any;
    expect(catalog.actions.map((item: any) => item.name)).toEqual(["inspect", "update"]);
    const revision = catalog.actions.find((item: any) => item.name === "update").revision;
    const lease = await client.acquireLease!({ holderId: "network-agent", ttlMs: 5_000 });
    await expect(client.relay({
      operation: "call", projectionId: registration.projectionId, clusterId: registration.clusterId, nodeId: registration.nodeId,
      machineId: registration.machineId, runtimeId: registration.runtimeId, sourceId: registration.sourceId,
      sourceRevision: registration.sourceRevision, sourceGeneration: registration.sourceGeneration, catalogDigest: registration.catalogDigest,
      lifecycleRef: registration.lifecycleRef, connectionEpoch: registration.connectionEpoch, actionId: "update", surface: "cli",
      input: { value: "cluster" }, revision, requestId: "network-request-1", lease,
    })).resolves.toMatchObject({ nodeId: "node-b", updated: "cluster" });
    const stale = await fetch(`${registration.endpoint}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${registration.token}` }, body: JSON.stringify({ operation: "catalog", projectionId: registration.projectionId, clusterId: registration.clusterId, nodeId: registration.nodeId, machineId: registration.machineId, runtimeId: registration.runtimeId, sourceId: registration.sourceId, sourceRevision: registration.sourceRevision, sourceGeneration: "stale-generation", catalogDigest: registration.catalogDigest, lifecycleRef: registration.lifecycleRef, connectionEpoch: registration.connectionEpoch }) });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "CLUSTER_CAPABILITY_PROJECTION_STALE" });
    await client.releaseLease!(lease);

    // A real node loss must retire the network projection instead of leaving a
    // watched desktop or capability relay apparently healthy.
    await stop(second);
    second = undefined;
    await expect(peer()).rejects.toThrow();
    await expect(target.frame()).rejects.toThrow();
    expect(target.tab()).toBeUndefined();
  } finally {
    if (first) await stop(first);
    if (second) await stop(second);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});




