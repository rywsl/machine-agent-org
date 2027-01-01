import { createProductionCandidate, type FactoryReleasePipeline, type QaVerificationEvidence } from "./factory-release-pipeline";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";

type Principal = { role?: string; principalId?: string; professorId?: string; scoped?: boolean; projects?: ReadonlySet<string> };
type Respond = (body: unknown, status?: number) => Response;
const actor = (principal: Principal) => principal.principalId ?? principal.professorId ?? principal.role ?? "unknown";
const bodyOf = async (request: Request): Promise<Record<string, unknown>> => { const value = await request.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const allowed = (principal: Principal) => principal.role === "admin" || principal.role === "foreman" || principal.role === "professor";
const projectAllowed = (principal: Principal, projectId: string) => !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId));
type Options = { clock?: Clock; uuid?: () => string };

/** Optional HTTP adapter for the durable release pipeline. The app mounts it only when a host-owned pipeline is supplied. */
export async function handleFactoryReleasePipelineHttp(request: Request, pathname: string, principal: Principal, pipeline: FactoryReleasePipeline | undefined, respond: Respond, prefix: "/api/v1" | "/api/async", options: Options = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/`) || !allowed(principal)) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? new SystemClock();
  const uuid = options.uuid ?? randomUuid;
  const now = () => clock.now().toISOString();
  const candidateCreate = /^\/development\/projects\/([^/]+)\/release\/candidates$/.exec(relative);
  const candidateAction = /^\/development\/release\/candidates\/([^/]+)\/(verify|approve|publish)$/.exec(relative);
  const reconcile = /^\/development\/release\/publications\/([^/]+)\/reconcile$/.exec(relative);
  const publication = /^\/development\/release\/publications\/([^/]+)$/.exec(relative);
  const emergency = /^\/development\/release\/emergency$/.exec(relative);
  if (!candidateCreate && !candidateAction && !reconcile && !publication && !emergency) return undefined;
  if (!pipeline) return respond({ code: "RELEASE_PIPELINE_UNAVAILABLE", message: "未配置生产发布适配器，发布请求已安全拒绝" }, 503);
  try {
    if (candidateCreate && method === "GET") {
      const projectId = decodeURIComponent(candidateCreate[1]!);
      if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return respond({ candidates: await pipeline.listCandidates(projectId) });
    }
    if (candidateCreate) {
      const projectId = decodeURIComponent(candidateCreate[1]!);
      if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const input = await bodyOf(request);
      const candidate = createProductionCandidate({ ...(input as never), id: typeof input.id === "string" ? input.id : `candidate:${uuid()}`, projectId, createdBy: actor(principal), createdAt: now() });
      await pipeline.create(candidate);
      return respond({ candidate }, 201);
    }
    if (publication && method === "GET") {
      const value = await pipeline.getPublication(decodeURIComponent(publication[1]!));
      return value ? respond({ publication: value }) : respond({ code: "RELEASE_PUBLICATION_NOT_FOUND" }, 404);
    }
    if (candidateAction) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const candidateId = decodeURIComponent(candidateAction[1]!);
      const input = await bodyOf(request);
      const evidence = input.evidence as QaVerificationEvidence;
      if (!evidence || typeof evidence !== "object") return respond({ code: "RELEASE_QA_EVIDENCE_REQUIRED" }, 400);
      if (candidateAction[2] === "verify") return respond({ candidate: await pipeline.verify(candidateId, evidence) });
      if (candidateAction[2] === "approve") {
        const approval = { approverId: actor(principal), approverRole: principal.role ?? "", at: now() };
        if (input.autoPublish === false) return respond(await pipeline.approve(candidateId, approval, evidence));
        if (typeof input.leaseToken !== "string" || !input.leaseToken) return respond({ code: "RELEASE_LEASE_REQUIRED" }, 400);
        const result = await pipeline.approveAndPublish(candidateId, approval, evidence, String(input.requestId ?? uuid()), input.leaseToken);
        return respond(result, 202);
      }
      return respond({ publication: await pipeline.publish(candidateId, String(input.requestId ?? uuid()), String(input.leaseToken ?? "")) }, 202);
    }
    if (reconcile) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const input = await bodyOf(request);
      return respond({ publication: await pipeline.reconcile(decodeURIComponent(reconcile[1]!), String(input.receiptId ?? ""), typeof input.receiptDigest === "string" ? input.receiptDigest : undefined) });
    }
    if (emergency) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const input = await bodyOf(request);
      const action = { ...(input as never), actorId: actor(principal), actorRole: (principal.role === "professor" ? "factory_systems" : principal.role) as "foreman" | "admin" | "factory_systems", createdAt: now(), updatedAt: now(), status: "requested" as const };
      return respond({ action: await pipeline.emergency(action) }, 202);
    }
  } catch (error) { return respond({ code: error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : error instanceof Error ? error.message : "RELEASE_REQUEST_INVALID" }, 400); }
}
