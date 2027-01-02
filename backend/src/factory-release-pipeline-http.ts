import { createProductionCandidate, type FactoryReleasePipeline, type EmergencyAction } from "./factory-release-pipeline";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { FactoryError } from "./legacy/errors";

type Principal = { role?: string; principalId?: string; professorId?: string; scoped?: boolean; projects?: ReadonlySet<string> };
type Respond = (body: unknown, status?: number) => Response;
const actor = (principal: Principal) => principal.principalId ?? principal.professorId ?? principal.role ?? "unknown";
const bodyOf = async (request: Request): Promise<Record<string, unknown>> => { const value = await request.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const allowed = (principal: Principal) => principal.role === "admin" || principal.role === "foreman" || principal.role === "professor";
const projectAllowed = (principal: Principal, projectId: string) => !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId));
const governanceWriteAllowed = (principal: Principal) => principal.role === "admin" || principal.role === "foreman";
const factoryPrincipal = (principal: Principal) => principal.role === "professor" && principal.professorId === "professor.factory_systems";
function publicResult<T extends { leaseToken: string }>({ leaseToken: _, ...fields }: T) { return fields; }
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
  const emergencyStatus = /^\/development\/release\/emergency\/([^/]+)(\/reconcile)?$/.exec(relative);
  if (!candidateCreate && !candidateAction && !reconcile && !publication && !emergency && !emergencyStatus) return undefined;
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
      const candidateInput = { ...(input as Record<string, unknown>), id: typeof input.id === "string" ? input.id : `candidate:${uuid()}`, projectId, createdBy: actor(principal), createdAt: now() } as Parameters<typeof createProductionCandidate>[0];
      const candidate = createProductionCandidate({ ...candidateInput, status: "draft" });
      await pipeline.create(candidate);
      return respond({ candidate }, 201);
    }
    if (publication && method === "GET") {
      const value = await pipeline.getPublication(decodeURIComponent(publication[1]!));
      if (!value) return respond({ code: "RELEASE_PUBLICATION_NOT_FOUND" }, 404);
      if (!projectAllowed(principal, value.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return respond({ publication: publicResult(value) });
    }
    if (candidateAction) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const candidateId = decodeURIComponent(candidateAction[1]!);
      const current = await pipeline.getCandidate(candidateId);
      if (!current) return respond({ code: "RELEASE_CANDIDATE_NOT_FOUND" }, 404);
      if (!projectAllowed(principal, current.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const input = await bodyOf(request);
      if (candidateAction[2] === "verify") {
        return respond({ candidate: await pipeline.verify(candidateId) });
      }
      if (!governanceWriteAllowed(principal)) return respond({ code: "RELEASE_FOREMAN_APPROVAL_REQUIRED" }, 403);
      if (typeof input.leaseToken !== "string" || !input.leaseToken) return respond({ code: "RELEASE_LEASE_REQUIRED" }, 400);
      if (typeof input.requestId !== "string" || !input.requestId) return respond({ code: "RELEASE_REQUEST_ID_REQUIRED" }, 400);
      if (candidateAction[2] === "approve") {
        const approval = { approverId: actor(principal), approverRole: principal.role ?? "", at: now() };
        const result = await pipeline.approveAndPublish(candidateId, approval, undefined, input.requestId, input.leaseToken);
        return respond({ ...result, publication: publicResult(result.publication) }, 202);
      }
      return respond({ publication: publicResult(await pipeline.publish(candidateId, input.requestId, input.leaseToken)) }, 202);
    }
    if (reconcile) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const input = await bodyOf(request);
      if (!governanceWriteAllowed(principal) && (!factoryPrincipal(principal) || typeof input.leaseToken !== "string" || !Number.isSafeInteger(input.generation)))
        return respond({ code: "RELEASE_FOREMAN_APPROVAL_REQUIRED" }, 403);
      const publicationId = decodeURIComponent(reconcile[1]!);
      const current = await pipeline.getPublication(publicationId);
      if (!current) return respond({ code: "RELEASE_PUBLICATION_NOT_FOUND" }, 404);
      if (!projectAllowed(principal, current.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const fence = factoryPrincipal(principal) ? { leaseToken: String(input.leaseToken), generation: Number(input.generation) } : undefined;
      return respond({ publication: publicResult(await pipeline.reconcile(publicationId, fence)) });
    }
    if (emergencyStatus) {
      const id = decodeURIComponent(emergencyStatus[1]!);
      const action = await pipeline.getEmergency(id);
      if (!action) return respond({ code: "RELEASE_EMERGENCY_NOT_FOUND" }, 404);
      if (!projectAllowed(principal, action.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (method === "GET" && !emergencyStatus[2]) return respond({ action: publicResult(action) });
      if (method !== "POST" || !emergencyStatus[2]) return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      if (!governanceWriteAllowed(principal) && !factoryPrincipal(principal)) return respond({ code: "RELEASE_EMERGENCY_FORBIDDEN" }, 403);
      const input = await bodyOf(request);
      if (typeof input.leaseToken !== "string" || !Number.isSafeInteger(input.generation)) return respond({ code: "RELEASE_LEASE_REQUIRED" }, 400);
      const fence = { generation: Number(input.generation), leaseToken: input.leaseToken };
      return respond({ action: publicResult(await pipeline.reconcileEmergency(id, fence)) });
    }
    if (emergency) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      if (!governanceWriteAllowed(principal) && !factoryPrincipal(principal)) return respond({ code: "RELEASE_EMERGENCY_FORBIDDEN" }, 403);
      const input = await bodyOf(request);
      const projectId = typeof input.projectId === "string" ? input.projectId : "";
      if (!projectId || !projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const action = {
        id: input.id ?? input.requestId, projectId, action: input.action, targetId: input.targetId, targetGeneration: input.targetGeneration,
        reason: input.reason, evidenceDigest: input.evidenceDigest, leaseToken: input.leaseToken,
        actorId: actor(principal), actorRole: factoryPrincipal(principal) ? "factory_systems" : principal.role,
        createdAt: now(), updatedAt: now(), status: "requested",
      } as EmergencyAction;
      return respond({ action: publicResult(await pipeline.emergency(action)) }, 202);
    }
    return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  } catch (error) {
    const code = error instanceof FactoryError ? error.code
      : error instanceof Error && /^(?:QA|COMMAND|FACTORY|DELEGATION|PERFORMANCE|HUMAN_LOCK)_[A-Z_]+$/.test(error.message) ? error.message : "RELEASE_REQUEST_INVALID";
    return respond({ code }, code === "HUMAN_LOCK_FINAL_DECISION_REQUIRED" ? 403
      : /STALE|CONFLICT|BLOCKED|RECONCILE|PAUSED|MISMATCH|EXISTS/.test(code) ? 409 : 400);
  }
}
