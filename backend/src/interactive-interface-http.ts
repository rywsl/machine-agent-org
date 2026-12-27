import { FactoryError } from "./legacy/errors";
import {
  InteractiveInterfaceBridge,
  type InteractiveInterfaceActor,
  type InteractiveInterfaceExecuteResult,
  type InteractiveInterfaceInvocationResult,
  type InteractiveInterfaceSnapshot as BridgeSnapshot,
} from "./interactive-interface-bridge";
import { Mcp2CliLedger } from "./mcp2cli-ledger";
import type { InteractiveInterfaceProjection } from "./interactive-interface";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";

export type InteractiveInterfaceHttpBinding = {
  bindingId: string;
  productionUnitId: string;
  productionUnitName: string;
  businessSystemId: string;
  machineId: string;
  machineName: string;
  required: boolean;
  access: "read" | "control";
  health: "ready" | "degraded" | "blocked" | "stale" | "rebind_required";
  instanceRef?: string;
  apiRevision?: string;
  lastUpdatedAt: string;
};

export type InteractiveInterfaceHttpActor = InteractiveInterfaceActor;
export type InteractiveInterfaceHttpSnapshot = ReturnType<typeof interactiveInterfaceSnapshot>;
type InteractiveInterfaceActionDatabase = StateDatabase | AsyncStateDatabase;
export type InteractiveInterfaceActionInput = {
  interfaceId: string; bindingId: string; productionUnitId: string; machineId: string;
  instanceRef?: string; apiRevision: string; requestId: string; operation: string;
  args: Record<string, unknown>; actor: InteractiveInterfaceActor;
};

export type InteractiveInterfaceActionDispatch = (input: InteractiveInterfaceActionInput) => Promise<InteractiveInterfaceInvocationResult>;

const actionJson = (value: unknown) => JSON.stringify(value ?? {});
const actionPromise = (value: unknown): value is Promise<unknown> => Boolean(value && typeof (value as Promise<unknown>).then === "function");
export const parseInteractiveInterfaceActionPayload = (value: unknown): InteractiveInterfaceActionInput | undefined => {
  if (typeof value !== "string") return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const item = parsed as Record<string, unknown>;
  const strings = ["interfaceId", "bindingId", "productionUnitId", "machineId", "apiRevision", "requestId", "operation"];
  if (strings.some(key => typeof item[key] !== "string" || !(item[key] as string))) return undefined;
  if (!item.args || typeof item.args !== "object" || Array.isArray(item.args)) return undefined;
  if (!item.actor || typeof item.actor !== "object" || Array.isArray(item.actor)) return undefined;
  const actor = item.actor as Record<string, unknown>;
  if (typeof actor.id !== "string" || !actor.id || !["viewer", "operator", "foreman", "admin"].includes(String(actor.role))) return undefined;
  return {
    interfaceId: item.interfaceId as string, bindingId: item.bindingId as string,
    productionUnitId: item.productionUnitId as string, machineId: item.machineId as string,
    apiRevision: item.apiRevision as string, requestId: item.requestId as string,
    operation: item.operation as string, args: item.args as Record<string, unknown>,
    ...(typeof item.instanceRef === "string" && item.instanceRef ? { instanceRef: item.instanceRef } : {}),
    actor: { id: actor.id, role: actor.role as InteractiveInterfaceActor["role"], ...(Array.isArray(actor.scopes) && { scopes: actor.scopes.filter((scope): scope is string => typeof scope === "string") }) },
  };
};

/** Mark a queued action as accepted after the Machine explicitly accepts it.
 * This status is durable and prevents the recovery worker from dispatching the
 * same request again while the Machine completes its own work. */
export async function markInteractiveInterfaceActionAccepted(
  db: InteractiveInterfaceActionDatabase,
  requestId: string,
  now: string,
): Promise<void> {
  const run = db.query("UPDATE action_requests SET status='accepted',updated_at=? WHERE id=? AND source='interactive_interface' AND status IN ('open','claimed')")
    .run(now, `interactive-interface:${requestId}`);
  if (actionPromise(run)) await run;
}

/** Recover durable interactive-interface requests. A request is claimed before
 * dispatch, then reopened only when the Machine is unavailable. Unknown and
 * failed effects are terminal and retain the original requestId for manual
 * reconciliation. */
export async function recoverInteractiveInterfaceActions(
  db: InteractiveInterfaceActionDatabase,
  dispatch: InteractiveInterfaceActionDispatch,
  now: () => string,
  publish?: (type: string, data: Record<string, unknown>) => void | Promise<void>,
): Promise<number> {
  const recoveryNow = now();
  const staleBefore = new Date(Date.parse(recoveryNow) - 60_000).toISOString();
  const listed = db.query<{ id: string; payload: string }>("SELECT id,payload FROM action_requests WHERE source='interactive_interface' AND (status='open' OR (status='claimed' AND updated_at<=?)) ORDER BY created_at,id").all(staleBefore);
  const rows = actionPromise(listed) ? await listed : listed;
  let recovered = 0;
  for (const row of rows as Array<{ id: string; payload: string }>) {
    const claimed = db.query("UPDATE action_requests SET status='claimed',updated_at=? WHERE id=? AND source='interactive_interface' AND (status='open' OR (status='claimed' AND updated_at<=?))").run(now(), row.id, staleBefore);
    const claimResult = actionPromise(claimed) ? await claimed : claimed;
    if (typeof claimResult === "object" && claimResult && "changes" in claimResult && Number((claimResult as { changes?: unknown }).changes) !== 1) continue;
    const input = parseInteractiveInterfaceActionPayload(row.payload);
    if (!input || input.requestId !== row.id.slice("interactive-interface:".length)) {
      await recordInteractiveInterfaceActionReceipt(db, row.id.slice("interactive-interface:".length), "failed", {}, now(), "INTERACTIVE_INTERFACE_ACTION_INVALID");
      continue;
    }
    try {
      const result = await dispatch(input);
      if (result.state === "returned") {
        await recordInteractiveInterfaceActionReceipt(db, input.requestId, "returned", (result.result && typeof result.result === "object" && !Array.isArray(result.result)) ? result.result as Record<string, unknown> : { value: result.result }, now());
      } else {
        await recordInteractiveInterfaceActionReceipt(db, input.requestId, "accepted", (result.result && typeof result.result === "object" && !Array.isArray(result.result)) ? result.result as Record<string, unknown> : { value: result.result }, now());
        await markInteractiveInterfaceActionAccepted(db, input.requestId, now());
      }
      await publish?.(result.state === "accepted" ? "interactive-interface.operation.accepted" : "interactive-interface.operation.returned", {
        interfaceId: input.interfaceId, bindingId: input.bindingId, requestId: input.requestId, operation: input.operation, recovered: true,
      });
      recovered += 1;
    } catch (error) {
      const code = error instanceof FactoryError ? error.code : "MACHINE_OPERATION_UNKNOWN";
      if (["MACHINE_UNAVAILABLE", "MACHINE_INSTANCE_STALE", "MACHINE_API_STALE"].includes(code)) {
        const reopen = db.query("UPDATE action_requests SET status='open',updated_at=? WHERE id=? AND status='claimed'").run(now(), row.id);
        if (actionPromise(reopen)) await reopen;
        continue;
      }
      await recordInteractiveInterfaceActionReceipt(db, input.requestId,
        code === "MACHINE_OPERATION_UNKNOWN" || code === "MACHINE_TIMEOUT" ? "unknown" : "failed", {}, now(), code);
    }
  }
  return recovered;
}

/** Persist one interface control request in the business action queue. This is
 * deliberately separate from mcp2cli so a queued request survives an HTTP
 * response and can be claimed by a Machine/Operator worker later. */
export async function enqueueInteractiveInterfaceAction(
  db: InteractiveInterfaceActionDatabase,
  input: InteractiveInterfaceActionInput,
  now: string,
): Promise<InteractiveInterfaceInvocationResult> {
  return persistInteractiveInterfaceAction(db, input, "open", now);
}

export async function persistInteractiveInterfaceAction(
  db: InteractiveInterfaceActionDatabase,
  input: InteractiveInterfaceActionInput,
  status: "open" | "accepted" | "claimed",
  now: string,
): Promise<InteractiveInterfaceInvocationResult> {
  const actionId = `interactive-interface:${input.requestId}`;
  const existing = db.query<{ id: string; status: string }>("SELECT id,status FROM action_requests WHERE id=?").get(actionId);
  if (actionPromise(existing)) {
    const row = await existing;
    if (row) return { state: "accepted", result: { queued: true, actionId, status: row.status, replayed: true } };
  } else if (existing) {
    return { state: "accepted", result: { queued: true, actionId, status: existing.status, replayed: true } };
  }
  const payload = {
    schema: "mao.interactive-interface-action/1", interfaceId: input.interfaceId,
    bindingId: input.bindingId, productionUnitId: input.productionUnitId, machineId: input.machineId,
    ...(input.instanceRef && { instanceRef: input.instanceRef }), apiRevision: input.apiRevision,
    requestId: input.requestId, operation: input.operation, args: input.args, actor: input.actor,
  };
  const sql = db.dialect === "mysql"
    ? "INSERT IGNORE INTO action_requests(id,correlation_id,source,source_id,kind,summary,payload,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
    : db.dialect === "postgres"
      ? "INSERT INTO action_requests(id,correlation_id,source,source_id,kind,summary,payload,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING"
      : "INSERT OR IGNORE INTO action_requests(id,correlation_id,source,source_id,kind,summary,payload,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)";
  const run = db.query(sql).run(actionId, `corr:${input.requestId}`, "interactive_interface", input.requestId,
    input.operation, `交互界面控制 ${input.operation}`, actionJson(payload), status, now, now);
  if (actionPromise(run)) await run;
  return { state: "accepted", result: { queued: status === "open", actionId, status } };
}

export async function requeueInteractiveInterfaceAction(
  db: InteractiveInterfaceActionDatabase,
  requestId: string,
  now: string,
): Promise<boolean> {
  const run = db.query("UPDATE action_requests SET status='open',updated_at=? WHERE id=? AND source='interactive_interface' AND status IN ('claimed','accepted')")
    .run(now, `interactive-interface:${requestId}`);
  const result = actionPromise(run) ? await run : run;
  return typeof result === "object" && result !== null && "changes" in result
    ? Number((result as { changes?: unknown }).changes) === 1
    : true;
}

export async function getInteractiveInterfaceAction(
  db: InteractiveInterfaceActionDatabase,
  requestId: string,
): Promise<{ id: string; status: string } | undefined> {
  const row = db.query<{ id: string; status: string }>("SELECT id,status FROM action_requests WHERE id=?").get(`interactive-interface:${requestId}`);
  return (actionPromise(row) ? await row : row) ?? undefined;
}

export type InteractiveInterfaceActionRecord = {
  id: string;
  status: string;
  correlationId: string;
  input?: InteractiveInterfaceActionInput;
  receipt?: { outcome: string; result?: Record<string, unknown>; reason?: string };
};

/** Read the durable action envelope used by the Machine receipt callback. */
export async function getInteractiveInterfaceActionRecord(
  db: InteractiveInterfaceActionDatabase,
  requestId: string,
): Promise<InteractiveInterfaceActionRecord | undefined> {
  const row = db.query<{ id: string; status: string; correlation_id?: string; payload: string }>(
    "SELECT id,status,correlation_id,payload FROM action_requests WHERE id=? AND source='interactive_interface'").get(`interactive-interface:${requestId}`);
  const action = actionPromise(row) ? await row : row;
  if (!action) return undefined;
  const receipt = db.query<{ outcome: string; result?: string; reason?: string }>(
    "SELECT outcome,result,reason FROM action_receipts WHERE action_id=?").get(action.id);
  const storedReceipt = actionPromise(receipt) ? await receipt : receipt;
  let result: Record<string, unknown> | undefined;
  if (storedReceipt?.result) {
    try {
      const parsed = JSON.parse(storedReceipt.result);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) result = parsed as Record<string, unknown>;
    } catch { /* malformed historical result remains opaque */ }
  }
  return {
    id: action.id,
    status: action.status,
    correlationId: action.correlation_id ?? `corr:${requestId}`,
    ...(parseInteractiveInterfaceActionPayload(action.payload) && { input: parseInteractiveInterfaceActionPayload(action.payload) }),
    ...(storedReceipt && { receipt: { outcome: storedReceipt.outcome, ...(result && { result }), ...(storedReceipt.reason && { reason: storedReceipt.reason }) } }),
  };
}

/** Complete a previously queued interface action from a trusted dispatcher.
 * Unknown effects are recorded as failed action evidence and never replayed. */
export async function recordInteractiveInterfaceActionReceipt(
  db: InteractiveInterfaceActionDatabase,
  requestId: string,
  outcome: "accepted" | "applied" | "returned" | "no_change" | "failed" | "unknown",
  result: Record<string, unknown> = {},
  now: string,
  reason?: string,
) {
  const actionId = `interactive-interface:${requestId}`;
  const row = db.query<{ correlation_id?: string }>("SELECT correlation_id FROM action_requests WHERE id=?").get(actionId);
  if (actionPromise(row)) {
    const resolved = await row;
    if (!resolved) return undefined;
    const receiptSql = db.dialect === "mysql"
      ? "INSERT INTO action_receipts(id,correlation_id,action_id,outcome,result,reason,created_at) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE correlation_id=VALUES(correlation_id),outcome=VALUES(outcome),result=VALUES(result),reason=VALUES(reason),created_at=VALUES(created_at)"
      : db.dialect === "postgres"
        ? "INSERT INTO action_receipts(id,correlation_id,action_id,outcome,result,reason,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(action_id) DO UPDATE SET correlation_id=EXCLUDED.correlation_id,outcome=EXCLUDED.outcome,result=EXCLUDED.result,reason=EXCLUDED.reason,created_at=EXCLUDED.created_at"
        : "INSERT OR REPLACE INTO action_receipts(id,correlation_id,action_id,outcome,result,reason,created_at) VALUES (?,?,?,?,?,?,?)";
    const receipt = db.query(receiptSql).run(
      `receipt:${actionId}`, resolved.correlation_id ?? `corr:${requestId}`, actionId, outcome, actionJson(result), reason ?? null, now);
    if (actionPromise(receipt)) await receipt;
    const status = outcome === "accepted" ? "accepted" : outcome === "applied" ? "applied" : outcome === "returned" ? "resolved" : outcome === "no_change" ? "waiting_human" : outcome === "unknown" ? "unknown" : "failed";
    const updated = db.query("UPDATE action_requests SET status=?,updated_at=? WHERE id=?").run(status, now, actionId);
    if (actionPromise(updated)) await updated;
    return { actionId, outcome, status };
  }
  if (!row) return undefined;
  const receiptSql = db.dialect === "mysql"
    ? "INSERT INTO action_receipts(id,correlation_id,action_id,outcome,result,reason,created_at) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE correlation_id=VALUES(correlation_id),outcome=VALUES(outcome),result=VALUES(result),reason=VALUES(reason),created_at=VALUES(created_at)"
    : db.dialect === "postgres"
      ? "INSERT INTO action_receipts(id,correlation_id,action_id,outcome,result,reason,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(action_id) DO UPDATE SET correlation_id=EXCLUDED.correlation_id,outcome=EXCLUDED.outcome,result=EXCLUDED.result,reason=EXCLUDED.reason,created_at=EXCLUDED.created_at"
      : "INSERT OR REPLACE INTO action_receipts(id,correlation_id,action_id,outcome,result,reason,created_at) VALUES (?,?,?,?,?,?,?)";
  const receipt = db.query(receiptSql).run(
    `receipt:${actionId}`, row.correlation_id ?? `corr:${requestId}`, actionId, outcome, actionJson(result), reason ?? null, now);
  if (actionPromise(receipt)) await receipt;
  const status = outcome === "accepted" ? "accepted" : outcome === "applied" ? "applied" : outcome === "returned" ? "resolved" : outcome === "no_change" ? "waiting_human" : outcome === "unknown" ? "unknown" : "failed";
  const updated = db.query("UPDATE action_requests SET status=?,updated_at=? WHERE id=?").run(status, now, actionId);
  if (actionPromise(updated)) await updated;
  return { actionId, outcome, status };
}

export function interactiveInterfaceSnapshot(projection: InteractiveInterfaceProjection, bindings: InteractiveInterfaceHttpBinding[]) {
  const runtime = projection.runtime;
  const observed = runtime?.observedStatus === "declared"
    ? "starting"
    : runtime?.observedStatus ?? (projection.desiredStatus === "running" ? "starting" : "stopped");
  return {
    interfaceId: projection.id,
    name: projection.name,
    ...(projection.description && { description: projection.description }),
    lifecycle: projection.status,
    status: observed,
    observed,
    ...(projection.activeReleaseId && { releaseId: projection.activeReleaseId }),
    generation: runtime ? String(runtime.generation) : "0",
    ...(runtime?.observedStatus === "ready" && runtime.publicEndpoint ? { publicEndpoint: runtime.publicEndpoint } : {}),
    bindings,
    state: projection.metadata,
    updatedAt: runtime?.updatedAt ?? projection.updatedAt,
  } as const;
}

export function interactiveInterfaceBridgeSnapshot(snapshot: InteractiveInterfaceHttpSnapshot): BridgeSnapshot {
  return {
    interfaceId: snapshot.interfaceId,
    name: snapshot.name,
    status: snapshot.status,
    updatedAt: snapshot.updatedAt,
    ...(snapshot.publicEndpoint && { publicEndpoint: snapshot.publicEndpoint }),
    state: snapshot.state,
    bindings: snapshot.bindings.map(binding => ({
      bindingId: binding.bindingId,
      productionUnitId: binding.productionUnitId,
      machineId: binding.machineId,
      machineName: binding.machineName,
      status: binding.health,
      access: binding.access,
      required: binding.required,
      ...(binding.instanceRef && { instanceRef: binding.instanceRef }),
      apiRevision: binding.apiRevision ?? "current",
      label: binding.productionUnitName,
      metadata: { businessSystemId: binding.businessSystemId },
    })),
  };
}

export const interactiveInterfaceReadOperation = (operation: string) =>
  /^(?:read|get|list|status|inspect|refresh|health(?:[.:_-]check)?)$/i.test(operation)
  || /(?:^|[.:_-])(?:read|get|list|status|inspect|refresh|health(?:[.:_-]check)?)(?:$|[.:_-])/i.test(operation);

export type InteractiveInterfaceOperationInput = {
  interfaceId: string;
  requestId: string;
  operation: string;
  args?: Record<string, unknown>;
  bindingId?: string;
  productionUnitId?: string;
  machineId?: string;
  instanceRef?: string;
  apiRevision?: string;
};

export type InteractiveInterfaceOperationContext = {
  snapshot: InteractiveInterfaceHttpSnapshot;
  actor: InteractiveInterfaceHttpActor;
  ledger?: Mcp2CliLedger;
  now?: () => string;
  publish: (type: string, data: Record<string, unknown>) => void | Promise<void>;
  /** Optional durable dispatcher. The control plane owns the action queue and
   * may attach an approved Machine/Operator worker. When omitted, the
   * operation is still durably accepted by the caller, never reported as a
   * completed Machine effect. */
  dispatch?: (input: {
    interfaceId: string;
    bindingId: string;
    productionUnitId: string;
    machineId: string;
    instanceRef?: string;
    apiRevision: string;
    requestId: string;
    operation: string;
    args: Record<string, unknown>;
    actor: InteractiveInterfaceActor;
  }) => Promise<unknown | InteractiveInterfaceInvocationResult>;
  enqueue?: (input: {
    interfaceId: string;
    bindingId: string;
    productionUnitId: string;
    machineId: string;
    instanceRef?: string;
    apiRevision: string;
    requestId: string;
    operation: string;
    args: Record<string, unknown>;
    actor: InteractiveInterfaceActor;
  }) => Promise<unknown | InteractiveInterfaceInvocationResult>;
};

export async function executeInteractiveInterfaceOperation(
  input: InteractiveInterfaceOperationInput,
  context: InteractiveInterfaceOperationContext,
): Promise<InteractiveInterfaceExecuteResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/.test(input.requestId)
    || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/.test(input.operation)) {
    throw new FactoryError("INTERACTIVE_INTERFACE_OPERATION_INVALID", "交互界面操作标识无效");
  }
  const args = input.args ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new FactoryError("INTERACTIVE_INTERFACE_ARGS_INVALID", "交互界面操作参数必须是对象");
  }
  if (interactiveInterfaceReadOperation(input.operation) && !input.bindingId) {
    return { state: "returned", receiptId: input.requestId, result: context.snapshot };
  }
  if (!input.bindingId || !input.productionUnitId || !input.machineId || !input.apiRevision) {
    throw new FactoryError("INTERACTIVE_INTERFACE_OPERATION_INVALID", "绑定操作必须携带 bindingId、productionUnitId、machineId 和 apiRevision");
  }
  const bridgeSnapshot = interactiveInterfaceBridgeSnapshot(context.snapshot);
  const ledger = context.ledger;
  if (ledger) await ledger.open();
  const bridge = new InteractiveInterfaceBridge({
    ledger,
    owner: actor => `interactive-interface:${actor.id}`,
    transport: {
      snapshot: async () => bridgeSnapshot,
      invoke: async invoke => {
        const dispatchInput = { ...invoke, bindingId: invoke.binding.bindingId };
        const dispatched = context.dispatch
          ? await context.dispatch(dispatchInput)
          : context.enqueue ? await context.enqueue(dispatchInput) : undefined;
        if (dispatched === undefined) {
          throw new FactoryError("INTERACTIVE_INTERFACE_MACHINE_DISPATCH_UNAVAILABLE", "交互界面没有可用的 Machine 分派器");
        }
        const normalized = dispatched && typeof dispatched === "object" && !Array.isArray(dispatched)
          && ((dispatched as Record<string, unknown>).state === "accepted" || (dispatched as Record<string, unknown>).state === "returned")
          ? dispatched as InteractiveInterfaceInvocationResult
          : { state: "returned" as const, result: dispatched };
        await context.publish(normalized.state === "accepted"
          ? "interactive-interface.operation.accepted"
          : "interactive-interface.operation.returned", {
          interfaceId: invoke.interfaceId,
          bindingId: invoke.binding.bindingId,
          productionUnitId: invoke.productionUnitId,
          machineId: invoke.machineId,
          ...(invoke.instanceRef && { instanceRef: invoke.instanceRef }),
          apiRevision: invoke.apiRevision,
          requestId: invoke.requestId,
          operation: invoke.operation,
          actor: invoke.actor.id,
          ...(context.now ? { completedAt: context.now() } : {}),
        });
        return normalized;
      },
    },
    authorize: ({ actor, binding, operation }) => {
      if (interactiveInterfaceReadOperation(operation)) return true;
      if (actor.role === "viewer") return false;
      return binding.access === "control";
    },
  });
  return bridge.execute({
    interfaceId: input.interfaceId,
    bindingId: input.bindingId,
    productionUnitId: input.productionUnitId,
    machineId: input.machineId,
    ...(input.instanceRef && { instanceRef: input.instanceRef }),
    apiRevision: input.apiRevision,
    requestId: input.requestId,
    operation: input.operation,
    args,
    actor: context.actor,
  });
}

export function interactiveInterfaceOperationResult(requestId: string, operation: string, snapshot: InteractiveInterfaceHttpSnapshot) {
  if (interactiveInterfaceReadOperation(operation)) {
    return { kind: "read" as const, state: "returned" as const, receiptId: requestId, result: snapshot };
  }
  return { kind: "control" as const, state: "accepted" as const, receiptId: requestId,
    result: { queued: true, operation, interfaceId: snapshot.interfaceId } };
}

export function interactiveInterfaceErrorStatus(code: string): number {
  if (/FORBIDDEN|CONTROL_FORBIDDEN|AUTHZ_DENIED/i.test(code)) return 403;
  if (/NOT_FOUND/i.test(code)) return 404;
  if (/STALE|MISMATCH|BLOCKED|UNAVAILABLE|CONFLICT|RECONCILIATION_REQUIRED/i.test(code)) return 409;
  if (/UNKNOWN|TRANSPORT|COMMIT|LEASE/i.test(code)) return 502;
  return 400;
}
