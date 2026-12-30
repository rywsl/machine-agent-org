import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { CrossDeskDeviceRegistry } from "../src/crossdesk-device-registry";
import { DesktopSharingHub } from "../src/desktop-sharing";
import { ClusterCapabilityRegistry, handleClusterCapabilityApi } from "../src/capabilities/cluster";
import type { Provider } from "../src/capabilities/common";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";

const role = process.argv[2] ?? "serve";
if (role !== "serve") throw new Error("expected serve");
const root = process.env.MAO_CLUSTER_FIXTURE_ROOT;
const nodeId = process.env.MAO_CLUSTER_FIXTURE_NODE ?? "node-a";
const clusterId = process.env.MAO_CLUSTER_FIXTURE_CLUSTER ?? "cluster-fixture";
const machineId = process.env.MAO_CLUSTER_FIXTURE_MACHINE ?? `machine.${nodeId}`;
const relayToken = process.env.MAO_CLUSTER_FIXTURE_RELAY_TOKEN ?? `relay-${nodeId}-token`;
const capabilityId = process.env.MAO_CLUSTER_FIXTURE_CAPABILITY_ID ?? `capability:${nodeId}`;
if (!root) throw new Error("MAO_CLUSTER_FIXTURE_ROOT is required");
mkdirSync(root, { recursive: true });

function desktopControl(id: string) {
  let mode: "watch" | "paused" | "off" = "watch";
  let token: string | undefined;
  let frame = 0;
  let changed = () => {};
  const tab = { accountId: "::mao-desktop", id, title: nodeId, url: "", desktop: true as const };
  return {
    onChange(callback: () => void) { changed = callback; },
    status: () => mode === "off" ? "off" : mode,
    tab: () => mode === "off" ? undefined : tab,
    tabs: () => mode === "off" ? [] : [tab],
    matches: (account: string, current: string) => account === tab.accountId && current === tab.id,
    controlStatus: () => token ? "human" : "free",
    frame: async () => ({ width: 2, height: 1, frame: frame || 1, pixels: new Uint8Array([1, 2, 3, 0, 4, 5, 6, 0]), generation: id }),
    currentFrame: () => frame || 1,
    checkHumanControl: (_account: string, _current: string, value: string) => { if (value !== token) throw new Error("stale human lease"); },
    claim: async (_account: string, _current: string, current: () => Promise<boolean>) => { if (!await current()) throw new Error("inactive"); token = `human-${nodeId}`; mode = "paused"; changed(); return { token }; },
    renew: (_account: string, _current: string, value: string) => { if (value !== token) throw new Error("stale human lease"); },
    finishControl: async (_account: string, _current: string, value: string, kind: string, current: () => Promise<boolean>) => { if (value !== token) throw new Error("stale human lease"); token = undefined; if (kind === "handback" && await current()) mode = "watch"; changed(); },
    input: async (_account: string, _current: string, value: string, input: unknown, current: () => Promise<boolean>) => { if (value !== token || !await current()) throw new Error("stale human lease"); return input; },
    enable: async () => { mode = "watch"; changed(); },
    disable: async () => { mode = "off"; changed(); },
  };
}

const deviceDb = `${root}/crossdesk.sqlite`;
const devices = new CrossDeskDeviceRegistry(deviceDb);
const deviceRegistration = devices.register(devices.issue({ clusterId, expiresAt: new Date(Date.now() + 3600000).toISOString() }).token, { platform: "linux", arch: "x64" });
const hub = new DesktopSharingHub({ registry: devices });
const desktop = desktopControl(nodeId);
hub.add({ id: deviceRegistration.device.deviceId, deviceId: deviceRegistration.device.deviceId, nodeId, machineId, surfaceId: `desktop.${nodeId}`, title: nodeId, platform: "linux", desktop });
const stateDb = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: `sqlite://${root}/capabilities.sqlite` }));
const input = { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false };
const provider: Provider = {
  actions: [
    { name: "inspect", description: `inspect ${nodeId}`, input, binding: { effect: "read" }, invoke: async (args: Record<string, unknown>) => ({ nodeId, value: args.value }) },
    { name: "update", description: `update ${nodeId}`, input, binding: { effect: "write" }, invoke: async (args: Record<string, unknown>) => ({ nodeId, updated: args.value }) },
  ],
};
const capability = await new ClusterCapabilityRegistry(stateDb, undefined, async () => provider).open();
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
  const url = new URL(request.url);
  const auth = request.headers.get("authorization");
  if (url.pathname === "/api/v1/crossdesk/devices/relay-projections" && request.method === "GET") {
    if (auth !== `Bearer ${relayToken}`) return Response.json({ code: "AUTH_REQUIRED" }, { status: 401 });
    return Response.json({ projections: devices.listDesktopRelayRegistrations(url.searchParams.get("clusterId") ?? undefined) });
  }
  if (url.pathname === "/api/v1/browser/desktop/relay" && request.method === "POST") {
    if (auth !== `Bearer ${relayToken}`) return Response.json({ code: "AUTH_REQUIRED" }, { status: 401 });
    try { return Response.json(await hub.relay(await request.json())); } catch (error) { return Response.json({ code: "DESKTOP_RELAY_FAILED", message: error instanceof Error ? error.message : String(error) }, { status: 409 }); }
  }
  if (url.pathname.startsWith("/api/v1/capabilities/")) {
    const admin = auth === `Bearer ${relayToken}`;
    return handleClusterCapabilityApi(request, capability, admin);
  }
  return Response.json({ code: "NOT_FOUND" }, { status: 404 });
} });
const endpoint = `http://127.0.0.1:${server.port}`;
devices.upsertDesktopProjection(deviceRegistration.device.deviceId, { nodeId, machineId, surfaceId: `desktop.${nodeId}`, title: nodeId, platform: "linux", endpoint: `${endpoint}/api/v1/browser/desktop/relay`, token: relayToken });
const published = await capability.register({ projectionId: capabilityId, clusterId, nodeId, machineId, runtimeId: `runtime.${nodeId}`, sourceId: `source.${nodeId}`, protocol: "mcp", sourceRevision: "sha256:" + createHash("sha256").update(nodeId).digest("hex"), sourceGeneration: "generation-1", catalogDigest: "sha256:" + "b".repeat(64), lifecycleRef: "sha256:" + "c".repeat(64), endpoint: `${endpoint}/api/v1/capabilities/relay`, surfaces: { actions: ["native", "cli"], resources: false, prompts: false } });
console.log(JSON.stringify({ ready: true, nodeId, clusterId, endpoint, relayToken, capability: { ...published.projection, endpoint: `${endpoint}/api/v1/capabilities/relay`, token: published.authToken } }));
const shutdown = async () => { await server.stop(true); await stateDb.close(); devices.close(); };
const processEvents = process as unknown as { on(event: string, listener: () => void): void };
processEvents.on("SIGTERM", () => { void shutdown().finally(() => process.exit(0)); });
processEvents.on("SIGINT", () => { void shutdown().finally(() => process.exit(0)); });








