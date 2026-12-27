import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { ClusterNodeRegistry } from "../src/cluster-node-registry";

function fixture() { const dir = mkdtempSync(join(tmpdir(), "mao-cluster-node-")); const registry = new ClusterNodeRegistry(join(dir, "nodes.sqlite")); return { dir, registry }; }

test("cluster node registry protects invite registration, heartbeat and reconnect", () => {
  const { dir, registry } = fixture();
  try {
    const invite = registry.issue({ clusterId: "cluster-a", expiresAt: new Date(Date.now() + 60_000).toISOString(), allowedNodeId: "node-a" });
    const first = registry.register(invite.token, { nodeId: "node-a", endpoint: "http://127.0.0.1:4101", metadata: { zone: "a" } });
    expect(first.node.status).toBe("active");
    expect(() => registry.register(invite.token, { nodeId: "node-a", endpoint: "http://127.0.0.1:4101" })).toThrow("已过期或已消费");
    const heartbeat = registry.heartbeat("node-a", first.authToken);
    expect(heartbeat.status).toBe("active");
    const rotated = registry.rotateCredential("node-a", first.authToken);
    expect(() => registry.heartbeat("node-a", first.authToken)).toThrow("节点凭据无效");
    expect(registry.heartbeat("node-a", rotated.authToken).incarnation).toBe(1);
    registry.revoke("node-a", "operator-request");
    expect(registry.get("node-a")?.status).toBe("revoked");
    const reconnectInvite = registry.issue({ clusterId: "cluster-a", expiresAt: new Date(Date.now() + 60_000).toISOString(), allowedNodeId: "node-a" });
    const reconnected = registry.register(reconnectInvite.token, { nodeId: "node-a", endpoint: "http://127.0.0.1:4102" });
    expect(reconnected.node.status).toBe("active");
    expect(reconnected.node.incarnation).toBe(2);
  } finally { registry.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("cluster node registry marks heartbeat timeout suspect and rejects stale or split-brain projection claims", () => {
  const { dir, registry } = fixture();
  try {
    const expires = new Date(Date.now() + 60_000).toISOString();
    const a = registry.register(registry.issue({ clusterId: "cluster-a", expiresAt: expires, allowedNodeId: "node-a" }).token, { nodeId: "node-a", endpoint: "http://127.0.0.1:4101" });
    const b = registry.register(registry.issue({ clusterId: "cluster-a", expiresAt: expires, allowedNodeId: "node-b" }).token, { nodeId: "node-b", endpoint: "http://127.0.0.1:4102" });
    const claim = registry.claimProjection({ clusterId: "cluster-a", machineId: "machine-a", surfaceId: "desktop", nodeId: "node-a", incarnation: a.node.incarnation });
    expect(claim.nodeId).toBe("node-a");
    expect(() => registry.claimProjection({ clusterId: "cluster-a", machineId: "machine-a", surfaceId: "desktop", nodeId: "node-b", incarnation: b.node.incarnation })).toThrow("投影已由其他节点");
    expect(() => registry.claimProjection({ clusterId: "cluster-a", machineId: "machine-b", surfaceId: "desktop", nodeId: "node-a", incarnation: 99 })).toThrow("节点不可");
    registry.sweep(new Date(Date.now() + 31_000).toISOString());
    expect(registry.get("node-a")?.status).toBe("suspect");
    expect(registry.heartbeat("node-a", a.authToken).status).toBe("active");
    registry.releaseProjection({ ...claim });
    expect(registry.events("cluster-a").map(event => event.kind)).toContain("projection_rejected");
  } finally { registry.close(); rmSync(dir, { recursive: true, force: true }); }
});
