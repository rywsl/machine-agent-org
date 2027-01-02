import { persistDiagnostic, diagnosticCategories, type DiagnosticCategory } from "./diagnostic";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
type Principal = { role?: string; principalId?: string; principalKind?: string; projects?: ReadonlySet<string>; scoped?: boolean };
export async function handleDiagnosticHttp(request: Request, pathname: string, principal: Principal, repo: ProfessorDevelopmentRepository, respond: (body: unknown, status?: number) => Response, prefix: "/api/v1" | "/api/async") {
  if (!pathname.startsWith(`${prefix}/diagnostics`)) return undefined;
  const allowedRole = ["admin", "foreman", "professor", "user", "human", "service"].includes(String(principal.role));
  if (!allowedRole || !principal.principalId) return respond({ code: "DIAGNOSTIC_FORBIDDEN" }, 403);
  const url = new URL(request.url); let projectId = url.searchParams.get("projectId") ?? undefined;
  let input: Record<string, unknown> | null = null;
  if (request.method === "POST") input = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!projectId && typeof input?.projectId === "string") projectId = input.projectId;
  if (projectId && principal.scoped && !principal.projects?.has("*") && !principal.projects?.has(projectId)) return respond({ code: "DIAGNOSTIC_SCOPE_FORBIDDEN" }, 403);
  if (request.method === "GET") {
    if (!projectId) return respond({ code: "DIAGNOSTIC_PROJECT_REQUIRED" }, 400);
    const rows = await repo.list("diagnostic_envelopes", "project_id=?", [projectId]);
    return respond({ items: rows.map(row => row.payload) });
  }
  if (request.method !== "POST" || !projectId) return respond({ code: "DIAGNOSTIC_REQUEST_INVALID" }, 400);
  
  if (!input || input.projectId !== projectId || typeof input.source !== "string" || typeof input.code !== "string" || !diagnosticCategories.includes(input.category as DiagnosticCategory)) return respond({ code: "DIAGNOSTIC_REQUEST_INVALID" }, 400);
  try { return respond(await persistDiagnostic(repo, { ...input, projectId, source: principal.principalId } as never), 201); }
  catch (error) { return respond({ code: error instanceof Error ? error.message : "DIAGNOSTIC_REQUEST_FAILED" }, 400); }
}
