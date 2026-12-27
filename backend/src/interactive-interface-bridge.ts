import { FactoryError } from "./legacy/errors";
import { Mcp2CliCatalogBridge, Mcp2CliLedger, type Mcp2CliPrincipalRole, type OperationReceipt } from "./mcp2cli-ledger";

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/;
const textIdentifier = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !identifier.test(value)) throw new FactoryError("INTERACTIVE_INTERFACE_INVALID", `${field} 无效`, { field });
  return value;
};
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

export type InteractiveInterfaceActor = {
  id: string;
  role: "viewer" | "operator" | "foreman" | "admin";
  scopes?: readonly string[];
};

export type InteractiveInterfaceBindingStatus = "ready" | "degraded" | "blocked" | "stale" | "rebind_required";

export type InteractiveInterfaceBinding = {
  bindingId: string;
  productionUnitId: string;
  machineId: string;
  machineName?: string;
  status: InteractiveInterfaceBindingStatus;
  access?: "read" | "control";
  required?: boolean;
  instanceRef?: string;
  apiRevision: string;
  label?: string;
  metadata?: Record<string, unknown>;
};

export type InteractiveInterfaceSnapshot = {
  interfaceId: string;
  name?: string;
  status: "draft" | "configuring" | "testing" | "approved" | "published" | "starting" | "ready" | "degraded" | "blocked" | "stopping" | "stopped" | "retired";
  updatedAt: string;
  publicEndpoint?: string;
  bindings: InteractiveInterfaceBinding[];
  state?: Record<string, unknown>;
};

export type InteractiveInterfaceSnapshotRequest = {
  interfaceId: string;
  scope?: string;
};

export type InteractiveInterfaceInvokeContext = {
  interfaceId: string;
  binding: InteractiveInterfaceBinding;
  productionUnitId: string;
  machineId: string;
  instanceRef?: string;
  apiRevision: string;
  requestId: string;
  operation: string;
  args: Record<string, unknown>;
  actor: InteractiveInterfaceActor;
};

export type InteractiveInterfaceExecuteInput = Omit<InteractiveInterfaceInvokeContext, "binding"> & {
  bindingId: string;
};

export type InteractiveInterfaceExecuteResult = {
  state: "accepted" | "returned" | "unknown" | "failed";
  receiptId: string;
  result?: unknown;
  errorCode?: string;
};

export type InteractiveInterfaceTransport = {
  snapshot(input: InteractiveInterfaceSnapshotRequest): Promise<InteractiveInterfaceSnapshot>;
  invoke(input: InteractiveInterfaceInvokeContext): Promise<unknown | InteractiveInterfaceInvocationResult>;
};

export type InteractiveInterfaceInvocationResult = {
  state: "accepted" | "returned";
  result?: unknown;
};

export type InteractiveInterfaceAuthorization = (input: {
  interfaceId: string;
  binding: InteractiveInterfaceBinding;
  operation: string;
  args: Record<string, unknown>;
  actor: InteractiveInterfaceActor;
}) => boolean | void | Promise<boolean | void>;

export type InteractiveInterfaceBridgeOptions = {
  transport: InteractiveInterfaceTransport;
  ledger?: Mcp2CliLedger;
  authorize?: InteractiveInterfaceAuthorization;
  owner?: string | ((actor: InteractiveInterfaceActor) => string);
  leaseSeconds?: number;
};

const principalRole = (role: InteractiveInterfaceActor["role"]): Mcp2CliPrincipalRole => role === "foreman" || role === "admin" ? "foreman" : "operator";
const operationId = (interfaceId: string, operation: string) => `${interfaceId}.${operation}`;
const readOperation = (operation: string) => /^(?:read|get|list|status|inspect|refresh|health(?:[.:_-]check)?)$/i.test(operation)
  || /(?:^|[.:_-])(?:read|get|list|status|inspect|refresh|health(?:[.:_-]check)?)(?:$|[.:_-])/i.test(operation);

/** Server-only boundary used by a Next.js interactive interface. It validates
 * a frozen interface binding before delegating to MAO and fences calls by the
 * current Machine instance and API revision. The transport is intentionally
 * injected so the same contract works over an in-process Bun adapter or an
 * authenticated HTTP adapter without exposing Machine URLs to the browser. */
export class InteractiveInterfaceBridge {
  private readonly catalog?: Mcp2CliCatalogBridge;
  constructor(private readonly options: InteractiveInterfaceBridgeOptions) {
    if (!options.transport || typeof options.transport.snapshot !== "function" || typeof options.transport.invoke !== "function") {
      throw new FactoryError("INTERACTIVE_INTERFACE_TRANSPORT_INVALID", "交互界面 Bridge 缺少有效的控制面传输适配器");
    }
    if (options.ledger) this.catalog = new Mcp2CliCatalogBridge(options.ledger, options.owner instanceof Function ? "interactive-interface" : options.owner ?? "interactive-interface", options.leaseSeconds ?? 30);
  }

  async getSnapshot(interfaceId: string, scope?: string): Promise<InteractiveInterfaceSnapshot> {
    textIdentifier(interfaceId, "interfaceId");
    if (scope !== undefined) textIdentifier(scope, "scope");
    const snapshot = await this.options.transport.snapshot({ interfaceId, ...(scope !== undefined && { scope }) });
    if (!snapshot || snapshot.interfaceId !== interfaceId || !Array.isArray(snapshot.bindings)) {
      throw new FactoryError("INTERACTIVE_INTERFACE_SNAPSHOT_INVALID", "交互界面快照无效", { interfaceId });
    }
    return normalizeSnapshot(snapshot);
  }

  async execute(input: InteractiveInterfaceExecuteInput): Promise<InteractiveInterfaceExecuteResult> {
    const interfaceId = textIdentifier(input.interfaceId, "interfaceId");
    const bindingId = textIdentifier(input.bindingId, "bindingId");
    const productionUnitId = textIdentifier(input.productionUnitId, "productionUnitId");
    const machineId = textIdentifier(input.machineId, "machineId");
    const requestId = textIdentifier(input.requestId, "requestId");
    const operation = textIdentifier(input.operation, "operation");
    const apiRevision = textIdentifier(input.apiRevision, "apiRevision");
    if (input.instanceRef !== undefined) textIdentifier(input.instanceRef, "instanceRef");
    if (!object(input.args)) throw new FactoryError("INTERACTIVE_INTERFACE_ARGS_INVALID", "交互界面操作参数必须是对象");
    if (!input.actor || typeof input.actor !== "object") throw new FactoryError("INTERACTIVE_INTERFACE_ACTOR_INVALID", "交互界面调用人无效");
    const actor: InteractiveInterfaceActor = { id: textIdentifier(input.actor.id, "actor.id"), role: input.actor.role, ...(input.actor.scopes && { scopes: input.actor.scopes }) };
    if (!["viewer", "operator", "foreman", "admin"].includes(actor.role)) throw new FactoryError("INTERACTIVE_INTERFACE_ACTOR_INVALID", "交互界面调用角色无效");

    const snapshot = await this.getSnapshot(interfaceId);
    const binding = snapshot.bindings.find(item => item.bindingId === bindingId && item.productionUnitId === productionUnitId);
    if (!binding) throw new FactoryError("INTERACTIVE_INTERFACE_BINDING_NOT_FOUND", "交互界面绑定不存在", { interfaceId, bindingId, productionUnitId });
    if (binding.machineId !== machineId) throw new FactoryError("INTERACTIVE_INTERFACE_MACHINE_MISMATCH", "交互界面绑定的 Machine 已变更", { bindingId, machineId: binding.machineId });
    if (binding.apiRevision !== apiRevision) throw new FactoryError("INTERACTIVE_INTERFACE_API_STALE", "交互界面 API 版本已变更", { bindingId, expected: binding.apiRevision, received: apiRevision });
    if (input.instanceRef !== undefined && binding.instanceRef !== input.instanceRef) throw new FactoryError("INTERACTIVE_INTERFACE_INSTANCE_STALE", "交互界面 Machine 实例已变更", { bindingId, expected: binding.instanceRef, received: input.instanceRef });
    if (["blocked", "stale", "rebind_required"].includes(binding.status)) throw new FactoryError("INTERACTIVE_INTERFACE_BINDING_BLOCKED", "交互界面绑定当前不可用", { bindingId, status: binding.status });
    if (snapshot.status === "retired" || snapshot.status === "stopped" || snapshot.status === "blocked") throw new FactoryError("INTERACTIVE_INTERFACE_UNAVAILABLE", "交互界面当前不可用", { interfaceId, status: snapshot.status });
    if (!readOperation(operation) && binding.access !== "control") {
      throw new FactoryError("INTERACTIVE_INTERFACE_CONTROL_FORBIDDEN", "该交互界面绑定只允许读取", { interfaceId, bindingId, operation });
    }
    if (!readOperation(operation) && actor.role === "viewer") {
      throw new FactoryError("INTERACTIVE_INTERFACE_FORBIDDEN", "查看者不能执行交互界面控制操作", { interfaceId, bindingId, operation });
    }
    if (this.options.authorize && !(await this.options.authorize({ interfaceId, binding, operation, args: input.args, actor }))) {
      throw new FactoryError("INTERACTIVE_INTERFACE_FORBIDDEN", "当前调用人无权执行此交互界面操作", { interfaceId, bindingId, operation });
    }

    const context: InteractiveInterfaceInvokeContext = { interfaceId, binding, productionUnitId, machineId,
      ...(input.instanceRef !== undefined && { instanceRef: input.instanceRef }), apiRevision, requestId, operation,
      args: input.args, actor };
    if (!this.catalog) {
      try {
        const result = await this.options.transport.invoke(context);
        return invocationResult(requestId, result);
      } catch (error) {
        return { state: "unknown", receiptId: requestId, errorCode: error instanceof FactoryError ? error.code : "INTERACTIVE_INTERFACE_TRANSPORT_UNKNOWN" };
      }
    }

    const ledgerInput = { requestId, sourceId: interfaceId, machineId, ...(binding.instanceRef && { sourceGeneration: binding.instanceRef }),
      actionId: operationId(interfaceId, operation), surface: "native" as const, revision: apiRevision, input: input.args,
      role: principalRole(actor.role), owner: this.options.owner instanceof Function ? this.options.owner(actor) : this.options.owner ?? actor.id };
    try {
      const response = await this.catalog.call(ledgerInput, () => this.options.transport.invoke(context));
      const outcome = invocationResult(requestId, response.value);
      return { ...outcome, state: outcome.state === "returned" && response.receipt.state === "returned" ? "returned" : "accepted" };
    } catch (error) {
      if (error instanceof FactoryError) {
        const unknown = new Set(["MCP2CLI_RECONCILIATION_REQUIRED", "MCP2CLI_COMMIT_FAILED", "MCP2CLI_LEASE_HEARTBEAT_FAILED", "MCP2CLI_LEASE_EXPIRED", "MCP2CLI_TRANSPORT_UNKNOWN", "MACHINE_OPERATION_UNKNOWN"]);
        if (unknown.has(error.code)) return { state: "unknown", receiptId: requestId, errorCode: error.code };
        if (error.code === "MCP2CLI_OPERATION_FAILED" || error.code === "MACHINE_OPERATION_FAILED") return { state: "failed", receiptId: requestId, errorCode: error.code };
        throw error;
      }
      return { state: "unknown", receiptId: requestId, errorCode: "INTERACTIVE_INTERFACE_TRANSPORT_UNKNOWN" };
    }
  }
}

function invocationResult(requestId: string, value: unknown): InteractiveInterfaceExecuteResult {
  if (value && typeof value === "object" && !Array.isArray(value)
    && ((value as Record<string, unknown>).state === "accepted" || (value as Record<string, unknown>).state === "returned")
    && Object.hasOwn(value as Record<string, unknown>, "result")) {
    const result = value as InteractiveInterfaceInvocationResult;
    return { state: result.state, receiptId: requestId, result: result.result };
  }
  return { state: "returned", receiptId: requestId, result: value };
}

function normalizeSnapshot(snapshot: InteractiveInterfaceSnapshot): InteractiveInterfaceSnapshot {
  const status = snapshot.status;
  const statuses = new Set(["draft", "configuring", "testing", "approved", "published", "starting", "ready", "degraded", "blocked", "stopping", "stopped", "retired"]);
  if (typeof snapshot.updatedAt !== "string" || !Number.isFinite(Date.parse(snapshot.updatedAt)) || !statuses.has(status)) {
    throw new FactoryError("INTERACTIVE_INTERFACE_SNAPSHOT_INVALID", "交互界面快照状态或时间无效", { interfaceId: snapshot.interfaceId });
  }
  const bindings = snapshot.bindings.map(binding => {
    if (!binding || typeof binding !== "object") throw new FactoryError("INTERACTIVE_INTERFACE_SNAPSHOT_INVALID", "交互界面绑定快照无效");
    const normalized: InteractiveInterfaceBinding = { ...binding, bindingId: textIdentifier(binding.bindingId, "bindingId"), productionUnitId: textIdentifier(binding.productionUnitId, "productionUnitId"), machineId: textIdentifier(binding.machineId, "machineId"), status: binding.status, apiRevision: textIdentifier(binding.apiRevision, "apiRevision") };
    if (!["ready", "degraded", "blocked", "stale", "rebind_required"].includes(normalized.status)) throw new FactoryError("INTERACTIVE_INTERFACE_SNAPSHOT_INVALID", "交互界面绑定状态无效");
    if (normalized.access !== undefined && normalized.access !== "read" && normalized.access !== "control") throw new FactoryError("INTERACTIVE_INTERFACE_SNAPSHOT_INVALID", "交互界面绑定权限无效");
    if (normalized.instanceRef !== undefined) textIdentifier(normalized.instanceRef, "instanceRef");
    return normalized;
  });
  if (new Set(bindings.map(binding => binding.bindingId)).size !== bindings.length) throw new FactoryError("INTERACTIVE_INTERFACE_SNAPSHOT_INVALID", "交互界面绑定标识重复");
  return { ...snapshot, bindings };
}
