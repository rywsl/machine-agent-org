import { reviewAdversarial, type AdversarialReviewInput } from "./adversarial-review";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import type { ReviewSubjectType } from "./unified-review";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
const bodyOf = async (request: Request) => {
  const value = await request.json().catch(() => null);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
};
const allowed = (principal: Principal, projectId: string) =>
  ["professor", "foreman"].includes(String(principal.role)) &&
  (!principal.scoped || principal.role === "foreman" || principal.projects?.has("*") || principal.projects?.has(projectId));
const actor = (principal: Principal) => ({
  principalId: principal.role === "professor" ? principal.professorId : principal.principalId,
  principalKind: principal.role === "foreman" ? "foreman" : "professor",
});

export async function handleAdversarialReviewHttp(
  request: Request, relative: string, principal: Principal, repository: ProfessorDevelopmentRepository,
  respond: Respond, prefix: "/api/v1" | "/api/async",
): Promise<Response | undefined> {
  const route = /^\/review\/adversarial(?:\/([^/]+))?$/.exec(relative);
  if (!route) return undefined;
  if (request.method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  const input = await bodyOf(request);
  if (!input) return respond({ code: "ADVERSARIAL_REQUEST_INVALID" }, 400);
  const projectId = typeof input.projectId === "string" ? input.projectId : "";
  if (!allowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
  const identity = actor(principal);
  if (!identity.principalId || identity.principalId !== undefined && (input.principalId !== undefined || input.principalKind !== undefined))
    return respond({ code: "ADVERSARIAL_PRINCIPAL_FORBIDDEN" }, 403);
  try {
    const review = await reviewAdversarial(repository, {
      projectId, subjectType: String(input.subjectType) as ReviewSubjectType, subjectId: String(input.subjectId),
      subjectRevision: Number(input.subjectRevision), principalId: identity.principalId, principalKind: identity.principalKind,
      requestId: typeof input.requestId === "string" ? input.requestId : "", findings: Array.isArray(input.findings) ? input.findings as any[] : [],
      criteria: input.criteria, publisherPrincipalId: typeof input.publisherPrincipalId === "string" ? input.publisherPrincipalId : undefined,
      workItemRevision: input.workItemRevision === undefined ? undefined : Number(input.workItemRevision),
    });
    return respond({ review }, 201);
  } catch (error) {
    const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "ADVERSARIAL_REQUEST_INVALID";
    const status = /FORBIDDEN|PRINCIPAL/.test(code) ? 403 : /STALE|CONFLICT|LOCK|REWORK/.test(code) ? 409 : 400;
    return respond({ code }, status);
  }
}
