import { startServer } from "../src/server";
import { startAsyncServer } from "../src/async-server";
import type { DesktopControl } from "../src/crossdesk-local";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Provider } from "../src/capabilities/common";

const root = process.env.MAO_CLUSTER_SERVER_ROOT;
const nodeId = process.env.MAO_CLUSTER_SERVER_NODE ?? "server-node";
const clusterId = process.env.MAO_CLUSTER_SERVER_CLUSTER ?? "server-cluster";
const mode = process.env.MAO_CLUSTER_SERVER_MODE ?? "sync";
if (!root) throw new Error("MAO_CLUSTER_SERVER_ROOT is required");
const relayToken = process.env.MAO_CLUSTER_SERVER_RELAY_TOKEN ?? `relay-${nodeId}-token`;
const deviceToken = process.env.MAO_CLUSTER_SERVER_DEVICE_TOKEN;
const deviceIdEnv = process.env.MAO_CLUSTER_SERVER_DEVICE_ID;

function desktopControl(id: string): DesktopControl {
  let mode: "watch" | "paused" | "off" = "watch";
  let token: string | undefined;
  let changed = () => {};
  const tab = { accountId: "::mao-desktop", id, title: nodeId, url: "", desktop: true as const };
  return {
    onChange(callback) { changed = callback; }, status: () => mode,
    tab: () => mode === "off" ? undefined : tab, tabs: () => mode === "off" ? [] : [tab],
    matches: (account, current) => account === tab.accountId && current === tab.id,
    controlStatus: () => token ? "human" : "free",
    frame: async () => ({ width: 2, height: 1, frame: 1, pixels: new Uint8Array([1, 2, 3, 0, 4, 5, 6, 0]), generation: id }),
    currentFrame: () => 1,
    checkHumanControl: (_account, _current, value) => { if (value !== token) throw new Error("stale human lease"); },
    claim: async (_account, _current, current) => { if (!await current()) throw new Error("inactive"); token = `human-${nodeId}`; mode = "paused"; changed(); return { token }; },
    renew: (_account, _current, value) => { if (value !== token) throw new Error("stale human lease"); },
    finishControl: async (_account, _current, value, kind, current) => { if (value !== token) throw new Error("stale human lease"); token = undefined; if (kind === "handback" && (!current || await current())) mode = "watch"; changed(); },
    input: async (_account, _current, value, input, current) => { if (value !== token || !await current()) throw new Error("stale human lease"); return input; },
    enable: async () => { mode = "watch"; changed(); }, disable: async () => { mode = "off"; changed(); },
  };
}

const input = { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } as const;
const provider: Provider = {
  actions: [
    { name: "inspect", description: `inspect ${nodeId}`, input, binding: { effect: "read" }, invoke: async (args: Record<string, unknown>) => ({ nodeId, value: args.value }) },
    { name: "update", description: `update ${nodeId}`, input, binding: { effect: "write" }, invoke: async (args: Record<string, unknown>) => ({ nodeId, updated: args.value }) },
  ],
};
const common = { storageRoot: root, dbPath: join(root, "factory.db"), legacyPath: join(root, "factory.db"), dispatchWork: false, port: Number(process.env.MAO_CLUSTER_SERVER_PORT ?? 0), hostname: "127.0.0.1",
  clusterCapabilityTargetResolver: async () => provider,
} as const;
const app = mode === "async" ? await startAsyncServer({ ...common, env: { ...process.env, MAO_ASYNC_SQL: "1" } }) : startServer(common);
const devices = "app" in app ? app.app.crossdeskDevices : app.crossdeskDevices;
const desktopHub = "app" in app ? app.app.desktop : app.desktop;
const existing = deviceIdEnv && deviceToken ? devices.get(deviceIdEnv) : undefined;
let deviceId: string;
let authToken: string;
if (existing?.status === "active" && deviceToken) {
  deviceId = existing.deviceId; authToken = deviceToken; devices.heartbeat(deviceId, authToken);
} else {
  const invite = devices.issue({ clusterId, expiresAt: new Date(Date.now() + 3600000).toISOString() });
  const registration = devices.register(invite.token, { platform: "linux", arch: "x64" });
  deviceId = registration.device.deviceId; authToken = registration.authToken;
}
desktopHub.add({ id: deviceId, deviceId, nodeId, machineId: `machine.${nodeId}`, surfaceId: `desktop.${nodeId}`, title: nodeId, platform: "linux", desktop: desktopControl(nodeId) });
const endpoint = `http://127.0.0.1:${app.server.port}`;
// Register the process in its own production membership registry so this
// fixture exercises the same node lifecycle as a real MAO worker.
const membershipHeaders = { authorization: "Bearer admin-token", "content-type": "application/json" };
if (process.env.MAO_CLUSTER_SERVER_SELF_REGISTER === "1") {
  const membershipList = await fetch(`${endpoint}/api/v1/cluster/nodes?clusterId=${encodeURIComponent(clusterId)}`, { headers: { authorization: "Bearer admin-token" } });
  const existingMembership = membershipList.ok ? ((await membershipList.json()) as { nodes?: Array<{ nodeId: string; status: string }> }).nodes?.find(item => item.nodeId === nodeId) : undefined;
  if (!existingMembership || existingMembership.status === "revoked") {
  const membershipInvite = await fetch(`${endpoint}/api/v1/cluster/nodes/invite`, { method: "POST", headers: membershipHeaders,
    body: JSON.stringify({ clusterId, expiresAt: new Date(Date.now() + 3600000).toISOString(), allowedNodeId: nodeId }) });
  if (!membershipInvite.ok) throw new Error(`cluster node invite failed: ${membershipInvite.status} ${await membershipInvite.text()}`);
  const membershipInviteValue = await membershipInvite.json() as { token: string };
  const membershipRegistration = await fetch(`${endpoint}/api/v1/cluster/nodes/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ inviteToken: membershipInviteValue.token, nodeId, endpoint, ...(existingMembership?.status === "revoked" ? { incarnation: 2 } : {}) }) });
  if (!membershipRegistration.ok) throw new Error(`cluster node registration failed: ${membershipRegistration.status} ${await membershipRegistration.text()}`);
  }
}
devices.upsertDesktopProjectionSelf(deviceId, authToken, { nodeId, machineId: `machine.${nodeId}`, surfaceId: `desktop.${nodeId}`, title: nodeId, platform: "linux", endpoint: `${endpoint}/api/v1/browser/desktop/relay`, token: relayToken });
const capabilityResponse = await fetch(`${endpoint}/api/v1/capabilities/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
  projectionId: `capability:${nodeId}`, clusterId, nodeId, machineId: `machine.${nodeId}`, runtimeId: `runtime.${nodeId}`, sourceId: `source.${nodeId}`, protocol: "mcp",
  sourceRevision: "sha256:" + createHash("sha256").update(nodeId).digest("hex"), sourceGeneration: "generation-1", catalogDigest: "sha256:" + "b".repeat(64), lifecycleRef: "sha256:" + "c".repeat(64),
  endpoint: `${endpoint}/api/v1/capabilities/relay`, surfaces: { actions: ["native", "cli"], resources: false, prompts: false },
}) });
if (!capabilityResponse.ok) throw new Error(`capability registration failed: ${capabilityResponse.status} ${await capabilityResponse.text()}`);
const capability = await capabilityResponse.json();
console.log(JSON.stringify({ ready: true, nodeId, clusterId, endpoint, deviceId, authToken, relayToken, mode, capability: {
  ...capability.projection, endpoint: `${endpoint}/api/v1/capabilities/relay`, token: capability.authToken,
} }));
const stop = async () => { await app.shutdown(); };
const processEvents = process as unknown as { on(event: string, listener: () => void): void };
processEvents.on("SIGTERM", () => { void stop().finally(() => process.exit(0)); });
processEvents.on("SIGINT", () => { void stop().finally(() => process.exit(0)); });




