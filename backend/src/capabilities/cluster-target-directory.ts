import { FactoryError } from "../legacy/errors";
import type { Provider } from "./common";
import type {
  ClusterCapabilityProjection,
  ClusterCapabilityRelayOperation,
  ClusterCapabilityTargetResolver,
} from "./cluster";

/** A provider bound to one reviewed Machine/runtime/source projection. */
export type ClusterCapabilityTargetDirectoryRegistration = {
  projection: ClusterCapabilityProjection;
  provider: Provider;
  /** Readiness is checked for every relay operation. A false result or an
   * exception fails closed and never returns the provider. */
  isReady?: (projection: ClusterCapabilityProjection, operation: ClusterCapabilityRelayOperation) => Promise<boolean> | boolean;
  /** Optional cleanup hook. Provider.close is used when omitted. */
  close?: () => Promise<void> | void;
};

type Entry = ClusterCapabilityTargetDirectoryRegistration;

const identityFields = [
  "projectionId", "clusterId", "nodeId", "machineId", "runtimeId", "sourceId", "protocol",
  "sourceRevision", "sourceGeneration", "lifecycleRef", "catalogDigest", "connectionEpoch",
] as const;

/** Compare only the immutable routing identity. Status, timestamps and lease
 * expiry are registry state and must not invalidate an otherwise current
 * target binding. */
export function matchesClusterCapabilityTargetIdentity(
  expected: ClusterCapabilityProjection,
  actual: ClusterCapabilityProjection,
) {
  return identityFields.every(field => expected[field] === actual[field]);
}

const unavailable = (message: string, detail: Record<string, unknown> = {}) =>
  new FactoryError("CLUSTER_CAPABILITY_TARGET_UNAVAILABLE", message, detail);

const stale = (message: string, detail: Record<string, unknown> = {}) =>
  new FactoryError("CLUSTER_CAPABILITY_TARGET_STALE", message, detail);
const closed = () => new FactoryError("CLUSTER_CAPABILITY_TARGET_DIRECTORY_CLOSED", "集群能力目标目录已关闭");

function assertRegistration(input: ClusterCapabilityTargetDirectoryRegistration) {
  if (!input || !input.projection || !input.provider || typeof input.provider !== "object"
    || !Array.isArray(input.provider.actions)) {
    throw new FactoryError("CLUSTER_CAPABILITY_TARGET_INVALID", "集群能力目标注册无效");
  }
  if (input.projection.status !== "active") {
    throw new FactoryError("CLUSTER_CAPABILITY_TARGET_INVALID", "只能注册 active 能力投影");
  }
}

function snapshotProjection(projection: ClusterCapabilityProjection): ClusterCapabilityProjection {
  return {
    ...projection,
    surfaces: { ...projection.surfaces, actions: [...projection.surfaces.actions] },
  };
}

/** In-memory Machine/provider directory used by the target MAO node. It is
 * deliberately independent from the persistence registry so hosts can bind
 * actual runtime providers without putting process objects in AsyncStateDatabase. */
export class ClusterCapabilityTargetDirectory {
  private readonly entries = new Map<string, Entry>();
  private closed = false;
  private closing?: Promise<void>;

  async register(input: ClusterCapabilityTargetDirectoryRegistration): Promise<void> {
    if (this.closed) throw closed();
    assertRegistration(input);
    const id = input.projection.projectionId;
    if (this.entries.has(id)) throw new FactoryError("CLUSTER_CAPABILITY_TARGET_ALREADY_REGISTERED", "集群能力目标已注册", { projectionId: id });
    this.entries.set(id, { ...input, projection: snapshotProjection(input.projection) });
  }

  /** Atomically installs a new binding before cleaning up the old provider.
   * Consequently an old projection is rejected even if cleanup is slow. */
  async replace(input: ClusterCapabilityTargetDirectoryRegistration): Promise<void> {
    if (this.closed) throw closed();
    assertRegistration(input);
    const id = input.projection.projectionId;
    const previous = this.entries.get(id);
    if (!previous) throw unavailable("集群能力目标不存在", { projectionId: id });
    this.entries.set(id, { ...input, projection: snapshotProjection(input.projection) });
    await this.closeEntry(previous);
  }

  /** Remove a target and close its provider. Passing a projection also fences
   * against accidentally revoking a newer generation under the same id. */
  async revoke(target: string | ClusterCapabilityProjection): Promise<boolean> {
    if (this.closed) throw closed();
    const id = typeof target === "string" ? target : target.projectionId;
    const previous = this.entries.get(id);
    if (!previous) return false;
    if (typeof target !== "string" && !matchesClusterCapabilityTargetIdentity(previous.projection, target)) {
      throw stale("集群能力目标代际不一致", { projectionId: id });
    }
    this.entries.delete(id);
    await this.closeEntry(previous);
    return true;
  }

  async resolve(projection: ClusterCapabilityProjection, operation: ClusterCapabilityRelayOperation): Promise<Provider> {
    if (this.closed) throw closed();
    const entry = this.entries.get(projection.projectionId);
    if (!entry) throw unavailable("集群能力目标未注册", { projectionId: projection.projectionId });
    if (!matchesClusterCapabilityTargetIdentity(entry.projection, projection)) {
      throw stale("集群能力目标投影代际不一致", { projectionId: projection.projectionId });
    }
    if (entry.isReady) {
      let ready = false;
      try { ready = await entry.isReady(entry.projection, operation); } catch { ready = false; }
      if (!ready) throw new FactoryError("CLUSTER_CAPABILITY_LIFECYCLE_UNAVAILABLE", "目标 Machine 生命周期未就绪", { projectionId: projection.projectionId });
    }
    // A readiness probe can yield while another lifecycle transition replaces
    // or revokes the target. Re-check the map before returning the provider so
    // an in-flight resolve can never resurrect an old generation.
    if (this.closed) throw closed();
    const current = this.entries.get(projection.projectionId);
    if (!current) throw unavailable("集群能力目标已撤销", { projectionId: projection.projectionId });
    if (current !== entry) throw stale("集群能力目标在解析期间已替换", { projectionId: projection.projectionId });
    return entry.provider;
  }

  /** Adapter for ClusterCapabilityRegistry's resolver callback. */
  asResolver(): ClusterCapabilityTargetResolver {
    return (projection, operation) => this.resolve(projection, operation);
  }

  has(projectionId: string) { return this.entries.has(projectionId); }

  /** Close every bound provider exactly once and fence the directory before
   * cleanup starts. A later resolve/register/replace/revoke fails closed. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.closing = (async () => {
      const results = await Promise.allSettled(entries.map(entry => this.closeEntry(entry)));
      const failure = results.find(result => result.status === "rejected");
      if (failure && failure.status === "rejected") throw failure.reason;
    })();
    return this.closing;
  }

  private async closeEntry(entry: Entry) {
    try {
      if (entry.close) await entry.close();
      else await entry.provider.close?.();
    } catch (error) {
      throw new FactoryError("CLUSTER_CAPABILITY_TARGET_CLOSE_FAILED", "集群能力目标清理失败", {
        projectionId: entry.projection.projectionId,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

