export type InterfaceLifecycle =
  | "draft"
  | "configuring"
  | "testing"
  | "approved"
  | "published"
  | "starting"
  | "ready"
  | "degraded"
  | "blocked"
  | "stopping"
  | "stopped"
  | "retired";

export type DependencyHealth = "ready" | "degraded" | "blocked" | "stale" | "rebind_required";

export type InteractiveInterfaceBinding = {
  bindingId: string;
  productionUnitId: string;
  productionUnitName: string;
  businessSystemId: string;
  machineId: string;
  machineName: string;
  required: boolean;
  access: "read" | "control";
  health: DependencyHealth;
  instanceRef?: string;
  apiRevision?: string;
  lastUpdatedAt: string;
};

export type InteractiveInterfaceSnapshot = {
  interfaceId: string;
  name: string;
  description?: string;
  lifecycle: InterfaceLifecycle;
  observed: "starting" | "ready" | "degraded" | "blocked" | "stopping" | "stopped";
  releaseId?: string;
  generation: string;
  /** Explicit user-facing deployment address. Internal loopback endpoints never cross this contract. */
  publicEndpoint?: string;
  bindings: InteractiveInterfaceBinding[];
  state: Record<string, unknown>;
  updatedAt: string;
};

export type InteractiveInterfaceOperation = {
  operation: string;
  args?: Record<string, unknown>;
  bindingId?: string;
  productionUnitId?: string;
  machineId?: string;
  instanceRef?: string;
  apiRevision?: string;
  requestId: string;
};

export type InteractiveInterfaceOperationResult = {
  state: "accepted" | "returned" | "unknown" | "failed" | "queued" | "pending" | "cancelled";
  receiptId: string;
  result?: unknown;
  errorCode?: string;
};

