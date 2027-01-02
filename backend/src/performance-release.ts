import { createHash } from "node:crypto";
import { FactoryReleasePipeline, type ProductionCandidate } from "./factory-release-pipeline";
import { assertFreshDelegation } from "./delegation-service";
import { resolveStoredHumanLock } from "./human-lock-context";
import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { FactoryError } from "./legacy/errors";
import { compareBenchmarks, isBenchmarkRun, type BenchmarkVerification } from "./performance-benchmark";
import { checkCompatibility, validateVariant, type PerformanceHost, type PerformanceVariant } from "./performance-selection";
import { performanceRecordDigest, type PerformanceRecord } from "./performance-store";
import { evaluatePerformanceBudget } from "./performance-review";
import type { ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import { hostReviewerForkDigest } from "./unified-review-http";

type Data = Record<string, unknown>;
const hash = (value: unknown) => digestBytes(canonicalBytes(JSON.parse(JSON.stringify(value))));
const reviewHash = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sign = <T extends Data>(body: T) => ({ ...body, digest: hash(body) });
function requireFact(value: unknown, code: string): asserts value {
  if (!value) throw new Error("PERFORMANCE_" + code);
}
function variantDigest(variant: PerformanceVariant) {
  const { approvalStatus: _approval, environment: _environment, ...immutable } = validateVariant(variant);
  return hash(immutable);
}

async function record(repo: Repo, projectId: string, id: unknown, ...kinds: string[]) {
  requireFact(typeof id === "string" && id, "EVIDENCE_ID_REQUIRED");
  const row = await repo.get("performance_records", id);
  const value = row?.payload as PerformanceRecord | undefined;
  requireFact(value && value.id === id && value.projectId === projectId && kinds.includes(value.kind) &&
    value.status === row?.status && value.revision === row?.revision && value.digest === performanceRecordDigest(value), "EVIDENCE_STALE");
  return value;
}

async function findVariant(repo: Repo, projectId: string, implementationId: string, revision: number) {
  const rows = await repo.list("performance_records", "project_id=? AND kind=?", [projectId, "variant"]);
  const matches = rows.filter(row => row.payload.implementationId === implementationId && row.payload.implementationRevision === revision);
  requireFact(matches.length === 1, "VARIANT_NOT_UNIQUE");
  const saved = await record(repo, projectId, matches[0]!.id, "variant");
  const variant = validateVariant(saved.variant as PerformanceVariant);
  requireFact(variant.implementationId === implementationId && variant.revision === revision &&
    (saved.status !== "approved" || variant.environment === "production") && variant.projectId === projectId &&
    (saved.status === "verified" || saved.status === "approved") && saved.status === variant.approvalStatus, "VARIANT_NOT_VERIFIED");
  return { saved, variant };
}

async function proposalReview(repo: Repo, proposal: PerformanceRecord, at: string) {
  const { projectId, id: subjectId, revision: subjectRevision } = proposal;
  const subject = { projectId, subjectId, subjectRevision, subjectType: "other" };
  const lock = await resolveStoredHumanLock(repo, subject, at);
  if (lock.locked && !lock.approved) throw new Error("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
  const where = "project_id=? AND subject_type=? AND subject_id=?";
  const args = [projectId, "other", subjectId];
  const cycles = await repo.list("review_cycles", where, args);
  const current = cycles.find(c => c.payload.subjectRevision === subjectRevision);
  requireFact(current && current.payload.status === "accepted" && current.payload.humanLockSnapshotDigest === lock.snapshotDigest &&
    !cycles.some(c => Number(c.payload.subjectRevision) > subjectRevision), "REVIEW_STALE");
  const records = await repo.list("review_records", where, args);
  const review = records.map(row => row.payload).find(r => r.subjectRevision === subjectRevision && r.decision === "accepted" &&
    !r.advisory && r.reviewCycleId === current.id && (!proposal.reviewId || r.reviewId === proposal.reviewId));
  requireFact(review && review.humanLockSnapshotDigest === lock.snapshotDigest && review.criteriaDigest === current.payload.criteriaDigest &&
    review.humanDecisionReceiptId === lock.approvalReceiptId && review.reviewerPrincipalId !== "professor.perf", "REVIEW_REQUIRED");
  const baseForkDigest = await hostReviewerForkDigest(repo, String(review.reviewerPrincipalId), projectId, "other", subjectId, subjectRevision, lock.snapshotDigest);
  const expectedFork = lock.approvalReceiptId ? reviewHash({ baseForkDigest, humanDecisionReceiptId: lock.approvalReceiptId }) : baseForkDigest;
  requireFact(review.reviewerForkDigest === expectedFork, "REVIEW_FORK_STALE");
  const receipt = (await repo.get("review_receipts", String(review.reviewReceiptId)))?.payload;
  requireFact(receipt && receipt.receiptId === review.reviewReceiptId && receipt.reviewId === review.reviewId &&
    receipt.reviewReceiptDigest === review.reviewReceiptDigest && receipt.decision === "accepted" &&
    receipt.reviewCycleId === current.id && receipt.subjectRevision === subjectRevision && receipt.subjectType === "other" &&
    receipt.subjectId === subjectId && receipt.projectId === projectId && receipt.operation === "review.submit", "REVIEW_RECEIPT_STALE");
  const { receiptDigest, ...body } = receipt;
  requireFact(receiptDigest === reviewHash(body), "REVIEW_RECEIPT_STALE");
  if (review.delegationId) {
    const delegation = await assertFreshDelegation(repo, projectId, String(review.delegationId));
    requireFact(delegation.status === "completed" && delegation.latestReplyId === review.delegationReplyId, "REVIEW_DELEGATION_STALE");
  }
  return { reviewId: String(review.reviewId), reviewReceiptId: String(review.reviewReceiptId), reviewDigest: String(receiptDigest) };
}

/** This guard runs before the release intent is written and again on activation.
 * The host recomputes the comparison from immutable measurements. */
export async function assertPerformanceCandidate(repo: Repo, candidate: ProductionCandidate, at: string) {
  const { performance: ref, projectId } = candidate;
  requireFact(ref, "CANDIDATE_BINDING_REQUIRED");
  const proposal = await record(repo, projectId, ref.proposalId, "proposal");
  requireFact(proposal.status === "proposed" && proposal.digest === ref.proposalDigest && proposal.implementationId === ref.implementationId &&
    proposal.implementationRevision === ref.revision && proposal.machineId === ref.machineId &&
    proposal.capabilityId === ref.capabilityId && proposal.artifactDigest === ref.artifactDigest &&
    (!proposal.workItemId || proposal.workItemId === candidate.workItemId && proposal.workItemRevision === candidate.workItemRevision),
    "PROPOSAL_BINDING_STALE");
  const { variant, saved } = await findVariant(repo, projectId, ref.implementationId, ref.revision);
  requireFact(variant.capabilityId === ref.capabilityId && variant.machineId === ref.machineId && variant.artifactDigest === ref.artifactDigest &&
    (!proposal.variantId || proposal.variantId === saved.id) && (!saved.comparisonId || saved.comparisonId === proposal.comparisonId) &&
    Object.values(candidate.repositoryRevision).includes(variant.sourceRevision), "VARIANT_BINDING_STALE");
  const comparison = await record(repo, projectId, proposal.comparisonId, "comparison");
  const verification = await record(repo, projectId, proposal.verificationId, "verification");
  requireFact(verification.passed === true && verification.implementationId === ref.implementationId &&
    verification.artifactDigest === ref.artifactDigest && comparison.verificationId === verification.id &&
    comparison.outcome === "confirmed_improvement", "VERIFICATION_REQUIRED");
  const run = await record(repo, projectId, comparison.runId, "run");
  await record(repo, projectId, comparison.baselineId, "baseline");
  const baseline = await record(repo, projectId, comparison.baselineRunId, "run");
  const measurement = run.measurement;
  const reference = baseline.measurement;
  const verified = verification.verification as BenchmarkVerification;
  const dependencies = new Set([proposal, comparison, verification, run, baseline].map(row => row.delegationId));
  for (const dependency of dependencies) if (dependency) {
    const source = await assertFreshDelegation(repo, projectId, String(dependency));
    requireFact(source.status === "completed" && source.latestReplyId, "DELEGATION_STALE");
  }
  requireFact(isBenchmarkRun(measurement) && isBenchmarkRun(reference) && measurement.projectId === projectId &&
    measurement.runId === run.id && reference.runId === baseline.id && measurement.status === run.status && reference.status === baseline.status &&
    (!proposal.runId || proposal.runId === measurement.runId) && (!saved.runId || saved.runId === measurement.runId) &&
    (variant.approvalStatus === "approved" || variant.environment === candidate.sourceEnvironment) &&
    measurement.capabilityId === variant.capabilityId && measurement.implementationId === variant.implementationId &&
    measurement.implementationDigest === hash([variant.capabilityId, variant.implementationId, variant.revision, variant.sourceDigest,
      variant.artifactDigest, variant.inputContract, variant.outputContract, variant.effectContract]) &&
    measurement.revision === variant.revision && measurement.artifactDigest === variant.artifactDigest &&
    measurement.sourceDigest === variant.sourceDigest && (measurement.sourceRevision ?? measurement.commit) === variant.sourceRevision &&
    measurement.environmentRevision === candidate.sourceEnvironmentRevision && measurement.environment === candidate.sourceEnvironment &&
    (!measurement.repositoryId || candidate.repositoryRevision[measurement.repositoryId] === variant.sourceRevision) &&
    verified?.passed === true && verified.projectId === projectId, "BENCHMARK_BINDING_STALE");
  const stored = (comparison.comparison ?? comparison) as Data;
  const recalculated = compareBenchmarks(reference, measurement, {
    verification: verified, minimumImprovementPct: stored.minimumImprovementPct as number | undefined,
    additionalCostMs: stored.additionalCostMs as number | undefined,
  });
  requireFact(recalculated.outcome === "confirmed_improvement" && comparison.improvementPct === recalculated.improvementPct &&
    (!comparison.comparison || stored.digest === recalculated.digest) &&
    measurement.digest === variant.benchmark.evidenceDigest && verified.digest === variant.correctnessDigest, "IMPROVEMENT_UNCONFIRMED");
  const budgetId = "perf-budget-" + hash([projectId, variant.capabilityId]).slice(7);
  if (await repo.get("performance_records", budgetId)) {
    const budget = await record(repo, projectId, budgetId, "budget");
    requireFact(budget.capabilityId === variant.capabilityId, "BUDGET_SCOPE_MISMATCH");
    const assessment = evaluatePerformanceBudget(budget, {
      metrics: measurement.metrics, status: measurement.status, improvementPct: recalculated.improvementPct,
    });
    requireFact(!assessment.blocking, "BUDGET_BLOCKED");
  }
  const review = await proposalReview(repo, proposal, at);
  return sign({ ...review, proposalId: proposal.id, proposalRevision: proposal.revision, proposalDigest: proposal.digest,
    variantDigest: variantDigest(variant), comparisonDigest: comparison.digest, verificationDigest: verification.digest,
    measurementDigest: measurement.digest, referenceDigest: reference.digest, qaReceiptId: candidate.qaVerificationReceiptId,
    qaDigest: candidate.qaVerificationDigest, candidateDigest: candidate.candidateDigest });
}

type ReleaseInput = { projectId: string; proposal: Data; publicationId: string; variant: PerformanceVariant; host: PerformanceHost };
export async function assertPerformanceRelease(repo: Repo, input: ReleaseInput, at: string) {
  const { projectId, publicationId, variant, host, proposal } = input;
  const { publication, approval, candidate } = await FactoryReleasePipeline.assertPublished(repo, projectId, publicationId, at).catch(error => {
    if (error instanceof FactoryError) throw new Error(error.code.startsWith("HUMAN_LOCK_") ? error.code : "PERFORMANCE_" + error.code);
    if (error instanceof Error && /^(?:DELEGATION|QA|FACTORY)_/.test(error.message)) throw new Error("PERFORMANCE_EVIDENCE_STALE");
    throw error;
  });
  const ref = candidate.performance;
  requireFact(ref && ref.proposalId === proposal.id && ref.proposalDigest === proposal.digest &&
    proposal.digest === performanceRecordDigest(proposal) && proposal.projectId === projectId && publication.performanceEvidenceDigest,
    "APPROVED_PUBLICATION_REQUIRED");
  const { variant: stored } = await findVariant(repo, projectId, ref.implementationId, ref.revision);
  requireFact(variantDigest(variant) === variantDigest(stored) && variant.approvalStatus !== "revoked", "VARIANT_BINDING_STALE");
  const issues = checkCompatibility({ ...variant, environment: "production" }, host, "production", Date.parse(at));
  requireFact(!issues.length, "HOST_INCOMPATIBLE");
  const binding = host.bindings.find(b => b.machineId === ref.machineId)!;
  return sign({ projectId, publicationId, proposalId: ref.proposalId, proposalDigest: ref.proposalDigest,
    capabilityId: variant.capabilityId, implementationId: variant.implementationId, revision: variant.revision,
    variantDigest: variantDigest(variant), artifactDigest: ref.artifactDigest, sourceDigest: variant.sourceDigest,
    candidateId: candidate.id, candidateDigest: candidate.candidateDigest, approvalReceiptId: approval.id,
    approvalDigest: approval.approvalDigest, qaReceiptId: approval.qaReceiptId, qaDigest: approval.qaReceiptDigest,
    evidenceDigest: publication.performanceEvidenceDigest, publicationReceiptId: publication.reconcileReceiptId ?? publication.receiptId!,
    humanLockSnapshotDigest: publication.humanLockSnapshotDigest, humanApprovalReceiptIds: publication.humanApprovalReceiptIds ?? [],
    machineId: ref.machineId, hostId: (binding.target ?? host).hostId, generation: binding.generation, checkedAt: at });
}
export type PerformanceReleaseProof = Awaited<ReturnType<typeof assertPerformanceRelease>>;

/** Revalidate on production admission, including a restored registry. Avoid
 * treating a saved approvalStatus bit or a historical capability as authority. */
export async function assertActivePerformanceRelease(repo: Repo, input: Data, host: PerformanceHost, at: string) {
  const saved = await record(repo, String(input.projectId), input.id, "variant");
  const proof = saved.proof as PerformanceReleaseProof;
  const variant = saved.variant as PerformanceVariant;
  requireFact(saved.status === "approved" && input.digest === saved.digest && performanceRecordDigest(input) === saved.digest &&
    variant.approvalStatus === "approved" && variant.environment === "production" && matches(variant, proof), "ACTIVATION_STALE");
  if (requiresPerformanceExtension(saved, variant)) {
    const receipt = saved.extension as Data;
    requireFact(receipt?.status === "completed" && receipt.operation === "load" && receipt.effectState === "applied" &&
      receipt.digest === performanceRecordDigest(receipt) && receipt.proofDigest === proof.digest &&
      receipt.generation === proof.generation && receipt.machineId === proof.machineId && receipt.hostId === proof.hostId &&
      receipt.artifactDigest === variant.artifactDigest, "EXTENSION_RECEIPT_REQUIRED");
  }
  const proposal = await record(repo, saved.projectId, proof.proposalId, "proposal");
  const current = await assertPerformanceRelease(repo, { projectId: saved.projectId, proposal, publicationId: proof.publicationId, variant, host }, at);
  const { digest: _checked, ...body } = current;
  requireFact(hash({ ...body, checkedAt: proof.checkedAt }) === proof.digest, "ACTIVATION_STALE");
  return proof;
}

type RetireInput = { projectId: string; variant: PerformanceVariant; proof: PerformanceReleaseProof; reason: string };
const matches = (variant: PerformanceVariant, proof: PerformanceReleaseProof) => proof &&
  proof.projectId === variant.projectId && proof.implementationId === variant.implementationId &&
  proof.artifactDigest === variant.artifactDigest && proof.revision === variant.revision && proof.machineId === variant.machineId &&
  proof.variantDigest === variantDigest(variant) && proof.digest === performanceRecordDigest(proof);

/** Revocation deliberately remains possible after a host or QA has gone stale. */
export async function revokePerformanceRelease(repo: Repo, input: RetireInput, at: string) {
  const { projectId, variant, proof, reason } = input;
  requireFact(typeof reason === "string" && reason.trim() && reason.length <= 2000, "REASON_REQUIRED");
  const { saved, variant: current } = await findVariant(repo, projectId, variant.implementationId, variant.revision);
  requireFact(current.approvalStatus === "approved" && matches(current, proof) && matches(variant, proof) &&
    (saved.proof as Data)?.digest === proof.digest, "ACTIVATION_STALE");
  return sign({ projectId, implementationId: current.implementationId, revision: current.revision, artifactDigest: current.artifactDigest,
    proofDigest: proof.digest, status: "revoked" as const, reason: reason.trim(), revokedAt: at });
}

export async function rollbackPerformanceRelease(repo: Repo, input: RetireInput & {
  previous: PerformanceReleaseProof; previousVariant: PerformanceVariant; host: PerformanceHost;
}, at: string) {
  const { projectId, proof, previous, previousVariant, host } = input;
  await revokePerformanceRelease(repo, input, at);
  const current = (await repo.get("production_publications_pipeline", proof.publicationId))?.payload;
  const head = (await repo.get("factory_emergency_states", "release-head:" + projectId))?.payload;
  requireFact(current?.status === "rolled_back" && current.projectId === projectId && current.candidateDigest === proof.candidateDigest &&
    current.rollbackReceiptId && current.previousPublicationId === previous.publicationId && head?.activePublicationId === previous.publicationId &&
    !head.pendingId && head.projectId === projectId && previous.capabilityId === proof.capabilityId && matches(previousVariant, previous),
    "ROLLBACK_REQUIRED");
  const actions = await repo.list("production_emergency_actions", "project_id=? AND target_id=?", [projectId, proof.publicationId]);
  requireFact(actions.some(a => a.payload.action === "rollback" && ["applied", "reconciled"].includes(String(a.status)) &&
    a.payload.receiptId === current.rollbackReceiptId && a.payload.targetGeneration === current.expectedGeneration), "ROLLBACK_RECEIPT_REQUIRED");
  const proposal = await record(repo, projectId, previous.proposalId, "proposal");
  return assertPerformanceRelease(repo, { projectId, publicationId: previous.publicationId, proposal, variant: previousVariant, host }, at);
}

export type PerformanceExtensionCall = {
  requestId: string; operation: "load" | "unload"; projectId: string; machineId: string; hostId: string;
  implementationId: string; revision: number; artifactDigest: string; proofDigest: string; generation: number;
  leaseToken: string; resources: PerformanceVariant["resources"]; signal: AbortSignal;
};
export type PerformanceExtensionMachine = {
  apply(call: PerformanceExtensionCall): Promise<{
    requestId: string; operation: "load" | "unload"; machineId: string; generation: number; artifactDigest: string;
    receiptId: string; status: "completed" | "failed" | "unknown"; effectState: "applied" | "none" | "unknown";
  }>;
};
export const requiresPerformanceExtension = (saved: Data, variant: PerformanceVariant) => saved.native === true || !!variant.compatibility.abi;

/** Caller commits the intent first. Only the bound Machine can load/unload a
 * staged immutable artifact. An uncertain reply must not be retried. */
export async function requestPerformanceExtension(machine: PerformanceExtensionMachine, input: {
  operation: "load" | "unload"; proof: PerformanceReleaseProof; variant: PerformanceVariant; host: PerformanceHost; requestId: string;
}, at: string) {
  const { operation, proof, variant, host, requestId } = input;
  requireFact(typeof machine?.apply === "function" && matches(variant, proof) && requestId?.trim() &&
    ["load", "unload"].includes(operation), "EXTENSION_REQUEST_INVALID");
  const binding = host.bindings.find(row => row.machineId === variant.machineId);
  requireFact(binding?.authorized && binding.leaseToken && binding.leaseUntilMs > Date.parse(at) &&
    binding.generation === proof.generation && (binding.target ?? host).hostId === proof.hostId, "EXTENSION_LEASE_STALE");
  if (operation === "load") requireFact(checkCompatibility({ ...variant, environment: "production" }, host, "production", Date.parse(at)).length === 0, "HOST_INCOMPATIBLE");
  const base = {
    operation, requestId, projectId: proof.projectId, machineId: proof.machineId, hostId: proof.hostId,
    implementationId: proof.implementationId, revision: proof.revision, artifactDigest: proof.artifactDigest,
    proofDigest: proof.digest, generation: proof.generation,
  };
  const controller = new AbortController();
  const timeout = Math.min(variant.resources.timeoutMs, binding.leaseUntilMs - Date.parse(at));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      machine.apply({ ...base, leaseToken: binding.leaseToken, resources: structuredClone(variant.resources), signal: controller.signal }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("TIMEOUT")); }, timeout); }),
    ]);
    if (response.operation === operation && response.requestId === requestId && response.machineId === proof.machineId &&
        response.generation === proof.generation && response.artifactDigest === proof.artifactDigest &&
        typeof response.receiptId === "string" && /^[\w.:-]{1,256}$/.test(response.receiptId) &&
        ((response.status === "completed" && response.effectState === "applied") || (response.status === "failed" && response.effectState === "none")))
      return sign({ ...base, status: response.status, receiptId: response.receiptId, effectState: response.effectState });
  } catch { /* Host may have applied the operation before the transport failed. */ }
  finally { if (timer) clearTimeout(timer); }
  return sign({ ...base, status: "unknown" as const, effectState: "unknown" as const, receiptId: "unknown:" + hash(base) });
}

type Governance = {
  projectId: string; host: PerformanceHost; variant: PerformanceVariant; record: Data;
  actorId: string; requestId: string; extensionMachine?: PerformanceExtensionMachine;
};

/** No Machine I/O in this transaction. The host command authorizes the actor,
 * checks revision and generation, and commits the returned fields and audit. */
export async function governPerformanceRelease(repo: Repo, op: string, args: Data, context: Governance, at: string): Promise<Data> {
  const { projectId, host, variant, actorId, requestId } = context;
  const saved = await record(repo, projectId, context.record.id, "variant");
  requireFact(saved.digest === context.record.digest && saved.revision === args.expectedRevision && saved.generation === args.generation &&
    saved.digest === performanceRecordDigest(context.record) && variantDigest(variant) === variantDigest(saved.variant as PerformanceVariant) &&
    saved.status === variant.approvalStatus && actorId && requestId, "ACTIVATION_STALE");
  const extension = requiresPerformanceExtension(saved, variant);
  if (op === "perf.activate") {
    requireFact((saved.status === "verified" || saved.status === "approved") && typeof args.publicationId === "string", "ACTIVATION_STALE");
    const proposal = await record(repo, projectId, args.proposalId, "proposal");
    const proof = await assertPerformanceRelease(repo, { projectId, proposal, variant, publicationId: args.publicationId, host }, at);
    if (saved.status === "approved") {
      const old = saved.proof as PerformanceReleaseProof;
      requireFact(matches(variant, old) && old.publicationId === proof.publicationId &&
        old.hostId === proof.hostId && proof.generation > old.generation, "ACTIVATION_STALE");
    }
    requireFact(!extension || !!context.extensionMachine, "EXTENSION_MACHINE_REQUIRED");
    return { variant: { ...variant, approvalStatus: "approved", environment: "production" }, environment: "production", status: "approved", proof, actorId, requestId };
  }
  requireFact(op === "perf.rollback" || op === "perf.revoke", "RELEASE_OPERATION_INVALID");
  const proof = saved.proof as PerformanceReleaseProof;
  const input = { projectId, variant, proof, reason: args.reason as string };
  const revocation = await revokePerformanceRelease(repo, input, at);
  const revoked = { variant: { ...variant, approvalStatus: "revoked" }, status: "revoked", proof, revocation, actorId, requestId };
  if (op === "perf.revoke") return revoked;
  const current = (await repo.get("production_publications_pipeline", proof.publicationId))?.payload;
  requireFact(current?.status === "rolled_back" && current.previousPublicationId, "ROLLBACK_REQUIRED");
  const candidates = await repo.list("performance_records", "project_id=? AND kind=?", [projectId, "variant"]);
  const previous = candidates.filter(row => row.status === "approved" && (row.payload.proof as Data)?.publicationId === current.previousPublicationId);
  requireFact(previous.length === 1, "ROLLBACK_TARGET_INVALID");
  const target = await record(repo, projectId, previous[0]!.id, "variant");
  const previousVariant = target.variant as PerformanceVariant;
  const rollbackProof = await rollbackPerformanceRelease(repo, { ...input, previous: target.proof as PerformanceReleaseProof, previousVariant, host }, at);
  await assertActivePerformanceRelease(repo, target, host, at);
  return { ...revoked, rollbackProof, restoredRecord: { ...target, rollbackProof } };
}
