import { startServer } from "../src/server";
import { startAsyncServer } from "../src/async-server";
import type { DesktopControl } from "../src/crossdesk-local";
import { join } from "node:path";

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
    checkHumanControl: (_account, _current, value) => { if (value !== token) throw new Error("stale human lease"); },
    claim: async (_account, _current, current) => { if (!await current()) throw new Error("inactive"); token = `human-${nodeId}`; mode = "paused"; changed(); return { token }; },
    renew: (_account, _current, value) => { if (value !== token) throw new Error("stale human lease"); },
    finishControl: async (_account, _current, value, kind, current) => { if (value !== token) throw new Error("stale human lease"); token = undefined; if (kind === "handback" && (!current || await current())) mode = "watch"; changed(); },
    input: async (_account, _current, value, input, current) => { if (value !== token || !await current()) throw new Error("stale human lease"); return input; },
    enable: async () => { mode = "watch"; changed(); }, disable: async () => { mode = "off"; changed(); },
  };
}

const common = { storageRoot: root, dbPath: join(root, "factory.db"), legacyPath: join(root, "factory.db"), dispatchWork: false, port: Number(process.env.MAO_CLUSTER_SERVER_PORT ?? 0), hostname: "127.0.0.1" } as const;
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
devices.upsertDesktopProjectionSelf(deviceId, authToken, { nodeId, machineId: `machine.${nodeId}`, surfaceId: `desktop.${nodeId}`, title: nodeId, platform: "linux", endpoint: `${endpoint}/api/v1/browser/desktop/relay`, token: relayToken });
console.log(JSON.stringify({ ready: true, nodeId, clusterId, endpoint, deviceId, authToken, relayToken, mode }));
const stop = async () => { await app.shutdown(); };
const processEvents = process as unknown as { on(event: string, listener: () => void): void };
processEvents.on("SIGTERM", () => { void stop().finally(() => process.exit(0)); });
processEvents.on("SIGINT", () => { void stop().finally(() => process.exit(0)); });




