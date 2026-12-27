import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crossDeskProjectionSource, crossDeskProjectionSources } from "../src/crossdesk-device-source";
import { DesktopSharingHub } from "../src/desktop-sharing";

type Child = { process: ReturnType<typeof Bun.spawn>; info: any };
async function start(root: string, nodeId: string, prior?: any, mode = "sync"): Promise<Child> {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "cluster-network-server.fixture.ts")], {
    cwd: process.cwd(), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, MAO_CLUSTER_ADMIN_TOKEN: "admin-token", MAO_CLUSTER_SERVER_ROOT: root, MAO_CLUSTER_SERVER_NODE: nodeId, MAO_CLUSTER_SERVER_CLUSTER: "server-cluster", MAO_CLUSTER_SERVER_MODE: mode,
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

test("startServer persists CrossDesk projection and lease across restart", { timeout: 60_000 }, async () => {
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

test("startAsyncServer exposes the same durable CrossDesk node entry", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-async-server-cluster-")); let child: Child | undefined;
  try {
    child = await start(root, "node-async", undefined, "async");
    const response = await fetch(`${child.info.endpoint}/readyz`);
    expect(response.ok).toBe(true);
    const peer = crossDeskProjectionSource({ clusterId: child.info.clusterId, endpoint: `${child.info.endpoint}/api/v1/crossdesk/devices/relay-projections`, token: child.info.relayToken });
    expect(await peer()).toHaveLength(1);
  } finally { if (child) await stop(child); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }
});

test("projection source keeps healthy peer and clears after total outage", { timeout: 45_000 }, async () => {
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

test("real server membership routes register heartbeat list and revoke a second MAO node", { timeout: 60_000 }, async () => {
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

