import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { FakeClock } from "../src/legacy/foundation";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { Catalog } from "../src/capabilities/catalog";
import {
  ClusterCapabilityRegistry,
  clusterCapabilityProvider,
  handleClusterCapabilityApi,
  httpClusterCapabilityRelayClient,
  type ClusterCapabilityProjection,
  type ClusterCapabilityRelayClient,
  type ClusterCapabilityRelayRegistration,
} from "../src/capabilities/cluster";
import type { Provider, Source } from "../src/capabilities/common";

const lifecycleRef = "sha256:" + "a".repeat(64);
const catalogDigest = "sha256:" + "b".repeat(64);
const input = { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false };

function targetProvider(calls: { inspect: number; update: number; failUpdate?: boolean; updateGate?: Promise<void> }): Provider {
  return {
    actions: [
      {
        name: "inspect", description: "read", input, binding: { effect: "read" },
        invoke: async args => ({ inspected: args.value }),
      },
      {
        name: "update", description: "write", input, binding: { effect: "write" },
        invoke: async args => {
          if (calls.updateGate) await calls.updateGate;
          if (calls.failUpdate) throw new Error("remote transport lost");
          return { updated: args.value, sequence: ++calls.update };
        },
      },
    ],
    resources: [{ uri: "memo://one", name: "one" }],
    prompts: [{ name: "summarize", description: "summary" }],
    readResource: async uri => ({ uri, text: "fixture" }),
    getPrompt: async (name, args) => ({ name, arguments: args }),
  };
}

async function fixture(protocol: "mcp" | "openapi" | "graphql") {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const calls: { inspect: number; update: number; failUpdate?: boolean; updateGate?: Promise<void> } = { inspect: 0, update: 0 };
  const provider = targetProvider(calls);
  const registry = await new ClusterCapabilityRegistry(db, clock, async () => provider).open();
  const registration = await registry.register({
    projectionId: `capability:${protocol}`,
    clusterId: "cluster-a", nodeId: "node-b", machineId: "machine.remote", runtimeId: "inside-1",
    sourceId: "remote", protocol, sourceRevision: "sha256:source-v1", sourceGeneration: "generation-1",
    catalogDigest, lifecycleRef, endpoint: "https://node.example.invalid/api/v1/capabilities/relay",
    surfaces: { actions: ["native", "cli"], resources: true, prompts: true },
  });
  const relayRegistration: ClusterCapabilityRelayRegistration = { ...registration.projection, endpoint: "https://node.example.invalid/api/v1/capabilities/relay", token: registration.authToken };
  const client: ClusterCapabilityRelayClient = {
    registration: relayRegistration,
    connectionEpoch: relayRegistration.connectionEpoch,
    leaseTtlMs: 1_000,
    relay: request => registry.relay({ ...request, authToken: registration.authToken }),
    acquireLease: async input => {
      const grant = await registry.acquireLease(registration.projection.projectionId, { holderId: input?.holderId ?? "operator-a", kind: "agent", ttlMs: input?.ttlMs });
      return { ...grant.lease, token: grant.token };
    },
    releaseLease: async lease => registry.releaseLease(registration.projection.projectionId, lease),
    renewLease: async (lease, ttlMs) => ({ ...(await registry.renewLease(registration.projection.projectionId, { ...lease, ttlMs })), token: lease.token }),
  };
  const projection: ClusterCapabilityProjection = registration.projection;
  const source: Source = {
    id: "remote", machine: "machine.remote", protocol,
    clusterProjection: {
      projectionId: projection.projectionId, clusterId: projection.clusterId, nodeId: projection.nodeId,
      runtimeId: projection.runtimeId, sourceRevision: projection.sourceRevision, sourceGeneration: projection.sourceGeneration,
      lifecycleRef: projection.lifecycleRef, machineId: projection.machineId, sourceId: projection.sourceId,
      catalogDigest: projection.catalogDigest, connectionEpoch: projection.connectionEpoch,
    },
    ...(protocol === "mcp" ? { surfaces: { resources: { surface: "cli" as const, allow: ["memo://one"] }, prompts: { surface: "cli" as const, allow: ["summarize"] } } } : {}),
    allow: {
      inspect: { effect: "read", surface: "cli" },
      update: { effect: "write", surface: "cli" },
    },
  };
  return { db, clock, registry, registration, client, source, calls };
}

async function runProtocol(protocol: "mcp" | "openapi" | "graphql") {
  const f = await fixture(protocol);
  try {
    const catalog = new Catalog([f.source], undefined, undefined, async () => f.client);
    await catalog.open();
    expect(catalog.list("cli").map(item => item.id)).toEqual(["remote.inspect", "remote.update"]);
    const inspectRevision = catalog.describe("remote.inspect", "cli").revision;
    const inspected = await catalog.invoke("remote.inspect", "cli", { value: "x" }, inspectRevision);
    expect(inspected).toEqual({ inspected: "x" });
    const resource = await catalog.readResource("memo://one");
    expect(resource).toMatchObject({ uri: "memo://one", text: "fixture" });
    await expect(catalog.getPrompt("summarize", { value: "x" })).resolves.toMatchObject({ name: "summarize" });
    const updateRevision = catalog.describe("remote.update", "cli").revision;
    await expect(catalog.invoke("remote.update", "cli", { value: "x" }, updateRevision, "request-1")).resolves.toMatchObject({ updated: "x", sequence: 1 });
    await expect(catalog.invoke("remote.update", "cli", { value: "x" }, updateRevision, "request-1")).resolves.toMatchObject({ updated: "x", sequence: 1 });
    expect(f.calls.update).toBe(1);
  } finally { await f.db.close(); }
}

const sha256 = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const valueDigest = (value: unknown) => digestBytes(canonicalBytes(value));

test("cluster projection relays mcp through the unified Catalog", () => runProtocol("mcp"));
test("cluster projection relays openapi through the unified Catalog", () => runProtocol("openapi"));
test("cluster projection relays graphql through the unified Catalog", () => runProtocol("graphql"));

test("cluster relay fences catalog digest, connection epoch and write lease", async () => {
  const f = await fixture("mcp");
  try {
    const p = f.registration.projection;
    const base = {
      operation: "catalog" as const, projectionId: p.projectionId, clusterId: p.clusterId, nodeId: p.nodeId,
      machineId: p.machineId, runtimeId: p.runtimeId, sourceId: p.sourceId, sourceRevision: p.sourceRevision,
      sourceGeneration: p.sourceGeneration, catalogDigest: p.catalogDigest, lifecycleRef: p.lifecycleRef, connectionEpoch: p.connectionEpoch,
    };
    await expect(f.registry.relay({ ...base, catalogDigest: "sha256:" + "c".repeat(64), authToken: f.registration.authToken }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_PROJECTION_STALE");
    await expect(f.registry.relay({ ...base, connectionEpoch: p.connectionEpoch + 1, authToken: f.registration.authToken }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_PROJECTION_STALE");
    const catalog = await f.registry.relay({ ...base, authToken: f.registration.authToken });
    const revision = (catalog as any).actions.find((item: any) => item.name === "update").revision;
    await expect(f.registry.relay({ ...base, operation: "call", actionId: "update", surface: "cli", input: { value: "x" }, revision,
      requestId: "without-lease", authToken: f.registration.authToken })).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_LEASE_REQUIRED");
  } finally { await f.db.close(); }
});

test("cluster unknown writes reconcile with bound evidence and replay a durable receipt", async () => {
  const f = await fixture("mcp");
  try {
    const projection = f.registration.projection;
    const catalog = await f.registry.relay({ operation: "catalog", ...projection, authToken: f.registration.authToken }) as any;
    const revision = catalog.actions.find((item: any) => item.name === "update").revision;
    const lease = await f.registry.acquireLease(projection.projectionId, { holderId: "operator-a", kind: "agent", ttlMs: 5_000 });
    f.calls.failUpdate = true;
    const requestId = "unknown-reconcile-1";
    const relay = { operation: "call" as const, ...projection, authToken: f.registration.authToken, actionId: "update", surface: "cli" as const,
      input: { value: "x" }, revision, requestId, lease: { ...lease.lease, token: lease.token } };
    await expect(f.registry.relay(relay)).rejects.toThrow("remote transport lost");
    const inputDigest = sha256(JSON.stringify({ actionId: "update", input: { value: "x" } }));
    const result = { updated: "x", sequence: 7 };
    const receipt = await f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input: { value: "x" },
      reconciliationId: "reconcile-unknown-1", reconcilerId: "foreman-1", state: "returned", result,
      evidence: { sourceId: projection.sourceId, machineId: projection.machineId, actionId: "update", inputDigest,
        sourceGeneration: projection.sourceGeneration, connectionEpoch: projection.connectionEpoch, resultDigest: valueDigest(result), observedAt: "2026-12-27T00:00:02.000Z" } });
    expect(receipt).toMatchObject({ requestId, state: "returned", reconciled: true, reconciliationId: "reconcile-unknown-1", leaseEpoch: lease.lease.epoch, leaseHolderId: lease.lease.holderId });
    expect((await f.registry.listEvents({ projectionId: projection.projectionId })).find(event => event.kind === "relay_reconciled")).toMatchObject({
      requestId, actionId: "update", reconciliationId: "reconcile-unknown-1", evidenceDigest: receipt.evidenceDigest,
    });
    expect((await f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input: { value: "x" },
      reconciliationId: "reconcile-unknown-1", reconcilerId: "foreman-1", state: "returned", result,
      evidence: { sourceId: projection.sourceId, machineId: projection.machineId, actionId: "update", inputDigest,
        sourceGeneration: projection.sourceGeneration, connectionEpoch: projection.connectionEpoch, resultDigest: valueDigest(result), observedAt: "2026-12-27T00:00:02.000Z" } }))).toEqual(receipt);
    expect(await f.registry.relay(relay)).toEqual(result);
    await f.registry.releaseLease(projection.projectionId, { holderId: lease.lease.holderId, epoch: lease.lease.epoch, token: lease.token });
    await expect(f.registry.relay(relay)).resolves.toEqual(result);
    await expect(f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input: { value: "x" },
      reconciliationId: "reconcile-unknown-1", reconcilerId: "foreman-1", state: "returned", result: { updated: "different" },
      evidence: { sourceId: projection.sourceId, machineId: projection.machineId, actionId: "update", inputDigest,
        sourceGeneration: projection.sourceGeneration, connectionEpoch: projection.connectionEpoch, resultDigest: valueDigest({ updated: "different" }) } }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_RECONCILIATION_CONFLICT");
  } finally { await f.db.close(); }
});

test("cluster reconciliation rejects mismatched evidence and closes failed writes", async () => {
  const f = await fixture("mcp");
  try {
    const projection = f.registration.projection;
    const catalog = await f.registry.relay({ operation: "catalog", ...projection, authToken: f.registration.authToken }) as any;
    const revision = catalog.actions.find((item: any) => item.name === "update").revision;
    const lease = await f.registry.acquireLease(projection.projectionId, { holderId: "operator-a", kind: "agent", ttlMs: 5_000 });
    f.calls.failUpdate = true;
    const requestId = "unknown-reconcile-failed";
    const relay = { operation: "call" as const, ...projection, authToken: f.registration.authToken, actionId: "update", surface: "cli" as const,
      input: { value: "offline" }, revision, requestId, lease: { ...lease.lease, token: lease.token } };
    await expect(f.registry.relay(relay)).rejects.toThrow("remote transport lost");
    const inputDigest = sha256(JSON.stringify({ actionId: "update", input: { value: "offline" } }));
    const evidence = { sourceId: projection.sourceId, machineId: projection.machineId, actionId: "update", inputDigest,
      sourceGeneration: projection.sourceGeneration, connectionEpoch: projection.connectionEpoch, resultDigest: sha256(JSON.stringify({ errorCode: "SOURCE_OFFLINE" })) };
    await expect(f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input: { value: "offline" },
      reconciliationId: "reconcile-failed-1", reconcilerId: "foreman-1", state: "failed", errorCode: "SOURCE_OFFLINE", evidence })).resolves.toMatchObject({ state: "failed", errorCode: "SOURCE_OFFLINE" });
    await expect(f.registry.relay(relay)).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_OPERATION_FAILED");
    await f.registry.releaseLease(projection.projectionId, { holderId: lease.lease.holderId, epoch: lease.lease.epoch, token: lease.token });
    await expect(f.registry.relay(relay)).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_OPERATION_FAILED");
    await expect(f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input: { value: "offline" },
      reconciliationId: "reconcile-failed-1", reconcilerId: "foreman-1", state: "failed", errorCode: "SOURCE_OFFLINE", evidence })).resolves.toMatchObject({ state: "failed" });
    await expect(f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input: { value: "offline" },
      reconciliationId: "reconcile-failed-2", reconcilerId: "foreman-1", state: "failed", errorCode: "SOURCE_OFFLINE", evidence: { ...evidence, connectionEpoch: projection.connectionEpoch + 1 } }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID");
  } finally { await f.db.close(); }
});

test("cluster reconciliation promotes a crash-window pending write after lease fencing", async () => {
  const f = await fixture("mcp");
  try {
    const projection = f.registration.projection;
    const lease = await f.registry.acquireLease(projection.projectionId, { holderId: "operator-a", kind: "agent", ttlMs: 5_000 });
    const requestId = "pending-crash-window";
    const actionId = "update";
    const input = { value: "crashed-before-invoke" };
    const inputDigest = sha256(JSON.stringify({ actionId, input }));
    const createdAt = f.clock.now().toISOString();
    await f.db.query(`INSERT INTO cluster_capability_relay_calls
      (projection_id,request_id,action_id,input_digest,status,result_json,source_generation,connection_epoch,lease_epoch,lease_holder_id,lease_token_digest,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      projection.projectionId, requestId, actionId, inputDigest, "pending", null,
      projection.sourceGeneration, projection.connectionEpoch, lease.lease.epoch,
      lease.lease.holderId, sha256(lease.token).slice("sha256:".length), createdAt, createdAt,
    );
    const result = { updated: "recovered", sequence: 9 };
    const evidence = {
      sourceId: projection.sourceId, machineId: projection.machineId, actionId, inputDigest,
      sourceGeneration: projection.sourceGeneration, connectionEpoch: projection.connectionEpoch,
      resultDigest: valueDigest(result),
    };
    await expect(f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId, input,
      reconciliationId: "reconcile-pending-live", reconcilerId: "foreman-1", state: "returned", result, evidence }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_RECONCILIATION_PENDING");
    f.clock.advance(6);
    const receipt = await f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId, input,
      reconciliationId: "reconcile-pending-after-expiry", reconcilerId: "foreman-1", state: "returned", result, evidence });
    expect(receipt).toMatchObject({ requestId, state: "returned", reconciled: true, reconciliationId: "reconcile-pending-after-expiry" });
    expect((await f.db.query<{ status: string }>("SELECT status FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?").get(projection.projectionId, requestId))?.status)
      .toBe("completed");
  } finally { await f.db.close(); }
});

test("late in-flight relay completion cannot overwrite a reconciled receipt after lease fencing", async () => {
  const f = await fixture("mcp");
  try {
    const projection = f.registration.projection;
    const catalog = await f.registry.relay({ operation: "catalog", ...projection, authToken: f.registration.authToken }) as any;
    const revision = catalog.actions.find((item: any) => item.name === "update").revision;
    const lease = await f.registry.acquireLease(projection.projectionId, { holderId: "operator-a", kind: "agent", ttlMs: 5_000 });
    let release!: () => void;
    f.calls.updateGate = new Promise<void>(resolve => { release = resolve; });
    const requestId = "late-completion-after-reconcile";
    const input = { value: "original" };
    const inputDigest = sha256(JSON.stringify({ actionId: "update", input }));
    const relay = f.registry.relay({ operation: "call" as const, ...projection, authToken: f.registration.authToken, actionId: "update", surface: "cli" as const,
      input, revision, requestId, lease: { ...lease.lease, token: lease.token } });
    await new Promise(resolve => setTimeout(resolve, 0));
    f.clock.advance(6);
    const reconciled = { updated: "reconciled", sequence: 99 };
    const evidence = { sourceId: projection.sourceId, machineId: projection.machineId, actionId: "update", inputDigest,
      sourceGeneration: projection.sourceGeneration, connectionEpoch: projection.connectionEpoch, resultDigest: valueDigest(reconciled) };
    const receipt = await f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input,
      reconciliationId: "reconcile-late-completion", reconcilerId: "foreman-1", state: "returned", result: reconciled, evidence });
    expect(receipt).toMatchObject({ state: "returned", result: reconciled });
    release();
    await expect(relay).resolves.toEqual(reconciled);
    const row = await f.db.query<{ status: string; result_json: string | null }>(
      "SELECT status,result_json FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?",
    ).get(projection.projectionId, requestId);
    expect(row?.status).toBe("completed");
    expect(row?.result_json ? JSON.parse(row.result_json) : null).toEqual(reconciled);
  } finally { await f.db.close(); }
});

test("cluster relay schema migration adds reconciliation and fencing columns to an old ledger", async () => {
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  try {
    await db.exec(`CREATE TABLE cluster_capability_relay_calls (
      projection_id VARCHAR(192) NOT NULL, request_id VARCHAR(255) NOT NULL, action_id VARCHAR(255) NOT NULL,
      input_digest VARCHAR(255) NOT NULL, status VARCHAR(16) NOT NULL, result_json TEXT,
      created_at VARCHAR(64) NOT NULL, updated_at VARCHAR(64) NOT NULL, PRIMARY KEY (projection_id, request_id)
    )`);
    await db.exec(`CREATE TABLE cluster_capability_events (
      id VARCHAR(192) PRIMARY KEY, at VARCHAR(64) NOT NULL, kind VARCHAR(64) NOT NULL,
      projection_id VARCHAR(192) NOT NULL, cluster_id VARCHAR(192) NOT NULL, node_id VARCHAR(192), machine_id VARCHAR(192),
      runtime_id VARCHAR(192), source_id VARCHAR(192), source_revision VARCHAR(255), source_generation VARCHAR(192), epoch INTEGER
    )`);
    const registry = await new ClusterCapabilityRegistry(db).open();
    const relayColumns = await db.query<{ name: string }>("PRAGMA table_info(cluster_capability_relay_calls)").all();
    const eventColumns = await db.query<{ name: string }>("PRAGMA table_info(cluster_capability_events)").all();
    const relayNames = relayColumns.map(item => item.name);
    const eventNames = eventColumns.map(item => item.name);
    expect(["receipt_json", "error_code", "reconciliation_id", "evidence_digest", "reconciliation_digest", "source_generation", "connection_epoch", "lease_epoch", "lease_token_digest"].every(name => relayNames.includes(name))).toBe(true);
    expect(["request_id", "action_id", "reconciliation_id", "evidence_digest", "reconciliation_digest"].every(name => eventNames.includes(name))).toBe(true);
    expect(registry).toBeDefined();
  } finally { await db.close(); }
});

test("legacy unknown relay rows without generation or fencing evidence stay blocked from reconciliation", async () => {
  const f = await fixture("mcp");
  try {
    const projection = f.registration.projection;
    const catalog = await f.registry.relay({ operation: "catalog", ...projection, authToken: f.registration.authToken }) as any;
    const revision = catalog.actions.find((item: any) => item.name === "update").revision;
    const lease = await f.registry.acquireLease(projection.projectionId, { holderId: "legacy-audit", kind: "agent", ttlMs: 5_000 });
    f.calls.failUpdate = true;
    const requestId = "legacy-unknown-no-fence";
    await expect(f.registry.relay({ operation: "call", ...projection, authToken: f.registration.authToken, actionId: "update", surface: "cli",
      input: { value: "legacy" }, revision, requestId, lease: { ...lease.lease, token: lease.token } })).rejects.toThrow("remote transport lost");

    // Rows written before reconciliation fencing was introduced have these
    // nullable columns empty. They must remain explicitly blocked instead of
    // being backfilled with the current projection identity.
    await f.db.query(`UPDATE cluster_capability_relay_calls
      SET source_generation=NULL, connection_epoch=NULL, lease_epoch=NULL,
          lease_holder_id=NULL, lease_token_digest=NULL
      WHERE projection_id=? AND request_id=?`).run(projection.projectionId, requestId);

    const inputDigest = sha256(JSON.stringify({ actionId: "update", input: { value: "legacy" } }));
    await expect(f.registry.reconcile({ ...projection, authToken: f.registration.authToken, requestId, actionId: "update", input: { value: "legacy" },
      reconciliationId: "legacy-reconcile-1", reconcilerId: "foreman-1", state: "failed", errorCode: "LEGACY_UNPROVABLE",
      evidence: { sourceId: projection.sourceId, machineId: projection.machineId, actionId: "update", inputDigest,
        sourceGeneration: projection.sourceGeneration, connectionEpoch: projection.connectionEpoch,
        resultDigest: valueDigest({ errorCode: "LEGACY_UNPROVABLE" }) } }))
      .rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID");
  } finally { await f.db.close(); }
});

test("cluster reconciliation fails closed for legacy unknown or pending rows without fencing evidence", async () => {
  const f = await fixture("mcp");
  try {
    const projection = f.registration.projection;
    const actionId = "update";
    const input = { value: "legacy-row" };
    const inputDigest = sha256(JSON.stringify({ actionId, input }));
    const result = { updated: "legacy-row", sequence: 1 };
    const evidence = {
      sourceId: projection.sourceId,
      machineId: projection.machineId,
      actionId,
      inputDigest,
      sourceGeneration: projection.sourceGeneration,
      connectionEpoch: projection.connectionEpoch,
      resultDigest: valueDigest(result),
    };

    for (const status of ["unknown", "pending"] as const) {
      const requestId = `legacy-${status}-without-fencing`;
      const now = f.clock.now().toISOString();
      await f.db.query(`INSERT INTO cluster_capability_relay_calls
        (projection_id,request_id,action_id,input_digest,status,result_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(
        projection.projectionId, requestId, actionId, inputDigest, status, null, now, now,
      );

      await expect(f.registry.reconcile({
        ...projection,
        authToken: f.registration.authToken,
        requestId,
        actionId,
        input,
        reconciliationId: `reconcile-${status}-legacy`,
        reconcilerId: "foreman-1",
        state: "returned",
        result,
        evidence,
      })).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_RECONCILIATION_EVIDENCE_INVALID");

      expect((await f.db.query<{ status: string }>(
        "SELECT status FROM cluster_capability_relay_calls WHERE projection_id=? AND request_id=?",
      ).get(projection.projectionId, requestId))?.status).toBe(status);
    }
  } finally { await f.db.close(); }
});

test("node heartbeat loss expires capability projections and reconnect advances epoch", async () => {
  const f = await fixture("mcp");
  try {
    const before = f.registration.projection;
    await expect(f.registry.relay({
      operation: "catalog", projectionId: before.projectionId, clusterId: before.clusterId, nodeId: before.nodeId,
      machineId: before.machineId, runtimeId: before.runtimeId, sourceId: before.sourceId, sourceRevision: before.sourceRevision,
      sourceGeneration: before.sourceGeneration, catalogDigest: before.catalogDigest, lifecycleRef: before.lifecycleRef,
      connectionEpoch: before.connectionEpoch, authToken: f.registration.authToken,
    })).resolves.toBeDefined();
    await expect(f.registry.expireByNode(before.nodeId)).resolves.toMatchObject({ projections: 1 });
    await expect(f.registry.relay({
      operation: "catalog", projectionId: before.projectionId, clusterId: before.clusterId, nodeId: before.nodeId,
      machineId: before.machineId, runtimeId: before.runtimeId, sourceId: before.sourceId, sourceRevision: before.sourceRevision,
      sourceGeneration: before.sourceGeneration, catalogDigest: before.catalogDigest, lifecycleRef: before.lifecycleRef,
      connectionEpoch: before.connectionEpoch, authToken: f.registration.authToken,
    })).rejects.toHaveProperty("code", "CLUSTER_CAPABILITY_NOT_FOUND");
    const reconnected = await f.registry.register({
      projectionId: before.projectionId, clusterId: before.clusterId, nodeId: before.nodeId, machineId: before.machineId,
      runtimeId: before.runtimeId, sourceId: before.sourceId, protocol: before.protocol, sourceRevision: before.sourceRevision,
      sourceGeneration: before.sourceGeneration, catalogDigest: before.catalogDigest, lifecycleRef: before.lifecycleRef,
      endpoint: "https://node.example.invalid/api/v1/capabilities/relay", authToken: f.registration.authToken,
    });
    expect(reconnected.projection.connectionEpoch).toBe(before.connectionEpoch + 1);
  } finally { await f.db.close(); }
});

test("cluster relay renews a short write lease during a long target call", async () => {
  const f = await fixture("mcp");
  try {
    let renewals = 0;
    const client = f.client;
    const renew = client.renewLease!;
    client.renewLease = async (lease, ttlMs) => { renewals += 1; return renew(lease, ttlMs); };
    const catalog = new Catalog([f.source], undefined, undefined, async () => client);
    await catalog.open();
    const revision = catalog.describe("remote.update", "cli").revision;
    const originalInvoke = f.registry.relay.bind(f.registry);
    f.registry.relay = async request => {
      if (request.operation === "call") await new Promise(resolve => setTimeout(resolve, 1_400));
      return originalInvoke(request);
    };
    await expect(catalog.invoke("remote.update", "cli", { value: "slow" }, revision, "request-slow")).resolves.toMatchObject({ updated: "slow" });
    expect(renewals).toBeGreaterThan(0);
    await catalog.close();
  } finally { await f.db.close(); }
});

test("cluster lease renew and release are fenced by holder, epoch and token", async () => {
  const f = await fixture("mcp");
  try {
    const first = await f.registry.acquireLease(f.registration.projection.projectionId, { holderId: "cas-agent", ttlMs: 5_000 });
    const second = await f.registry.acquireLease(f.registration.projection.projectionId, { holderId: "cas-agent", ttlMs: 5_000 });
    expect(second.lease.epoch).toBe(first.lease.epoch + 1);
    await expect(f.registry.renewLease(f.registration.projection.projectionId, {
      holderId: first.lease.holderId, epoch: first.lease.epoch, token: first.token, ttlMs: 5_000,
    })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_LEASE_STALE" });
    await expect(f.registry.releaseLease(f.registration.projection.projectionId, {
      holderId: first.lease.holderId, epoch: first.lease.epoch, token: first.token,
    })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_LEASE_STALE" });
    const current = await f.db.query<{ epoch: number; holder_id: string }>(
      "SELECT epoch,holder_id FROM cluster_capability_leases WHERE projection_id=?",
    ).get(f.registration.projection.projectionId);
    expect(current).toMatchObject({ epoch: second.lease.epoch, holder_id: "cas-agent" });
  } finally { await f.db.close(); }
});

test("HTTP cluster relay covers catalog, lease lifecycle and stale or revoked fencing", async () => {
  const clock = new FakeClock(new Date("2026-12-27T00:00:00Z"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const calls: { inspect: number; update: number; failUpdate?: boolean } = { inspect: 0, update: 0 };
  const provider = targetProvider(calls);
  const registry = await new ClusterCapabilityRegistry(db, clock, async () => provider).open();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: request => handleClusterCapabilityApi(request, registry, false),
  });
  try {
    const endpoint = `http://127.0.0.1:${server.port}/api/v1/capabilities/relay`;
    const created = await registry.register({
      projectionId: "capability:http",
      clusterId: "cluster-a", nodeId: "node-b", machineId: "machine.remote", runtimeId: "inside-1",
      sourceId: "remote", protocol: "mcp", sourceRevision: "sha256:source-v1", sourceGeneration: "generation-1",
      catalogDigest, lifecycleRef, endpoint, surfaces: { actions: ["native", "cli"], resources: true, prompts: true },
    });
    const client = httpClusterCapabilityRelayClient({ ...created.projection, endpoint, token: created.authToken });
    const catalog = await client.relay({
      operation: "catalog", projectionId: created.projection.projectionId, clusterId: created.projection.clusterId,
      nodeId: created.projection.nodeId, machineId: created.projection.machineId, runtimeId: created.projection.runtimeId,
      sourceId: created.projection.sourceId, sourceRevision: created.projection.sourceRevision,
      sourceGeneration: created.projection.sourceGeneration, catalogDigest: created.projection.catalogDigest,
      lifecycleRef: created.projection.lifecycleRef, connectionEpoch: created.projection.connectionEpoch,
    }) as { actions: Array<{ name: string; revision?: string }> };
    expect(catalog.actions.map(action => action.name)).toEqual(["inspect", "update"]);

    const lease = await client.acquireLease!({ holderId: "http-agent", ttlMs: 5_000 });
    expect(lease).toMatchObject({ holderId: "http-agent", epoch: 1 });
    const renewed = await client.renewLease!(lease, 5_000);
    expect(renewed).toMatchObject({ holderId: "http-agent", epoch: lease.epoch });
    await client.releaseLease!(renewed);
    await expect(client.renewLease!(renewed, 5_000)).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_LEASE_STALE" });

    const writeLease = await client.acquireLease!({ holderId: "http-reconciler", ttlMs: 5_000 });
    const updateRevision = catalog.actions.find((item: any) => item.name === "update")!.revision;
    calls.failUpdate = true;
    const requestId = "http-unknown-reconcile";
    await expect(client.relay({ ...created.projection, operation: "call", actionId: "update", surface: "cli", input: { value: "http" }, revision: updateRevision,
      requestId, lease: writeLease })).rejects.toThrow("remote transport lost");
    const inputDigest = sha256(JSON.stringify({ actionId: "update", input: { value: "http" } }));
    await expect(client.reconcile!({ requestId, actionId: "update", input: { value: "http" }, reconciliationId: "http-reconcile-1", reconcilerId: "foreman-1",
      state: "returned", result: { updated: "http" }, evidence: { sourceId: created.projection.sourceId, machineId: created.projection.machineId, actionId: "update",
        inputDigest, sourceGeneration: created.projection.sourceGeneration, connectionEpoch: created.projection.connectionEpoch, resultDigest: valueDigest({ updated: "http" }) } }))
      .resolves.toMatchObject({ state: "returned", reconciliationId: "http-reconcile-1" });
    await expect(client.relay({ ...created.projection, operation: "call", actionId: "update", surface: "cli", input: { value: "http" }, revision: updateRevision,
      requestId, lease: writeLease })).resolves.toEqual({ updated: "http" });

    await registry.heartbeat(created.projection.projectionId, created.authToken, { sourceGeneration: "generation-2" });
    await expect(client.relay({
      operation: "catalog", projectionId: created.projection.projectionId, clusterId: created.projection.clusterId,
      nodeId: created.projection.nodeId, machineId: created.projection.machineId, runtimeId: created.projection.runtimeId,
      sourceId: created.projection.sourceId, sourceRevision: created.projection.sourceRevision,
      sourceGeneration: created.projection.sourceGeneration, catalogDigest: created.projection.catalogDigest,
      lifecycleRef: created.projection.lifecycleRef, connectionEpoch: created.projection.connectionEpoch,
    })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_PROJECTION_STALE" });

    await registry.revoke(created.projection.projectionId);
    await expect(client.acquireLease!({ holderId: "http-agent" })).rejects.toMatchObject({ code: "CLUSTER_CAPABILITY_NOT_FOUND" });
  } finally {
    server.stop(true);
    await db.close();
  }
});
