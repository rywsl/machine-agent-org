import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { createProductionCandidate, type FactoryReleasePipeline, type QaVerificationEvidence } from "./factory-release-pipeline";

type Principal = { role?: string; principalId?: string; professorId?: string; scoped?: boolean; projects?: ReadonlySet<string> };
type Respond = (body: unknown, status?: number) => Response;
const actor = (principal: Principal) => principal.principalId ?? principal.professorId ?? principal.role ?? "unknown";
const bodyOf = async (request: Request): Promise<Record<string, unknown>> => { const value = await request.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const allowed = (principal: Principal) => principal.role === "admin" || principal.role === "foreman" || principal.role === "professor";
const projectAllowed = (principal: Principal, projectId: string) => !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId));

/** Optional HTTP adapter for the durable release pipeline. The app mounts it only when a host-owned pipeline is supplied. */
export async function handleFactoryReleasePipelineHttp(request: Request, pathname: string, principal: Principal, pipeline: FactoryReleasePipeline | undefined, respond: Respond, prefix: "/api/v1" | "/api/async"): Promise<Response | undefined> {
  if (!pipeline || !pathname.startsWith(`${prefix}/`) || !allowed(principal)) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const candidateCreate = /^\/development\/projects\/([^/]+)\/release\/candidates$/.exec(relative);
  const candidateAction = /^\/development\/release\/candidates\/([^/]+)\/(verify|approve|publish)$/.exec(relative);
  const reconcile = /^\/development\/release\/publications\/([^/]+)\/reconcile$/.exec(relative);
  const emergency = /^\/development\/release\/emergency$/.exec(relative);
  if (!candidateCreate && !candidateAction && !reconcile && !emergency) return undefined;
  try {
    if (candidateCreate) {
      const projectId = decodeURIComponent(candidateCreate[1]!);
      if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const input = await bodyOf(request);
      const candidate = createProductionCandidate({ ...(input as never), id: typeof input.id === "string" ? input.id : `candidate:${crypto.randomUUID()}`, projectId, createdBy: actor(principal), createdAt: new Date().toISOString() });
      await pipeline.create(candidate);
      return respond({ candidate }, 201);
    }
    if (candidateAction) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const candidateId = decodeURIComponent(candidateAction[1]!);
      const input = await bodyOf(request);
      const evidence = input.evidence as QaVerificationEvidence;
      if (!evidence || typeof evidence !== "object") return respond({ code: "RELEASE_QA_EVIDENCE_REQUIRED" }, 400);
      if (candidateAction[2] === "verify") return respond({ candidate: await pipeline.verify(candidateId, evidence) });
      if (candidateAction[2] === "approve") return respond(await pipeline.approve(candidateId, { approverId: actor(principal), approverRole: principal.role ?? "", at: new Date().toISOString() }, evidence));
      return respond({ publication: await pipeline.publish(candidateId, String(input.requestId ?? crypto.randomUUID()), String(input.leaseToken ?? "")) }, 202);
    }
    if (reconcile) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const input = await bodyOf(request);
      return respond({ publication: await pipeline.reconcile(decodeURIComponent(reconcile[1]!), String(input.receiptId ?? ""), typeof input.receiptDigest === "string" ? input.receiptDigest : undefined) });
    }
    if (emergency) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const input = await bodyOf(request);
      const action = { ...(input as never), actorId: actor(principal), actorRole: (principal.role === "professor" ? "factory_systems" : principal.role) as "foreman" | "admin" | "factory_systems", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: "requested" as const };
      return respond({ action: await pipeline.emergency(action) }, 202);
    }
  } catch (error) { return respond({ code: error instanceof Error ? error.message : "RELEASE_REQUEST_INVALID" }, 400); }
}
