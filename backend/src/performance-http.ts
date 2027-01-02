import { sanitizeDelegationMetadata } from "./delegation-service";
import { perfOperations } from "./performance-contract";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";

type Principal = {
  role?: string;
  principalId?: string;
  principalKind?: string;
  professorId?: string;
  projects?: ReadonlySet<string>;
  scoped?: boolean;
};
type Respond = (body: unknown, status?: number) => Response;

const identifier = (value: unknown): value is string => typeof value === "string" &&
  value.length > 0 && value.length <= 1024 && value.trim() === value && !/[\x00-\x1f]/.test(value);

function errorStatus(code: string) {
  if (code === "PERF_REQUEST_FAILED") return 500;
  if (/FORBIDDEN|DENIED|SCOPE|PERMISSION|GRANT_REQUIRED/.test(code)) return 403;
  if (/NOT_FOUND/.test(code)) return 404;
  if (/CONFLICT|FENCED|STALE|EXPIRED|LOCKED|UNAPPROVED|INCOMPATIBLE|RECONCILE_REQUIRED|BLOCKED|UNKNOWN_EFFECT/.test(code)) return 409;
  if (/UNAVAILABLE/.test(code)) return 503;
  return 400;
}

/** Both server prefixes use the same catalog as the Harness. Actor identity and
 * run leases come from the host. A runId in a query identifies benchmark data. */
export async function handlePerformanceHttp(
  request: Request, relative: string, principal: Principal, repository: ProfessorDevelopmentRepository, respond: Respond,
  dispatch?: (delegationId: string) => void | Promise<void>,
): Promise<Response | undefined> {
  if (!relative.startsWith("/performance/")) return;
  const reply = (value: unknown, status = 200) => {
    const response = respond(value, status);
    response.headers.set("cache-control", "private, no-store");
    return response;
  };
  const invalid = () => reply({ code: "PERF_REQUEST_INVALID" }, 400);
  const denied = () => reply({ code: "PERF_FORBIDDEN" }, 403);
  const op = "perf." + relative.slice("/performance/".length);
  const contract = perfOperations[op];
  if (!contract) return reply({ code: "PERF_ROUTE_NOT_FOUND" }, 404);
  if (request.method !== (contract.write ? "POST" : "GET")) return reply({ code: "METHOD_NOT_ALLOWED" }, 405);

  const { role, principalKind, professorId, scoped, projects } = principal;
  const principalId = role === "professor" ? professorId : principal.principalId;
  const human = principalKind === "human" && !professorId && (role === "admin" ||
    scoped && (role === "user" || role === "viewer" && !contract.write));
  if (!role || !identifier(principalId) || (!human && role !== "foreman" && role !== "professor") ||
      (role !== "professor" && professorId)) return denied();

  const query = new URL(request.url).searchParams;
  if (contract.write && query.size) return invalid();
  const raw = contract.write ? await request.json().catch(() => null) : Object.fromEntries(query);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
  const args = raw as Record<string, unknown>;
  if (!contract.write && query.size !== Object.keys(args).length) return invalid();
  const allowed = new Set([...contract.required, ...contract.optional]);
  if (Object.keys(args).some(key => !allowed.has(key))) return denied();
  if (contract.required.some(key => !Object.hasOwn(args, key) || args[key] == null)) return invalid();
  const projectId = args.projectId;
  if (!identifier(projectId) || contract.write && !identifier(args.requestId)) return invalid();
  if (scoped && !projects?.has("*") && !projects?.has(projectId)) return denied();
  if (Object.entries(args).some(([key, value]) => key.endsWith("Id") && !identifier(value))) return invalid();
  if (["title", "description", "rationale", "reason", "environment", "workload", "subjectType"].some(key =>
    args[key] !== undefined && (typeof args[key] !== "string" || contract.required.includes(key) && !args[key].trim()))) return invalid();
  if (["mandatory", "enabled", "autoClaim", "autoSwitch"].some(key =>
    args[key] !== undefined && typeof args[key] !== "boolean")) return invalid();
  if (args.limit !== undefined) {
    if (!/^\d+$/.test(String(args.limit)) || !Number.isSafeInteger(Number(args.limit)) || Number(args.limit) < 1) return invalid();
    args.limit = Number(args.limit);
  }
  if (["perf.benchmark", "perf.verify"].includes(op) && args.environment !== undefined &&
      args.environment !== "development" && args.environment !== "test") {
    return reply({ code: "PERFORMANCE_ENVIRONMENT_FORBIDDEN" }, 403);
  }
  for (const key of ["expectedRevision", "generation", "subjectRevision"]) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) return invalid();
  }

  try {
    // Reject secret-bearing input instead of persisting a changed workload under
    // the caller's request ID. Redact projections of previously archived rows.
    if (JSON.stringify(sanitizeDelegationMetadata(args)) !== JSON.stringify(args)) return invalid();
    const { performanceCommand } = await import("./performance-service");
    const result = await performanceCommand(repository, {
      role, principalId, principalKind: role === "professor" ? "agent" : principalKind,
      professorId, projectId, scoped, projects: projects ? [...projects] : undefined,
    }, op, args, op === "perf.patrol" && dispatch ? { dispatch } : {});
    return reply(sanitizeDelegationMetadata(result));
  } catch (error) {
    const code = error instanceof Error && /^(?:(?:PERF|PERFORMANCE|HUMAN_LOCK|REVIEW|BENCHMARK)_[A-Z0-9_]{1,96}|COMMAND_REVISION_CONFLICT)$/.test(error.message)
      ? error.message : "PERF_REQUEST_FAILED";
    return reply({ code }, errorStatus(code));
  }
}
