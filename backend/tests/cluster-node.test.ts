import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicClusterNodeRecord, readClusterNodeConfig, ClusterNodeIdentity, withClusterNodeDefaults } from "../src/cluster-node";

test("cluster node config resolves identity, state root and peers", () => {
  const env = { MAO_CLUSTER_ID: "prod", MAO_NODE_ID: "node-a", MAO_STATE_ROOT: join(tmpdir(), "mao-node-config"), MAO_LISTEN_HOST: "0.0.0.0", MAO_LISTEN_PORT: "9123", MAO_CLUSTER_PEERS_JSON: JSON.stringify([{ endpoint: "https://node-b.example/crossdesk/devices/relay-projections", token: "0123456789abcdef", clusterId: "prod" }]) };
  const config = readClusterNodeConfig(env);
  expect(config).toMatchObject({ clusterId: "prod", nodeId: "node-a", hostname: "0.0.0.0", port: 9123, peers: [{ clusterId: "prod" }] });
});

test("cluster node identity persists lifecycle and defaults project projections", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-node-identity-"));
  try {
    const env = { MAO_CLUSTER_ID: "cluster-a", MAO_NODE_ID: "node-a", FACTORY_ROOT: root };
    const config = readClusterNodeConfig(env);
    const identity = new ClusterNodeIdentity(config);
    expect(identity.record).toMatchObject({ status: "ready", clusterId: "cluster-a", nodeId: "node-a" });
    identity.heartbeat();
    expect(JSON.parse(readFileSync(identity.path, "utf8"))).toMatchObject({ status: "ready" });
    identity.stop();
    expect(identity.record.status).toBe("stopped");
    expect(withClusterNodeDefaults({ env, port: 0 })).toMatchObject({ root, port: 0, hostname: "127.0.0.1", desktopProjectionClusterId: "cluster-a" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("public cluster node projection removes local paths and peer credentials", () => {
  const config = readClusterNodeConfig({
    MAO_CLUSTER_ID: "prod",
    MAO_NODE_ID: "node-a",
    MAO_STATE_ROOT: join(tmpdir(), "mao-node-public"),
    MAO_LISTEN_HOST: "0.0.0.0",
    MAO_LISTEN_PORT: "9123",
    MAO_CLUSTER_PEERS_JSON: JSON.stringify([{ endpoint: "https://node-b.example", token: "0123456789abcdef", clusterId: "prod" }]),
  });
  const record = { ...config, status: "ready" as const, startedAt: "2026-12-27T00:00:00.000Z", heartbeatAt: "2026-12-27T00:00:01.000Z", generation: "generation-1" };
  expect(publicClusterNodeRecord(record)).toEqual({
    clusterId: "prod", nodeId: "node-a", hostname: "0.0.0.0", port: 9123, listen: "0.0.0.0:9123",
    status: "ready", startedAt: record.startedAt, heartbeatAt: record.heartbeatAt, generation: "generation-1",
  });
  expect(JSON.stringify(publicClusterNodeRecord(record))).not.toContain("0123456789abcdef");
  expect(JSON.stringify(publicClusterNodeRecord(record))).not.toContain(config.stateRoot);
});
