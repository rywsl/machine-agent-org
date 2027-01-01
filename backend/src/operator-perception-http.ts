import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { OperatorPerceptionRegistry, projectPerceptionStructure, projectScriptBinding, type OperatorPerceptionHost } from "./operator-perception-registry";

type Principal = { role?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
export type OperatorPerceptionHttpOptions = { host?: OperatorPerceptionHost; registry?: OperatorPerceptionRegistry; clock?: import("./legacy/foundation").Clock; uuid?: () => string };
const idOf = (value: string) => decodeURIComponent(value);
const readBody = async (request: Request): Promise<Record<string, unknown>> => {
  const value = await request.json().catch(() => ({}));
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
const allowed = (principal: Principal, projectId?: string) => !projectId || !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId));
const writable = (principal: Principal) => principal.role === "admin" || principal.role === "foreman" || principal.role === "professor";
const databaseOf = (repository: ProfessorDevelopmentRepository) => (repository as unknown as { db: import("./state-database").StateDatabase | import("./state-database").AsyncStateDatabase }).db;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const receiptProjection = (row: Record<string, unknown>) => {
  let payload: Record<string, unknown> = {};
  if (typeof row.payload === "string") { try { const value = JSON.parse(row.payload); if (value && typeof value === "object" && !Array.isArray(value)) payload = value as Record<string, unknown>; } catch { /* redacted projection remains available */ } }
  return { id: row.id, projectId: row.project_id ?? null, runId: row.run_id, step: row.step, attempt: row.attempt,
    effectState: row.effect_state, outputDigest: row.output_digest, errorClass: row.error_class, reconcileReceipt: row.reconcile_receipt,
    operationId: typeof payload.operationId === "string" ? payload.operationId : null,
    structureRevisionId: typeof payload.structureRevisionId === "string" ? payload.structureRevisionId : null,
    bindingId: typeof payload.bindingId === "string" ? payload.bindingId : null,
    createdAt: row.created_at, updatedAt: row.updated_at };
};

/** Canonical Operator perception registry routes. This module owns no caller-provided structure facts. */
export async function handleOperatorPerceptionHttp(request: Request, pathname: string, principal: Principal, repository: ProfessorDevelopmentRepository,
  respond: Respond, prefix: "/api/v1" | "/api/async", options: OperatorPerceptionHttpOptions = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/development/`)) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const capture = /^\/development\/machines\/([^/]+)\/perception-structures\/capture$/.exec(relative);
  const machineStructures = /^\/development\/machines\/([^/]+)\/perception-structures$/.exec(relative);
  const structure = /^\/development\/perception-structures\/([^/]+)$/.exec(relative);
  const scriptBindings = /^\/development\/script-versions\/([^/]+)\/perception-bindings$/.exec(relative);
  const binding = /^\/development\/perception-bindings\/([^/]+)$/.exec(relative);
  const receipts = /^\/development\/receipts\/([^/]+)$/.exec(relative);
  const structureReceipts = /^\/development\/perception-structures\/([^/]+)\/receipts$/.exec(relative);
  if (!capture && !machineStructures && !structure && !scriptBindings && !binding && !receipts && !structureReceipts) return undefined;
  const registry = options.registry ?? new OperatorPerceptionRegistry(databaseOf(repository), { clock: options.clock, uuid: options.uuid, host: options.host });
  try {
    if (capture) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      if (!writable(principal)) return respond({ code: "FORBIDDEN_ROLE" }, 403);
      const body = await readBody(request);
      const result = await registry.capture({ machineId: idOf(capture[1]), principal, expectedMachineRevision: body.expectedMachineRevision === undefined ? undefined : Number(body.expectedMachineRevision), operationId: typeof body.operationId === "string" ? body.operationId : typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined, intent: typeof body.intent === "string" ? body.intent : undefined });
      if (!allowed(principal, String((result.structure as Record<string, unknown>).projectId ?? "") || undefined)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return respond(result, result.duplicate ? 200 : 201);
    }
    if (machineStructures) {
      const machineId = idOf(machineStructures[1]);
      if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const rows = await registry.listStructures(machineId);
      const visible = rows.filter(row => allowed(principal, row.projectId)).map(projectPerceptionStructure);
      return respond(visible);
    }
    if (structure) {
      const revisionId = idOf(structure[1]);
      const row = await registry.getStructure(revisionId);
      if (!row) return respond({ code: "PERCEPTION_STRUCTURE_NOT_FOUND" }, 404);
      if (!allowed(principal, row.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      return respond(projectPerceptionStructure(row));
    }
    if (structureReceipts) {
      if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const revisionId = idOf(structureReceipts[1]);
      const row = await registry.getStructure(revisionId);
      if (!row) return respond({ code: "PERCEPTION_STRUCTURE_NOT_FOUND" }, 404);
      if (!allowed(principal, row.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const rows = await repository.list("mao_action_receipts", "project_id=?", [row.projectId ?? ""]);
      return respond(rows.filter(item => JSON.stringify(item.payload).includes(revisionId)).map(item => receiptProjection({
        id: item.id, project_id: row.projectId ?? null, run_id: item.payload.runId, step: item.payload.step, attempt: item.payload.attempt,
        effect_state: item.payload.effectState, output_digest: item.payload.outputDigest, error_class: item.payload.errorClass,
        reconcile_receipt: item.payload.reconcileReceipt, payload: JSON.stringify(item.payload), created_at: item.createdAt, updated_at: item.updatedAt,
      })));
    }
    if (scriptBindings) {
      const scriptVersionId = idOf(scriptBindings[1]);
      if (method === "GET") {
        const rows = await registry.listBindings(scriptVersionId);
        return respond(rows.filter(row => allowed(principal, row.projectId)).map(projectScriptBinding));
      }
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      if (!writable(principal)) return respond({ code: "FORBIDDEN_ROLE" }, 403);
      const body = await readBody(request);
      const structureRevisionId = typeof body.structureRevisionId === "string" ? body.structureRevisionId : "";
      if (!structureRevisionId) return respond({ code: "PERCEPTION_STRUCTURE_REQUIRED" }, 400);
      const structureRow = await registry.getStructure(structureRevisionId);
      if (!structureRow) return respond({ code: "PERCEPTION_STRUCTURE_NOT_FOUND" }, 404);
      if (!allowed(principal, structureRow.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const result = await registry.bind({ scriptVersionId, entry: String(body.entry ?? ""), structureRevisionId, requiredLabels: Array.isArray(body.requiredLabels) ? body.requiredLabels.filter((item): item is string => typeof item === "string") : [], verifiedBy: principal.professorId ?? principal.role ?? "host", operationId: typeof body.operationId === "string" ? body.operationId : typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined });
      if (!allowed(principal, String((result.binding as Record<string, unknown>).projectId ?? "") || undefined)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return respond(result, result.duplicate ? 200 : 201);
    }
    if (binding) {
      if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const row = await registry.getBinding(idOf(binding[1]));
      if (!row) return respond({ code: "PERCEPTION_BINDING_NOT_FOUND" }, 404);
      if (!allowed(principal, row.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return respond(projectScriptBinding(row));
    }
    if (receipts) {
      if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const row = await repository.get("mao_action_receipts", idOf(receipts[1]));
      if (!row) return respond({ code: "PERCEPTION_RECEIPT_NOT_FOUND" }, 404);
      if (!allowed(principal, row.payload.projectId ? String(row.payload.projectId) : undefined)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return respond(receiptProjection({
        id: row.id, project_id: row.payload.projectId ?? null, run_id: row.payload.runId, step: row.payload.step, attempt: row.payload.attempt,
        effect_state: row.payload.effectState, output_digest: row.payload.outputDigest, error_class: row.payload.errorClass,
        reconcile_receipt: row.payload.reconcileReceipt, payload: JSON.stringify(row.payload), created_at: row.createdAt, updated_at: row.updatedAt,
      }));
    }
  } catch (error) {
    return respond({ code: error instanceof Error ? error.message : "PERCEPTION_REGISTRY_FAILED" }, 409);
  }
  return undefined;
}
