import { registerFactorySandbox, finalizeFactoryCandidate, assertFactoryBasisCurrent } from "./factory-systems-professor-delegation";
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
import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import { randomUuid, SystemClock, canonicalBytes, digestBytes } from "./legacy/foundation";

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
  const readScoped = async (table: string, projectId: string, key?: string) => {
    if (!key) return respond(await repository.list(table, "project_id=?", [projectId]));
    const row = await repository.get(table, decodeURIComponent(key));
    if (!row || row.payload.projectId !== projectId) return respond({ code: "FACTORY_RECORD_NOT_FOUND" }, 404);
    return respond(row);
  };
  const ownsSandbox = async (tx: ProfessorDevelopmentRepository, projectId: string, sandboxId: string) => {
    const sandbox = (await tx.get("factory_sandboxes", sandboxId))?.payload;
    return sandbox?.projectId === projectId && sandbox.status !== "closed" && sandbox.status !== "blocked" &&
      sandbox.responsiblePrincipalId === (principal.role === "professor" ? principal.professorId : actor(principal));
  };
  const createBinding = async (table: "factory_production_units" | "factory_production_lines" | "factory_experiments", value: PersistedEntity) =>
    withReviewTransaction(repository, async tx => {
      const { projectId, sandboxId, lineId } = value.payload;
      if (!await ownsSandbox(tx, String(projectId), String(sandboxId))) return forbidden();
      if (await tx.get(table, value.id)) return respond({ code: "FACTORY_RECORD_EXISTS" }, 409);
      if (table === "factory_production_units") return respond(await tx.saveFactoryProductionUnit(value), 201);
      if (table === "factory_production_lines") return respond(await tx.saveFactoryProductionLine(value), 201);
      const line = await tx.get("factory_production_lines", String(lineId));
      if (!line || line.payload.projectId !== projectId || line.payload.sandboxId !== sandboxId) return respond({ code: "FACTORY_LINE_STALE" }, 409);
      return respond(await tx.saveFactoryExperiment(value), 201);
    });
  const fail = (error: unknown) => respond({ code: error instanceof Error ? error.message : "FACTORY_REQUEST_INVALID" }, 400);
  try {
    if (sandboxRoute) {
      const projectId = decodeURIComponent(sandboxRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return readScoped("factory_sandboxes", projectId, sandboxRoute[2]);
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const sandbox = createFactorySandbox({ id: id(body.id, uuid()), projectId, sourceRevision: typeof body.sourceRevision === "string" ? body.sourceRevision : undefined, repositoryRevisions: (body.repositoryRevisions && typeof body.repositoryRevisions === "object" ? body.repositoryRevisions : {}) as Record<string, string>, configDigest: id(body.configDigest, "sha256:empty"), createdBy: actor(principal), createdAt: at(), updatedAt: at() });
      return await withReviewTransaction(repository, async tx => {
        if (await tx.get("factory_sandboxes", sandbox.id)) return respond({ code: "FACTORY_SANDBOX_EXISTS" }, 409);
        const linked = await registerFactorySandbox(tx, principal, sandbox, body);
        return respond(await tx.saveFactorySandbox(entity(sandbox.id, linked, at())), 201);
      });
    }
    if (unitsRoute) {
      const projectId = decodeURIComponent(unitsRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return readScoped("factory_production_units", projectId, unitsRoute[2]);
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const unit = createFactoryProductionUnit({ id: id(body.id, uuid()), sandboxId: id(body.sandboxId, ""), projectId, name: id(body.name, "Factory Unit"), purpose: id(body.purpose, "MAO production unit"), machineIds: Array.isArray(body.machineIds) ? body.machineIds as string[] : [], operatorIds: Array.isArray(body.operatorIds) ? body.operatorIds as string[] : [], actionIds: Array.isArray(body.actionIds) ? body.actionIds as string[] : [], inputPorts: Array.isArray(body.inputPorts) ? body.inputPorts as string[] : [], outputPorts: Array.isArray(body.outputPorts) ? body.outputPorts as string[] : [] });
      return await createBinding("factory_production_units", entity(unit.id, unit, at()));
    }
    if (linesRoute) {
      const projectId = decodeURIComponent(linesRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return readScoped("factory_production_lines", projectId, linesRoute[2]);
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const unitRows = await repository.list("factory_production_units", "project_id=?", [projectId]); const units = unitRows.map(row => row.payload as unknown as FactoryProductionUnit); const line = createFactoryProductionLine({ id: id(body.id, uuid()), sandboxId: id(body.sandboxId, ""), projectId, unitIds: Array.isArray(body.unitIds) ? body.unitIds as string[] : [], edges: Array.isArray(body.edges) ? body.edges as FactoryProductionLine["edges"] : [] }, units);
      return await createBinding("factory_production_lines", entity(line.id, line, at()));
    }
    if (experimentsRoute) {
      const projectId = decodeURIComponent(experimentsRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") return readScoped("factory_experiments", projectId, experimentsRoute[2]);
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const experiment: FactoryExperiment = { id: id(body.id, uuid()), sandboxId: id(body.sandboxId, ""), projectId, lineId: id(body.lineId, ""), kind: (body.kind === "replay" || body.kind === "stress" ? body.kind : "experiment"), status: "queued", inputDigest: id(body.inputDigest, "sha256:empty"), revision: 1, createdAt: at(), updatedAt: at() };
      return await createBinding("factory_experiments", entity(experiment.id, experiment, at()));
    }
    if (candidatesRoute) {
      const projectId = decodeURIComponent(candidatesRoute[1]!); const denied = blocked(projectId); if (denied) return denied;
      if (method === "GET") {
        if (!candidatesRoute[2]) return respond(await repository.list("factory_production_candidates", "project_id=?", [projectId]));
        const candidate = await repository.get("factory_production_candidates", decodeURIComponent(candidatesRoute[2]));
        if (!candidate || candidate.payload.projectId !== projectId) return respond({ code: "FACTORY_CANDIDATE_NOT_FOUND" }, 404);
        return respond(candidate);
      }
      if (method !== "POST" || !canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request); const units = Array.isArray(body.units) ? body.units as FactoryProductionUnit[] : []; const line = body.line as FactoryProductionLine; const candidate = createFactoryProductionCandidate({ id: id(body.id, uuid()), projectId, sandboxId: id(body.sandboxId, ""), sourceEnvironmentRevision: id(body.sourceEnvironmentRevision, ""), repositoryRevisions: (body.repositoryRevisions && typeof body.repositoryRevisions === "object" ? body.repositoryRevisions : {}) as Record<string, string>, line, units, capabilityProfile: (body.capabilityProfile && typeof body.capabilityProfile === "object" ? body.capabilityProfile : {}) as Record<string, unknown>, configurationDigest: id(body.configurationDigest, "sha256:empty"), permissionScope: (body.permissionScope && typeof body.permissionScope === "object" ? body.permissionScope : {}) as Record<string, unknown>, evidence: Array.isArray(body.evidence) ? body.evidence as FactoryProductionCandidate["evidence"] : [], risks: Array.isArray(body.risks) ? body.risks as string[] : [], rollbackPlan: (body.rollbackPlan && typeof body.rollbackPlan === "object" ? body.rollbackPlan : { reason: "previous approved candidate" }) as FactoryProductionCandidate["rollbackPlan"], createdBy: actor(principal), createdAt: at() });
      return await withReviewTransaction(repository, async tx => {
        if (await tx.get("factory_production_candidates", candidate.id)) return respond({ code: "FACTORY_CANDIDATE_EXISTS" }, 409);
        const linked = await finalizeFactoryCandidate(tx, principal, candidate);
        return respond(await tx.saveFactoryProductionCandidate(entity(candidate.id, linked, at())), 201);
      });
    }
    if (receiptRoute && method === "GET") {
      const projectId = decodeURIComponent(receiptRoute[1]!); const denied = blocked(projectId); if (denied) return denied; return respond(await repository.list("factory_receipts", "project_id=?", [projectId]));
    }
    if (experimentAction && method === "POST") {
      if (!canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request);
      return await withReviewTransaction(repository, async tx => {
        const current = await tx.get("factory_experiments", decodeURIComponent(experimentAction[1]));
        if (!current) return respond({ code: "FACTORY_EXPERIMENT_NOT_FOUND" }, 404);
        const experiment = current.payload as unknown as FactoryExperiment;
        if (!canProject(principal, experiment.projectId) || !await ownsSandbox(tx, experiment.projectId, experiment.sandboxId)) return forbidden();
        const next = transitionFactoryExperiment(experiment, {
          type: experimentAction[2] as Parameters<typeof transitionFactoryExperiment>[1]["type"],
          outputDigest: id(body.outputDigest, "") || undefined, receiptId: id(body.receiptId, "") || undefined,
          error: id(body.error, "") || undefined, at: at(),
        });
        return respond(await tx.saveFactoryExperiment(entity(next.id, next, at())));
      });
    }
    if (candidateAction && method === "POST") {
      if (principal.role !== "foreman" && principal.role !== "admin") return forbidden();
      if (candidateAction[2] === "publish") return respond({ code: "FACTORY_CANDIDATE_USE_RELEASE_PIPELINE" }, 409);
      const body = await bodyOf(request);
      return await withReviewTransaction(repository, async tx => {
        const current = await tx.get("factory_production_candidates", decodeURIComponent(candidateAction[1]));
        if (!current) return respond({ code: "FACTORY_CANDIDATE_NOT_FOUND" }, 404);
        const projectId = String(current.payload.projectId ?? "");
        if (!projectId || !canProject(principal, projectId)) return forbidden();
        const lock = await resolveStoredHumanLock(tx, { projectId, subjectType: "factory_candidate", subjectId: current.id, subjectRevision: current.revision ?? 1 }, at());
        if (lock.locked && !lock.approved) return respond({ code: "HUMAN_LOCK_FINAL_DECISION_REQUIRED" }, 403);
        await assertFactoryBasisCurrent(tx, projectId, current.payload);
        const candidate = current.payload as unknown as FactoryProductionCandidate;
        const next = approveFactoryProductionCandidate(candidate, { foremanId: actor(principal), candidateDigest: id(body.candidateDigest, ""), at: at() });
        return respond(await tx.saveFactoryProductionCandidate(entity(next.id, next as unknown as Record<string, unknown>, at())));
      });
    }
    if (targetAction && method === "POST") {
      if (!canFactoryWrite(principal)) return forbidden();
      const body = await bodyOf(request);
      const targetId = decodeURIComponent(targetAction[1]);
      return await withReviewTransaction(repository, async tx => {
        const current = await tx.get("factory_emergency_states", targetId);
        if (!current || !["unit", "line"].includes(String(current.payload.targetKind))) return respond({ code: "FACTORY_TARGET_NOT_FOUND" }, 404);
        const projectId = String(current.payload.projectId ?? "");
        if (!projectId || !canProject(principal, projectId)) return forbidden();
        const { leaseTokenDigest, ...publicState } = current.payload;
        const state = publicState as unknown as FactoryEmergencyState;
        const leaseToken = id(body.leaseToken, "");
        if (!leaseToken || leaseTokenDigest !== digestBytes(canonicalBytes(leaseToken)) || body.generation !== state.generation)
          return respond({ code: "FACTORY_EMERGENCY_FENCE_MISMATCH" }, 409);
        const input = { actorId: actor(principal), generation: state.generation, leaseToken, at: at() };
        if (targetAction[2] === "rollback") {
          const previous = state.previousCandidateId && await tx.get("factory_production_candidates", state.previousCandidateId);
          if (!previous || previous.id !== body.approvedCandidateId || previous.payload.projectId !== projectId ||
              !["approved", "published"].includes(String(previous.payload.status)) || !previous.payload.approvedBy)
            return respond({ code: "FACTORY_ROLLBACK_TARGET_INVALID" }, 409);
        }
        const result = targetAction[2] === "emergency-stop" ? emergencyStopFactoryTarget(state, input)
          : rollbackFactoryTarget(state, { ...input, approvedCandidateId: state.previousCandidateId! });
        await tx.saveFactoryEmergencyState(entity(targetId, { ...result.state, projectId }, at()));
        await tx.saveFactoryReceipt(entity(result.receipt.id, { ...result.receipt, projectId }, at()));
        await tx.saveProfessorAuditEvent(entity(`audit:${result.receipt.id}`, { projectId, actorId: actor(principal), action: result.receipt.action,
          target: `${state.targetKind}:${state.targetId}`, beforeRevision: state.generation, afterRevision: result.state.generation,
          receiptId: result.receipt.id, digest: result.receipt.payloadDigest }, at()));
        return respond(result);
      });
    }
  } catch (error) { return fail(error); }
  return undefined;
}
