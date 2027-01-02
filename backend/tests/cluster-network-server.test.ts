import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crossDeskProjectionSource, crossDeskProjectionSources } from "../src/crossdesk-device-source";
import { DesktopSharingHub } from "../src/desktop-sharing";
import { httpClusterCapabilityRelayClient, type ClusterCapabilityRelayRegistration } from "../src/capabilities/cluster";

type Child = { process: ReturnType<typeof Bun.spawn>; info: any };
async function start(root: string, nodeId: string, prior?: any, mode = "sync", selfRegister = false): Promise<Child> {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "cluster-network-server.fixture.ts")], {
    cwd: process.cwd(), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, MAO_CLUSTER_ADMIN_TOKEN: "admin-token", MAO_STATE_ROOT: root, MAO_NODE_ID: nodeId, MAO_CLUSTER_ID: "server-cluster", MAO_CLUSTER_SERVER_ROOT: root, MAO_CLUSTER_SERVER_NODE: nodeId, MAO_CLUSTER_SERVER_CLUSTER: "server-cluster", MAO_CLUSTER_SERVER_MODE: mode,
      ...(selfRegister ? { MAO_CLUSTER_SERVER_SELF_REGISTER: "1" } : {}),
      ...(prior ? { MAO_CLUSTER_SERVER_DEVICE_ID: prior.deviceId, MAO_CLUSTER_SERVER_DEVICE_TOKEN: prior.authToken, MAO_CLUSTER_SERVER_RELAY_TOKEN: prior.relayToken, MAO_CLUSTER_SERVER_PORT: String(new URL(prior.endpoint).port) } : {}) },
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });
  const reader = child.stdout!.getReader();
  const next = await Promise.race([reader.read(), new Promise<{ done: true; value: Uint8Array }>(resolve => setTimeout(() => resolve({ done: true, value: new Uint8Array() }), 20_000))]);
  reader.releaseLock();
  if (!next.done && next.value?.length) {
    const line = new TextDecoder().decode(next.value).split(/\r?\n/).find(item => item.trim());
    if (line) return { process: child, info: JSON.parse(line) };
  }
  const error = child.stderr ? await new Response(child.stderr).text() : ""; child.kill();
  throw new Error(`server fixture did not start: ${error}`);
}
async function stop(child: Child) { child.process.kill(); await child.process.exited; }

test("startServer persists CrossDesk projection and lease across restart", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-server-cluster-"));
  let first: Child | undefined, second: Child | undefined;
  try {
    first = await start(root, "node-a");
    const firstInfo = first.info;
    const peer = crossDeskProjectionSource({ clusterId: firstInfo.clusterId, endpoint: `${firstInfo.endpoint}/api/v1/crossdesk/devices/relay-projections`, token: firstInfo.relayToken });
    const listed = await peer();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ nodeId: "node-a", machineId: "machine.node-a" });
    const projection = listed[0]!;
    const leaseResponse = await fetch(`${firstInfo.endpoint}/api/v1/crossdesk/devices/lease/acquire`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceId: firstInfo.deviceId, authToken: firstInfo.authToken, machineId: projection.machineId, surfaceId: projection.surfaceId, holderId: "network-agent", kind: "agent", ttlMs: 5000 }) });
    expect(leaseResponse.status).toBe(201);
    const leaseBody = await leaseResponse.json();
    expect(leaseBody.lease).toMatchObject({ holderId: "network-agent", epoch: 1 });
    const hub = new DesktopSharingHub();
    hub.syncRemotes(listed);
    const target = hub.list()[0]!.desktop;
    await target.enable();
    expect(await target.frame()).toMatchObject({ generation: "node-a" });
    await stop(first); first = undefined;
    second = await start(root, "node-a", firstInfo);
    const listedAfter = await crossDeskProjectionSource({ clusterId: second.info.clusterId, endpoint: `${second.info.endpoint}/api/v1/crossdesk/devices/relay-projections`, token: second.info.relayToken })();
    expect(listedAfter).toHaveLength(1);
    expect(listedAfter[0]).toMatchObject({ deviceId: firstInfo.deviceId, nodeId: "node-a" });
    const renewed = await fetch(`${second.info.endpoint}/api/v1/crossdesk/devices/lease/renew`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceId: second.info.deviceId, authToken: second.info.authToken, machineId: projection.machineId, surfaceId: projection.surfaceId, holderId: "network-agent", epoch: leaseBody.lease.epoch, leaseToken: leaseBody.token, ttlMs: 5000 }) });
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toMatchObject({ holderId: "network-agent", epoch: 1 });
  } finally { if (first) await stop(first); if (second) await stop(second); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("startAsyncServer exposes the same durable CrossDesk node entry", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-async-server-cluster-")); let child: Child | undefined;
  try {
    child = await start(root, "node-async", undefined, "async");
    const response = await fetch(`${child.info.endpoint}/readyz`);
    expect(response.ok).toBe(true);
    const peer = crossDeskProjectionSource({ clusterId: child.info.clusterId, endpoint: `${child.info.endpoint}/api/v1/crossdesk/devices/relay-projections`, token: child.info.relayToken });
    expect(await peer()).toHaveLength(1);
  } finally { if (child) await stop(child); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("projection source keeps healthy peer and clears after total outage", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-server-cluster-peers-")); let first: Child | undefined, second: Child | undefined;
  try {
    first = await start(join(root, "a"), "node-a");
    second = await start(join(root, "b"), "node-b");
    const peers = [
      { clusterId: "server-cluster", endpoint: `${first.info.endpoint}/api/v1/crossdesk/devices/relay-projections`, token: first.info.relayToken },
      { clusterId: "server-cluster", endpoint: `${second.info.endpoint}/api/v1/crossdesk/devices/relay-projections`, token: second.info.relayToken },
    ] as const;
    const source = crossDeskProjectionSources(peers);
    expect(await source()).toHaveLength(2);
    await stop(first); first = undefined;
    expect(await source()).toHaveLength(2);
    await stop(second); second = undefined;
    await expect(source()).rejects.toThrow();
  } finally { if (first) await stop(first); if (second) await stop(second); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("real server membership routes register heartbeat list and revoke a second MAO node", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-server-membership-")); let first: Child | undefined, second: Child | undefined;
  try {
    first = await start(join(root, "a"), "node-a");
    second = await start(join(root, "b"), "node-b");
    const headers = { authorization: "Bearer admin-token", "content-type": "application/json" };
    const inviteResponse = await fetch(`${first.info.endpoint}/api/v1/cluster/nodes/invite`, { method: "POST", headers, body: JSON.stringify({ clusterId: "server-cluster", expiresAt: new Date(Date.now() + 60_000).toISOString(), allowedNodeId: "node-b" }) });
    expect(inviteResponse.status).toBe(201);
    const invite = await inviteResponse.json() as { token: string };
    const registerResponse = await fetch(`${first.info.endpoint}/api/v1/cluster/nodes/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ inviteToken: invite.token, nodeId: "node-b", endpoint: second.info.endpoint }) });
    expect(registerResponse.status).toBe(201);
    const registration = await registerResponse.json() as { authToken: string; node: { status: string } };
    expect(registration.node.status).toBe("active");
    const heartbeat = await fetch(`${first.info.endpoint}/api/v1/cluster/nodes/heartbeat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nodeId: "node-b", authToken: registration.authToken }) });
    expect(heartbeat.status).toBe(200);
    const listed = await fetch(`${first.info.endpoint}/api/v1/cluster/nodes?clusterId=server-cluster`, { headers: { authorization: "Bearer admin-token" } });
    expect((await listed.json()).nodes.some((node: any) => node.nodeId === "node-b" && node.status === "active")).toBe(true);
    const revoked = await fetch(`${first.info.endpoint}/api/v1/cluster/nodes/revoke`, { method: "POST", headers, body: JSON.stringify({ nodeId: "node-b", reason: "acceptance" }) });
    expect(revoked.status).toBe(200);
    const after = await fetch(`${first.info.endpoint}/api/v1/cluster/nodes?clusterId=server-cluster`, { headers: { authorization: "Bearer admin-token" } });
    expect((await after.json()).nodes.some((node: any) => node.nodeId === "node-b" && node.status === "revoked")).toBe(true);
  } finally { if (first) await stop(first); if (second) await stop(second); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("production node revoke fails closed for its desktop and capability projections", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-server-node-revoke-")); let child: Child | undefined;
  try {
    child = await start(root, "node-revoke", undefined, "sync", true);
    const headers = { authorization: "Bearer admin-token", "content-type": "application/json" };
    const beforeDesktop = await fetch(`${child.info.endpoint}/api/v1/crossdesk/devices/relay-projections?clusterId=${child.info.clusterId}`, {
      headers: { authorization: `Bearer ${child.info.relayToken}` },
    });
    expect((await beforeDesktop.json()).projections).toHaveLength(1);
    const revoked = await fetch(`${child.info.endpoint}/api/v1/cluster/nodes/revoke`, { method: "POST", headers,
      body: JSON.stringify({ nodeId: "node-revoke", reason: "acceptance" }) });
    expect(revoked.status).toBe(200);
    const afterDesktop = await fetch(`${child.info.endpoint}/api/v1/crossdesk/devices/relay-projections?clusterId=${child.info.clusterId}`, {
      headers: { authorization: `Bearer ${child.info.relayToken}` },
    });
    expect((await afterDesktop.json()).projections).toHaveLength(0);
    const capability = child.info.capability as ClusterCapabilityRelayRegistration;
    const response = await fetch(capability.endpoint, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${capability.token}` },
      body: JSON.stringify({ operation: "catalog", projectionId: capability.projectionId, clusterId: capability.clusterId, nodeId: capability.nodeId,
        machineId: capability.machineId, runtimeId: capability.runtimeId, sourceId: capability.sourceId, sourceRevision: capability.sourceRevision,
        sourceGeneration: capability.sourceGeneration, catalogDigest: capability.catalogDigest, lifecycleRef: capability.lifecycleRef,
        connectionEpoch: capability.connectionEpoch }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "CLUSTER_CAPABILITY_NOT_FOUND" });
  } finally { if (child) await stop(child); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("production MAO processes expose fenced capability relay over HTTP", { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-server-capability-network-")); let first: Child | undefined, second: Child | undefined;
  try {
    first = await start(join(root, "a"), "node-a");
    second = await start(join(root, "b"), "node-b");
    const registration = second.info.capability as ClusterCapabilityRelayRegistration;
    const client = httpClusterCapabilityRelayClient(registration);
    const catalog = await client.relay({
      operation: "catalog", projectionId: registration.projectionId, clusterId: registration.clusterId, nodeId: registration.nodeId,
      machineId: registration.machineId, runtimeId: registration.runtimeId, sourceId: registration.sourceId,
      sourceRevision: registration.sourceRevision, sourceGeneration: registration.sourceGeneration, catalogDigest: registration.catalogDigest,
      lifecycleRef: registration.lifecycleRef, connectionEpoch: registration.connectionEpoch,
    }) as { actions: Array<{ name: string; revision?: string }> };
    expect(catalog.actions.map(item => item.name)).toEqual(["inspect", "update"]);
    const update = catalog.actions.find(item => item.name === "update")!;
    const lease = await client.acquireLease!({ holderId: "network-agent", ttlMs: 5_000 });
    const result = await client.relay({
      operation: "call", projectionId: registration.projectionId, clusterId: registration.clusterId, nodeId: registration.nodeId,
      machineId: registration.machineId, runtimeId: registration.runtimeId, sourceId: registration.sourceId,
      sourceRevision: registration.sourceRevision, sourceGeneration: registration.sourceGeneration, catalogDigest: registration.catalogDigest,
      lifecycleRef: registration.lifecycleRef, connectionEpoch: registration.connectionEpoch, actionId: "update", surface: "cli",
      input: { value: "network" }, revision: update.revision, requestId: "network-server-request-1", lease,
    });
    expect(result).toEqual({ nodeId: "node-b", updated: "network" });
    const stale = await fetch(`${registration.endpoint}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${registration.token}` }, body: JSON.stringify({
      operation: "catalog", projectionId: registration.projectionId, clusterId: registration.clusterId, nodeId: registration.nodeId,
      machineId: registration.machineId, runtimeId: registration.runtimeId, sourceId: registration.sourceId,
      sourceRevision: registration.sourceRevision, sourceGeneration: "stale-generation", catalogDigest: registration.catalogDigest,
      lifecycleRef: registration.lifecycleRef, connectionEpoch: registration.connectionEpoch,
    }) });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "CLUSTER_CAPABILITY_PROJECTION_STALE" });
    await client.releaseLease!(lease);
    await stop(second); second = undefined;
    await expect(client.relay({
      operation: "catalog", projectionId: registration.projectionId, clusterId: registration.clusterId, nodeId: registration.nodeId,
      machineId: registration.machineId, runtimeId: registration.runtimeId, sourceId: registration.sourceId,
      sourceRevision: registration.sourceRevision, sourceGeneration: registration.sourceGeneration, catalogDigest: registration.catalogDigest,
      lifecycleRef: registration.lifecycleRef, connectionEpoch: registration.connectionEpoch,
    })).rejects.toThrow();
  } finally { if (first) await stop(first); if (second) await stop(second); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

