import type { InteractiveInterfaceProjection } from "./interactive-interface";

export type InteractiveInterfaceHttpBinding = {
  bindingId: string;
  productionUnitId: string;
  productionUnitName: string;
  businessSystemId: string;
  machineId: string;
  machineName: string;
  required: boolean;
  health: "ready" | "degraded" | "blocked" | "stale" | "rebind_required";
  instanceRef?: string;
  apiRevision?: string;
  lastUpdatedAt: string;
};

export function interactiveInterfaceSnapshot(projection: InteractiveInterfaceProjection, bindings: InteractiveInterfaceHttpBinding[]) {
  const runtime = projection.runtime;
  const observed = runtime?.observedStatus === "declared" ? "starting" : runtime?.observedStatus ?? (projection.desiredStatus === "running" ? "starting" : "stopped");
  return {
    interfaceId: projection.id,
    name: projection.name,
    ...(projection.description && { description: projection.description }),
    lifecycle: projection.status,
    observed,
    ...(projection.activeReleaseId && { releaseId: projection.activeReleaseId }),
    generation: runtime ? String(runtime.generation) : "0",
    bindings,
    state: projection.metadata,
    updatedAt: runtime?.updatedAt ?? projection.updatedAt,
  };
}

export type InteractiveInterfaceOperationKind = "read" | "unwired_write" | "unknown";

const aggregateReadOperations = new Set(["refresh", "health.check", "status", "inspect", "read", "get"]);

export function interactiveInterfaceOperationResult(requestId: string, operation: string, snapshot: ReturnType<typeof interactiveInterfaceSnapshot>) {
  if (aggregateReadOperations.has(operation)) {
    return { kind: "read" as const, state: "returned" as const, receiptId: requestId, result: snapshot };
  }
  if (/(?:^|[.:_-])(?:write|control|mutate|dispatch|start|stop|restart|cancel|retry)(?:[.:_-]|$)/i.test(operation)) {
    return { kind: "unwired_write" as const, state: "failed" as const, receiptId: requestId,
      errorCode: "INTERACTIVE_INTERFACE_CONTROL_UNWIRED" };
  }
  return { kind: "unknown" as const, state: "failed" as const, receiptId: requestId,
    errorCode: "INTERACTIVE_INTERFACE_OPERATION_UNKNOWN" };
}
