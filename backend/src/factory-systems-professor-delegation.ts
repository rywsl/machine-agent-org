import { assertFreshDelegation, createDelegation, finishDelegation } from "./delegation-service";
import type { ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import type { FactoryProductionCandidate, FactorySandbox } from "./factory-systems-professor";
import { canonicalBytes, digestBytes } from "./legacy/foundation";

type Principal = { role?: string; principalId?: string; professorId?: string };
const self = (principal: Principal) => principal.role === "professor" ? principal.professorId! : principal.principalId ?? principal.role!;

async function researchBasis(repo: Repo, projectId: string, reportId: string) {
  const report = await repo.get("research_reports", reportId);
  const source = report?.payload;
  const task = source && await repo.get("research_tasks", String(source.taskId));
  if (!source || report.status !== "completed" || !task || task.status !== "completed" || source.projectId !== projectId ||
      task.payload.projectId !== projectId || !source.reportDigest || task.payload.reportDigest !== source.reportDigest ||
      typeof source.delegationId !== "string" || typeof source.replyId !== "string" || task.payload.delegationId !== source.delegationId ||
      task.payload.replyId !== source.replyId) throw new Error("FACTORY_RESEARCH_BASIS_STALE");
  await assertFreshDelegation(repo, projectId, source.delegationId);
  return { delegationId: source.delegationId, replyId: source.replyId, relation: "research_basis", artifactId: reportId };
}

export async function activeParent(repo: Repo, principal: Principal, projectId: string, input: Record<string, unknown>, at: string) {
  if (!input.runId && !input.parentDelegationId) return {};
  const run = (await repo.get("professor_runs", String(input.runId)))?.payload;
  const claim = run && (await repo.get("professor_run_claims", `${run.id}:${run.generation}`))?.payload;
  if (principal.role !== "professor" || !run || run.projectId !== projectId || run.professorId !== self(principal) ||
      run.status !== "running" || run.generation !== input.generation || !claim || claim.status !== "running" ||
      !claim.leaseToken || claim.leaseToken !== input.leaseToken || !(Date.parse(String(claim.leaseUntil)) > Date.parse(at)) ||
      typeof run.delegationId !== "string" || (input.parentDelegationId && input.parentDelegationId !== run.delegationId))
    throw new Error("DELEGATION_PARENT_RUN_FORBIDDEN");
  return { senderRunId: String(run.id), parentDelegationId: run.delegationId };
}

export async function registerFactorySandbox(repo: Repo, principal: Principal, sandbox: FactorySandbox, input: Record<string, unknown>) {
  const { projectId, createdAt: at } = sandbox;
  const actor = self(principal);
  const actorKind = principal.role === "professor" ? "professor" : principal.role === "foreman" ? "foreman" : "human";
  const researchReportId = typeof input.researchReportId === "string" ? input.researchReportId : undefined;
  const dependencies = researchReportId ? [await researchBasis(repo, projectId, researchReportId)] : [];
  const parent = await activeParent(repo, principal, projectId, input, at);
  const delegation = await createDelegation(repo, {
    projectId, ...parent, senderPrincipalId: actor, senderPrincipalKind: actorKind, recipientPrincipalId: actor, recipientPrincipalKind: actorKind,
    requestId: "factory:sandbox:" + sandbox.id, dependencies, status: "in_progress",
    body: JSON.stringify({ operation: "factory.sandbox", mode: "direct", sandbox, researchReportId, requirement: input.requirement }),
    context: [{ kind: "factory_sandbox", sandboxId: sandbox.id, revision: sandbox.revision, configDigest: sandbox.configDigest }],
  }, at);
  return { ...sandbox, delegationId: delegation.delegationId, responsiblePrincipalId: actor, ...(researchReportId ? { researchReportId } : {}) };
}

export async function finalizeFactoryCandidate(repo: Repo, principal: Principal, candidate: FactoryProductionCandidate) {
  const sandbox = (await repo.get("factory_sandboxes", candidate.sandboxId))?.payload;
  if (!sandbox || sandbox.projectId !== candidate.projectId || !sandbox.delegationId || sandbox.responsiblePrincipalId !== self(principal))
    throw new Error("FACTORY_SANDBOX_OWNER_REQUIRED");
  if (sandbox.researchReportId) await researchBasis(repo, candidate.projectId, String(sandbox.researchReportId));
  if (sandbox.sourceRevision !== candidate.sourceEnvironmentRevision || sandbox.configDigest !== candidate.configurationDigest ||
      digestBytes(canonicalBytes(sandbox.repositoryRevisions)) !== digestBytes(canonicalBytes(candidate.repositoryRevisions)))
    throw new Error("FACTORY_SANDBOX_REVISION_STALE");
  const line = (await repo.get("factory_production_lines", candidate.line.id))?.payload;
  if (!line || line.projectId !== candidate.projectId || line.sandboxId !== candidate.sandboxId ||
      digestBytes(canonicalBytes(line)) !== digestBytes(canonicalBytes(candidate.line))) throw new Error("FACTORY_LINE_STALE");
  for (const unit of candidate.units) {
    const current = (await repo.get("factory_production_units", unit.id))?.payload;
    if (!current || current.projectId !== candidate.projectId || current.sandboxId !== candidate.sandboxId ||
        digestBytes(canonicalBytes(current)) !== digestBytes(canonicalBytes(unit))) throw new Error("FACTORY_UNIT_STALE");
  }
  const experiments = await repo.list("factory_experiments", "project_id=? AND sandbox_id=?", [candidate.projectId, candidate.sandboxId]);
  const relevant = experiments.filter(row => row.payload.lineId === line.id);
  if (!relevant.length || relevant.some(row => !["succeeded", "reconciled"].includes(String(row.payload.status)) ||
    !candidate.evidence.some(item => item.status === "passed" && item.kind === row.payload.kind &&
      item.id === row.payload.receiptId && item.digest === row.payload.outputDigest)))
    throw new Error("FACTORY_EXPERIMENT_EVIDENCE_REQUIRED");
  const delegationId = String(sandbox.delegationId);
  await assertFreshDelegation(repo, candidate.projectId, delegationId);
  const reply = await finishDelegation(repo, delegationId, {
    originalBody: JSON.stringify(candidate), structuredResult: candidate, status: "completed", artifactRefs: [candidate.id],
    evidence: candidate.evidence.map(item => ({ ...item, candidateId: candidate.id, candidateDigest: candidate.candidateDigest })),
    context: [{ kind: "factory_candidate", candidateId: candidate.id, sandboxId: candidate.sandboxId, lineId: candidate.line.id }],
  }, candidate.createdAt);
  return { ...candidate, delegationId, replyId: reply.replyId };
}

export async function assertFactoryBasisCurrent(repo: Repo, projectId: string, candidate: Record<string, unknown>) {
  if (candidate.projectId !== projectId || !candidate.delegationId || !candidate.replyId)
    throw new Error("FACTORY_CANDIDATE_DELEGATION_REQUIRED");
  const sandbox = (await repo.get("factory_sandboxes", String(candidate.sandboxId)))?.payload;
  if (!sandbox || sandbox.projectId !== projectId || sandbox.delegationId !== candidate.delegationId)
    throw new Error("FACTORY_CANDIDATE_DELEGATION_STALE");
  if (sandbox.researchReportId) await researchBasis(repo, projectId, String(sandbox.researchReportId));
  const source = await repo.get("delegations", String(candidate.delegationId));
  const reply = await repo.get("delegation_replies", String(candidate.replyId));
  if (source?.status !== "completed" || source.payload.latestReplyId !== candidate.replyId ||
      reply?.payload.delegationId !== candidate.delegationId || reply?.payload.projectId !== projectId ||
      !Array.isArray(reply.payload.artifactRefs) || !reply.payload.artifactRefs.includes(candidate.id))
    throw new Error("FACTORY_CANDIDATE_DELEGATION_STALE");
  await assertFreshDelegation(repo, projectId, String(candidate.delegationId));
}
