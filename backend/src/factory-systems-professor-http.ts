import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import {
  approveFactoryProductionCandidate,
  createFactoryProductionCandidate,
  createFactoryProductionLine,
  createFactoryProductionUnit,
  createFactoryReceipt,
  createFactorySandbox,
  emergencyStopFactoryTarget,
  rollbackFactoryTarget,
  transitionFactoryExperiment,
  transitionFactorySandbox,
  type FactoryEmergencyState,
  type FactoryExperiment,
  type FactoryProductionCandidate,
  type FactoryProductionLine,
  type FactoryProductionUnit,
  type FactorySandbox,
} from "./factory-systems-professor";
import { randomUuid, SystemClock } from "./legacy/foundation";

type Principal = { role?: string; principalId?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean; productionApproved?: boolean; boundOperator?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Options = { clock?: { now(): Date }; uuid?: () => string };
const canFactoryWrite = (principal: Principal) => principal.role === "admin" || principal.role === "foreman" || (principal.role === "professor" && principal.professorId === "professor.factory_systems");
const canProject = (principal: Principal, projectId: string) => !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId));
const actor = (principal: Principal) => principal.principalId ?? principal.professorId ?? principal.role ?? "unknown";
const bodyOf = async (request: Request): Promise<Record<string, unknown>> => {
  const value = await request.json().catch(() => ({}));
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
const entity = (id: string, payload: Record<string, unknown>, at: string): PersistedEntity => ({ id, status: typeof payload.status === "string" ? payload.status : "active", revision: Number(payload.revision ?? 1), payload, createdAt: typeof payload.createdAt === "string" ? payload.createdAt : at, updatedAt: at });
const id = (value: unknown, fallback: string): string => typeof value === "string" && value.trim() ? value.trim() : fallback;

/** HTTP adapter for the Factory Systems Professor. It is intentionally
 * independent from the general Professor routes so sync and async servers can
 * mount the exact same contract. */
export async function handleFactorySystemsProfessorHttp(
  request: Request,
  pathname: string,
  principal: Principal,
  repository: ProfessorDevelopmentRepository,
  respond: Respond,
  prefix: "/api/v1" | "/api/async",
  options: Options = {},
): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/`)) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? new SystemClock();
  const at = () => clock.now().toISOString();
  const uuid = options.uuid ?? randomUuid;
  const sandboxRoute = new RegExp("^/development/projects/([^/]+)/factory/sandboxes(?:/([^/]+))?$").exec(relative);
  const unitsRoute = new RegExp("^/development/projects/([^/]+)/factory/units(?:/([^/]+))?$").exec(relative);
  const linesRoute = new RegExp("^/development/projects/([^/]+)/factory/lines(?:/([^/]+))?$").exec(relative);
  const experimentsRoute = new RegExp("^/development/projects/([^/]+)/factory/experiments(?:/([^/]+))?$").exec(relative);
  const candidatesRoute = new RegExp("^/development/projects/([^/]+)/factory/candidates(?:/([^/]+))?$").exec(relative);
  const experimentAction = new RegExp("^/development/factory/experiments/([^/]+)/(start|succeed|fail|unknown|cancel|reconcile)$").exec(relative);
  const candidateAction = new RegExp("^/development/factory/candidates/([^/]+)/(approve|publish)$").exec(relative);
  const targetAction = new RegExp("^/development/factory/targets/([^/]+)/(emergency-stop|rollback)$").exec(relative);
  const receiptRoute = new RegExp("^/development/projects/([^/]+)/factory/receipts$").exec(relative);
  const forbidden = () => respond({ code: "FORBIDDEN_ROLE" }, 403);
  const blocked = (projectId: string) => !canProject(principal, projectId) ? forbidden() : undefined;
  const save = async (name: string, value: PersistedEntity) => {
    const methodName = ({ factory_sandboxes: "saveFactorySandbox", factory_production_units: "saveFactoryProductionUnit", factory_production_lines: "saveFactoryProductionLine", factory_experiments: "saveFactoryExperiment", factory_production_candidates: "saveFactoryProductionCandidate", factory_receipts: "saveFactoryReceipt", factory_emergency_states: "saveFactoryEmergencyState" } as Record<string, string>)[name];
    const fn = methodName && (repository as unknown as Record<string, unknown>)[methodName];
    if (typeof fn === "function") await (fn as (value: PersistedEntity) => Promise<unknown>).call(repository, value);
    else await repository.save(name, value);
    return value;
  };
  const fail = (error: unknown) => respond({ code: error instanceof Error ? error.message : "FACTORY_REQUEST_INVALID" }, 400);
  try {
    if (sandboxRoute) {
      const projectId = decodeURIComponent(sandboxRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return respond(sandboxRoute[2] ? await repository.get("factory_sandboxes", decodeURIComponent(sandboxRoute[2])) : await repository.list("factory_sandboxes", "project_id=?", [projectId]));
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const sandbox = createFactorySandbox({ id: id(body.id, uuid()), projectId, sourceRevision: typeof body.sourceRevision === "string" ? body.sourceRevision : undefined, repositoryRevisions: (body.repositoryRevisions && typeof body.repositoryRevisions === "object" ? body.repositoryRevisions : {}) as Record<string, string>, configDigest: id(body.configDigest, "sha256:empty"), createdBy: actor(principal), createdAt: at(), updatedAt: at() });
      return respond(await save("factory_sandboxes", entity(sandbox.id, sandbox as unknown as Record<string, unknown>, at())), 201);
    }
    if (unitsRoute) {
      const projectId = decodeURIComponent(unitsRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return respond(unitsRoute[2] ? await repository.get("factory_production_units", decodeURIComponent(unitsRoute[2])) : await repository.list("factory_production_units", "project_id=?", [projectId]));
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const unit = createFactoryProductionUnit({ id: id(body.id, uuid()), sandboxId: id(body.sandboxId, ""), projectId, name: id(body.name, "Factory Unit"), purpose: id(body.purpose, "MAO production unit"), machineIds: Array.isArray(body.machineIds) ? body.machineIds as string[] : [], operatorIds: Array.isArray(body.operatorIds) ? body.operatorIds as string[] : [], actionIds: Array.isArray(body.actionIds) ? body.actionIds as string[] : [], inputPorts: Array.isArray(body.inputPorts) ? body.inputPorts as string[] : [], outputPorts: Array.isArray(body.outputPorts) ? body.outputPorts as string[] : [] });
      return respond(await save("factory_production_units", entity(unit.id, unit as unknown as Record<string, unknown>, at())), 201);
    }
    if (linesRoute) {
      const projectId = decodeURIComponent(linesRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return respond(linesRoute[2] ? await repository.get("factory_production_lines", decodeURIComponent(linesRoute[2])) : await repository.list("factory_production_lines", "project_id=?", [projectId]));
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const unitRows = await repository.list("factory_production_units", "project_id=?", [projectId]); const units = unitRows.map(row => row.payload as unknown as FactoryProductionUnit); const line = createFactoryProductionLine({ id: id(body.id, uuid()), sandboxId: id(body.sandboxId, ""), projectId, unitIds: Array.isArray(body.unitIds) ? body.unitIds as string[] : [], edges: Array.isArray(body.edges) ? body.edges as FactoryProductionLine["edges"] : [] }, units);
      return respond(await save("factory_production_lines", entity(line.id, line as unknown as Record<string, unknown>, at())), 201);
    }
    if (experimentsRoute) {
      const projectId = decodeURIComponent(experimentsRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return respond(experimentsRoute[2] ? await repository.get("factory_experiments", decodeURIComponent(experimentsRoute[2])) : await repository.list("factory_experiments", "project_id=?", [projectId]));
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const experiment: FactoryExperiment = { id: id(body.id, uuid()), sandboxId: id(body.sandboxId, ""), projectId, lineId: id(body.lineId, ""), kind: (body.kind === "replay" || body.kind === "stress" ? body.kind : "experiment"), status: "queued", inputDigest: id(body.inputDigest, "sha256:empty"), revision: 1, createdAt: at(), updatedAt: at() };
      return respond(await save("factory_experiments", entity(experiment.id, experiment as unknown as Record<string, unknown>, at())), 201);
    }
    if (candidatesRoute) {
      const projectId = decodeURIComponent(candidatesRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return respond(candidatesRoute[2] ? await repository.get("factory_production_candidates", decodeURIComponent(candidatesRoute[2])) : await repository.list("factory_production_candidates", "project_id=?", [projectId]));
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const units = Array.isArray(body.units) ? body.units as FactoryProductionUnit[] : []; const line = body.line as FactoryProductionLine; const candidate = createFactoryProductionCandidate({ id: id(body.id, uuid()), projectId, sandboxId: id(body.sandboxId, ""), sourceEnvironmentRevision: id(body.sourceEnvironmentRevision, ""), repositoryRevisions: (body.repositoryRevisions && typeof body.repositoryRevisions === "object" ? body.repositoryRevisions : {}) as Record<string, string>, line, units, capabilityProfile: (body.capabilityProfile && typeof body.capabilityProfile === "object" ? body.capabilityProfile : {}) as Record<string, unknown>, configurationDigest: id(body.configurationDigest, "sha256:empty"), permissionScope: (body.permissionScope && typeof body.permissionScope === "object" ? body.permissionScope : {}) as Record<string, unknown>, evidence: Array.isArray(body.evidence) ? body.evidence as FactoryProductionCandidate["evidence"] : [], risks: Array.isArray(body.risks) ? body.risks as string[] : [], rollbackPlan: (body.rollbackPlan && typeof body.rollbackPlan === "object" ? body.rollbackPlan : { reason: "previous approved candidate" }) as FactoryProductionCandidate["rollbackPlan"], createdBy: actor(principal), createdAt: at() });
      return respond(await save("factory_production_candidates", entity(candidate.id, candidate as unknown as Record<string, unknown>, at())), 201);
    }
    if (receiptRoute && method === "GET") {
      const projectId = decodeURIComponent(receiptRoute[1]!); const denied = blocked(projectId); if (denied) return denied; return respond(await repository.list("factory_receipts", "project_id=?", [projectId]));
    }
    if (experimentAction && method === "POST") {
      if (!canFactoryWrite(principal)) return forbidden(); const current = await repository.get("factory_experiments", decodeURIComponent(experimentAction[1])); if (!current) return respond({ code: "FACTORY_EXPERIMENT_NOT_FOUND" }, 404); const projectId = String(current.payload.projectId ?? ""); const denied = blocked(projectId); if (denied) return denied; const body = await bodyOf(request); const experiment = current.payload as unknown as FactoryExperiment; const next = transitionFactoryExperiment(experiment, { type: experimentAction[2] as never, outputDigest: typeof body.outputDigest === "string" ? body.outputDigest : undefined, receiptId: typeof body.receiptId === "string" ? body.receiptId : undefined, error: typeof body.error === "string" ? body.error : undefined, at: at() }); const saved = await save("factory_experiments", entity(next.id, next as unknown as Record<string, unknown>, at())); return respond(saved);
    }
    if (candidateAction && method === "POST") {
      if (principal.role !== "foreman" && principal.role !== "admin") return forbidden();
      if (candidateAction[2] === "publish") return respond({ code: "FACTORY_CANDIDATE_USE_RELEASE_PIPELINE" }, 409);
      const current = await repository.get("factory_production_candidates", decodeURIComponent(candidateAction[1]));
      if (!current) return respond({ code: "FACTORY_CANDIDATE_NOT_FOUND" }, 404);
      const projectId = String(current.payload.projectId ?? ""); const denied = blocked(projectId); if (denied) return denied;
      const body = await bodyOf(request); const candidate = current.payload as unknown as FactoryProductionCandidate;
      const next = approveFactoryProductionCandidate(candidate, { foremanId: actor(principal), candidateDigest: id(body.candidateDigest, ""), at: at() });
      const saved = await save("factory_production_candidates", entity(next.id, next as unknown as Record<string, unknown>, at())); return respond(saved);
    }
    if (targetAction && method === "POST") {
      if (!canFactoryWrite(principal)) return forbidden(); const targetId = decodeURIComponent(targetAction[1]); const current = await repository.get("factory_emergency_states", targetId); if (!current) return respond({ code: "FACTORY_TARGET_NOT_FOUND" }, 404); const projectId = typeof current.payload.projectId === "string" ? current.payload.projectId : undefined; if (projectId) { const denied = blocked(projectId); if (denied) return denied; } const body = await bodyOf(request); const state = current.payload as unknown as FactoryEmergencyState; const result = targetAction[2] === "emergency-stop" ? emergencyStopFactoryTarget(state, { actorId: actor(principal), generation: Number(body.generation ?? state.generation), leaseToken: id(body.leaseToken, ""), at: at() }) : rollbackFactoryTarget(state, { actorId: actor(principal), generation: Number(body.generation ?? state.generation), leaseToken: id(body.leaseToken, ""), approvedCandidateId: id(body.approvedCandidateId, ""), at: at() }); await save("factory_emergency_states", entity(targetId, result.state as unknown as Record<string, unknown>, at())); await save("factory_receipts", entity(result.receipt.id, { ...result.receipt, projectId: projectId ?? null } as unknown as Record<string, unknown>, at())); const audit = (repository as unknown as { saveProfessorAuditEvent?: (value: PersistedEntity) => Promise<unknown> }).saveProfessorAuditEvent; if (typeof audit === "function") await audit.call(repository, entity(`audit:${result.receipt.id}`, { projectId, actorId: actor(principal), action: result.receipt.action, target: `${state.targetKind}:${state.targetId}`, beforeRevision: state.generation, afterRevision: result.state.generation, receiptId: result.receipt.id, digest: result.receipt.payloadDigest }, at())); return respond(result);
    }
  } catch (error) { return fail(error); }
  return undefined;
}
