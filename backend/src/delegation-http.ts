import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import type { ProfessorRuntime, ProfessorRuntimeWorker } from "./professor-runtime";
import { deliverProfessorMessage, listProfessorMessages } from "./professor-message-service";

type Principal = {
  role?: string; principalId?: string; principalKind?: string; professorId?: string;
  projects?: ReadonlySet<string>; scoped?: boolean;
};
type Respond = (body: unknown, status?: number) => Response;

const reads = new Set(["inbox", "outbox", "search", "get", "reply", "lineage", "context", "evidence", "history", "receipt", "stale"]);
const writes = new Map([
  ["create", ["recipientPrincipalId", "body", "dependencies", "workItemId", "dispatch"]],
  ["followup", ["delegationId", "replyId", "question", "dispatch"]],
  ["cancel", ["delegationId", "generation"]],
  ["dispatch", ["delegationId", "generation"]],
]);
const hostFields = [
  "actor", "principal", "principalId", "principalKind", "senderId", "recipientId", "senderPrincipalKind",
  "senderRunId", "recipientRunId", "runId", "runSnapshotDigest", "leaseToken", "professorRunId",
  "externalGit", "grant", "capabilities", "permissionDigest", "projectIds", "projects", "role",
];
const hasText = (value: unknown) => typeof value === "string" && value.trim().length > 0;

function delegationError(respond: Respond, error: unknown) {
  const code = error instanceof Error && /^(DELEGATION_[A-Z_]{1,80}|COMMAND_REVISION_CONFLICT|PROFESSOR_MESSAGE_PARTICIPANTS_INVALID)$/.test(error.message)
    ? error.message : "DELEGATION_REQUEST_FAILED";
  const status = /FORBIDDEN|SCOPE|DENIED/.test(code) ? 403 : /NOT_FOUND/.test(code) ? 404
    : /CONFLICT|FENCED|STALE|EXPIRED|CYCLE/.test(code) ? 409 : /UNAVAILABLE/.test(code) ? 503
    : code === "DELEGATION_REQUEST_FAILED" ? 500 : 400;
  return respond({ code }, status);
}

/** Preserve the pre-mailbox message API without a second sender or body source. */
export async function handleProfessorMessageHttp(request: Request, professorId: string, principal: Principal,
  repository: ProfessorDevelopmentRepository, respond: Respond, now: string) {
  if (!professorId) return respond({ code: "PROFESSOR_ID_REQUIRED" }, 400);
  if (!["GET", "POST"].includes(request.method)) return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  const role = principal.role;
  const principalId = role === "professor" ? principal.professorId : principal.principalId;
  if (!principalId || !role || !["admin", "foreman", "professor"].includes(role)) return respond({ code: "DELEGATION_FORBIDDEN" }, 403);
  const actor = { role, principalId, principalKind: principal.principalKind, professorId: principal.professorId,
    scoped: principal.scoped, projects: principal.projects ? [...principal.projects] : undefined };
  try {
    let response: Response;
    if (request.method === "GET") {
      const projectId = new URL(request.url).searchParams.get("projectId") || undefined;
      response = respond(await listProfessorMessages(repository, actor, professorId, projectId));
    } else {
      const input = await request.json().catch(() => null) as Record<string, unknown> | null;
      if (!input || typeof input.projectId !== "string" || !input.projectId.trim()) return respond({ code: "DELEGATION_REQUEST_INVALID" }, 400);
      if (Object.keys(input).some(key => !["body", "message", "projectId", "requestId", "idempotencyKey"].includes(key))) return respond({ code: "DELEGATION_FORBIDDEN" }, 403);
      const idempotencyKey = input.requestId ?? input.idempotencyKey;
      if (idempotencyKey !== undefined && typeof idempotencyKey !== "string") return respond({ code: "DELEGATION_REQUEST_INVALID" }, 400);
      response = respond(await deliverProfessorMessage(repository, actor, professorId, input.body ?? input.message,
        { projectId: input.projectId, idempotencyKey, now }), 201);
    }
    response.headers.set("cache-control", "private, no-store");
    return response;
  } catch (error) { return delegationError(respond, error); }
}

/** Shared sync and async boundary. The host owns the sender, run and lease.
 * A caller can enqueue work without launching a Harness session. Only a
 * dispatch command or an explicit dispatch flag may invoke a worker. */
export async function handleDelegationHttp(
  request: Request, relative: string, principal: Principal, repository: ProfessorDevelopmentRepository,
  respond: Respond, runtime?: ProfessorRuntime, worker?: ProfessorRuntimeWorker,
): Promise<Response | undefined> {
  if (!relative.startsWith("/delegations/")) return;
  const action = relative.slice("/delegations/".length);
  const fields = writes.get(action);
  const write = fields !== undefined;
  if (!write && !reads.has(action)) return respond({ code: "DELEGATION_ROUTE_NOT_FOUND" }, 404);
  if (request.method !== (write ? "POST" : "GET")) return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  const deny = () => respond({ code: "DELEGATION_FORBIDDEN" }, 403);
  const invalid = () => respond({ code: "DELEGATION_REQUEST_INVALID" }, 400);
  const role = principal.role;
  const humanReader = !write && principal.scoped && principal.principalKind === "human" && (role === "user" || role === "viewer");
  if (!role || (!humanReader && !["admin", "foreman", "professor"].includes(role))) return deny();
  const principalId = role === "professor" ? principal.professorId : principal.principalId;
  if (!principalId) return deny();
  const search = new URL(request.url).searchParams;
  if (write && search.size) return invalid();
  const payload = write ? await request.json().catch(() => null) : Object.fromEntries(search);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return invalid();
  const args = payload as Record<string, unknown>;
  if (!write && search.size !== Object.keys(args).length) return invalid();
  if (fields ? Object.keys(args).some(field => field !== "projectId" && field !== "requestId" && !fields.includes(field))
    : hostFields.some(field => Object.hasOwn(args, field))) return deny();
  if (typeof args.projectId !== "string" || !args.projectId.trim() || args.projectId !== args.projectId.trim()) return invalid();
  if (principal.scoped && !principal.projects?.has("*") && !principal.projects?.has(args.projectId)) return deny();
  if (role === "professor" && (action === "inbox" || action === "outbox") && args.professorId && args.professorId !== principalId) return deny();
  if (write && !hasText(args.requestId)) return invalid();
  if (action === "create" && (!hasText(args.body) || !hasText(args.recipientPrincipalId)
    || args.dependencies !== undefined && !Array.isArray(args.dependencies))) return invalid();
  if (action === "followup" && (!hasText(args.delegationId) || !hasText(args.replyId) || !hasText(args.question))) return invalid();
  if (action === "dispatch" || action === "cancel") {
    if (!hasText(args.delegationId) || !Number.isSafeInteger(args.generation) || Number(args.generation) < 1) return invalid();
  } else if (args.generation !== undefined) return deny();
  if (args.dispatch !== undefined && (!["create", "followup"].includes(action) || typeof args.dispatch !== "boolean")) return invalid();
  const dispatch = action === "dispatch" || args.dispatch === true;
  if (dispatch && (!runtime || !worker)) return respond({ code: "DELEGATION_WORKER_UNAVAILABLE" }, 503);
  delete args.dispatch;
  if (!write) for (const key of ["limit", "depth"]) {
    if (args[key] === undefined) continue;
    if (!/^\d+$/.test(String(args[key])) || !Number.isSafeInteger(Number(args[key]))) return invalid();
    args[key] = Number(args[key]);
  }
  const actor = {
    role, principalId, principalKind: principal.principalKind, professorId: principal.professorId,
    projectId: args.projectId, scoped: principal.scoped, projects: principal.projects ? [...principal.projects] : undefined,
  };
  try {
    const { delegationCommand } = await import("./delegation-service");
    const result = await delegationCommand(repository, actor, "delegation." + action, args, {
      ...(dispatch && runtime && worker ? { dispatch: (id: string) => runtime.dispatchDelegation(id, worker) } : {}),
      ...(runtime && action === "cancel" ? { cancel: async (id, generation, record) => { await runtime.cancel(id, generation, record); } } : {}),
    });
    const response = respond(result);
    response.headers.set("cache-control", "private, no-store");
    return response;
  } catch (error) { return delegationError(respond, error); }
}
