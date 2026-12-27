import { FactoryError } from "../legacy/errors";
import {
  ClusterCapabilityRegistry,
  httpClusterCapabilityRelayClient,
  type ClusterCapabilityProjection,
  type ClusterCapabilityProjectionResolver,
  type ClusterCapabilityRelayClient,
  type ClusterCapabilityRelayOperation,
  type ClusterCapabilityRelayRegistration,
} from "./cluster";

export type ClusterCapabilityRelayClientFactory = (
  registration: ClusterCapabilityRelayRegistration,
) => Promise<ClusterCapabilityRelayClient> | ClusterCapabilityRelayClient;

export type RegistryProjectionResolverOptions = {
  clusterId?: string;
  clientFactory?: ClusterCapabilityRelayClientFactory;
};

type RegistrySource = ClusterCapabilityRegistry | (() => Promise<ClusterCapabilityRegistry>);

const loadRegistry = async (source: RegistrySource) => typeof source === "function" ? source() : source;

export function matchesClusterCapabilityProjection(registration: ClusterCapabilityProjection, projection: Parameters<ClusterCapabilityProjectionResolver>[0]) {
  return registration.projectionId === projection.projectionId
    && registration.clusterId === projection.clusterId
    && registration.nodeId === projection.nodeId
    && registration.runtimeId === projection.runtimeId
    && registration.sourceRevision === projection.sourceRevision
    && registration.sourceGeneration === projection.sourceGeneration
    && registration.lifecycleRef === projection.lifecycleRef
    && (projection.machineId === undefined || registration.machineId === projection.machineId)
    && (projection.sourceId === undefined || registration.sourceId === projection.sourceId)
    && (projection.catalogDigest === undefined || registration.catalogDigest === projection.catalogDigest)
    && (projection.connectionEpoch === undefined || registration.connectionEpoch === projection.connectionEpoch);
}

/** Resolve a reviewed projection from the local control-plane registry. The
 * registry is queried for every catalog open so revocation and generation
 * changes fail closed without retaining relay credentials in a Source. */
export function registryBackedClusterCapabilityResolver(
  registry: RegistrySource,
  options: RegistryProjectionResolverOptions = {},
): ClusterCapabilityProjectionResolver {
  const factory = options.clientFactory ?? httpClusterCapabilityRelayClient;
  return async projection => {
    const active = await (await loadRegistry(registry)).listRelayRegistrations(options.clusterId ?? projection.clusterId);
    const registration = active.find(item => matchesClusterCapabilityProjection(item, projection));
    if (!registration) throw new FactoryError("CLUSTER_CAPABILITY_PROJECTION_UNAVAILABLE", "集群能力投影不存在、已撤销或版本已变更");
    const client = await factory(registration);
    if (!client || typeof client.relay !== "function") throw new FactoryError("CLUSTER_CAPABILITY_RESOLVER_INVALID", "集群能力解析器未返回 relay 客户端");
    if (client.registration && !matchesClusterCapabilityProjection(client.registration, projection))
      throw new FactoryError("CLUSTER_CAPABILITY_RESOLVER_METADATA_MISMATCH", "集群能力解析器客户端元数据与来源不一致");
    return { ...client, registration, connectionEpoch: registration.connectionEpoch };
  };
}

/** A local fixture and embedded deployment transport. It still traverses the
 * target registry's authentication, lifecycle resolver, revision and lease
 * fences, while avoiding an external HTTP process. */
export function inProcessClusterCapabilityRelayClient(
  target: ClusterCapabilityRegistry,
  registration: ClusterCapabilityRelayRegistration,
): ClusterCapabilityRelayClient {
  const identity = {
    projectionId: registration.projectionId,
    clusterId: registration.clusterId,
    nodeId: registration.nodeId,
    machineId: registration.machineId,
    runtimeId: registration.runtimeId,
    sourceId: registration.sourceId,
    sourceRevision: registration.sourceRevision,
    sourceGeneration: registration.sourceGeneration,
    catalogDigest: registration.catalogDigest,
    lifecycleRef: registration.lifecycleRef,
    connectionEpoch: registration.connectionEpoch,
  };
  return {
    registration,
    connectionEpoch: registration.connectionEpoch,
    relay: request => target.relay({ ...identity, ...request, authToken: registration.token }),
    reconcile: input => target.reconcile({ ...identity, ...input, authToken: registration.token }),
    acquireLease: async input => {
      const grant = await target.acquireLease(registration.projectionId, { holderId: input?.holderId ?? "mao-cluster-relay", kind: "agent", ttlMs: input?.ttlMs });
      return { ...grant.lease, token: grant.token };
    },
    renewLease: async (lease, ttlMs) => ({
      ...(await target.renewLease(registration.projectionId, { ...lease, ttlMs })),
      token: lease.token,
    }),
    releaseLease: async lease => { await target.releaseLease(registration.projectionId, lease); },
  };
}

export type ClusterCapabilityTargetProviderResolver = (
  projection: ClusterCapabilityProjection,
  operation: ClusterCapabilityRelayOperation,
) => Promise<import("./common").Provider | undefined> | import("./common").Provider | undefined;

/** Adds a host lifecycle guard to a target provider resolver. The host owns
 * the provider map and readiness check. This helper only enforces identity and
 * leaves Machine/runtime state decisions to that callback. */
export function guardedClusterCapabilityTargetResolver(
  resolve: ClusterCapabilityTargetProviderResolver,
  isReady: (projection: ClusterCapabilityProjection) => Promise<boolean> | boolean,
) {
  return async (projection: ClusterCapabilityProjection, operation: ClusterCapabilityRelayOperation) => {
    if (!(await isReady(projection))) throw new FactoryError("CLUSTER_CAPABILITY_LIFECYCLE_UNAVAILABLE", "目标 Machine 生命周期未就绪");
    return resolve(projection, operation);
  };
}
