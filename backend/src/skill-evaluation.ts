import { canonicalBytes, digestBytes, randomUuid } from "./legacy/foundation";
import type { ProfessorDevelopmentRepository as Repository, PersistedEntity } from "./professor-development-store";
import { savePerformanceRecord, performanceRecordDigest, type PerformanceRecord } from "./performance-store";
import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import {
  applyReviewRecord, createReviewComment, createReviewCycle, createReviewRecord, hostReviewCriteriaDigest,
  type ReviewComment, type ReviewCycle, type ReviewPrincipal, type ReviewRecord,
} from "./unified-review";
import { createProfessorSkill, transitionProfessorSkillStatus, type ProfessorSkill, type ProfessorSkillReview } from "./professor-skills";
import { SystemClock, type Clock } from "./legacy/foundation";

export const skillEvaluationStatuses = ["draft", "trial", "benchmark", "review", "accepted", "rejected", "blocked", "stale", "active"] as const;
export type SkillEvaluationStatus = typeof skillEvaluationStatuses[number];
export const skillEvaluationVariantKinds = ["no_skill", "old", "new"] as const;
export type SkillEvaluationVariantKind = typeof skillEvaluationVariantKinds[number];
export const skillEvaluationOutcomeStatuses = ["confirmed_improvement", "no_significant_change", "regression", "inconclusive", "incompatible", "blocked", "failed", "unknown_effect"] as const;
export type SkillEvaluationOutcomeStatus = typeof skillEvaluationOutcomeStatuses[number];

export type SkillEvaluationVariant = {
  variantId: string;
  kind: SkillEvaluationVariantKind;
  skillId?: string;
  versionId?: string;
  contentDigest?: string;
  blindLabel: string;
};

export type SkillEvaluationMetric = {
  name: string;
  baseline: number;
  candidate: number;
  unit?: string;
  direction?: "higher" | "lower";
  tolerance?: number;
};

export type SkillEvaluationRun = {
  runId: string;
  evaluationId: string;
  variantId: string;
  inputDigest: string;
  workloadDigest: string;
  environmentDigest: string;
  sourceRevision?: string;
  metrics: SkillEvaluationMetric[];
  outputDigest: string;
  correctnessDigest: string;
  artifactDigest?: string;
  sideEffectState: "none" | "unknown" | "blocked";
  receiptId: string;
  generation: number;
  createdAt: string;
};

export type SkillEvaluationComparison = {
  status: SkillEvaluationOutcomeStatus;
  baselineVariantId: string;
  candidateVariantId: string;
  metrics: SkillEvaluationMetric[];
  correctnessEqual: boolean;
  isolationVerified: boolean;
  comparisonDigest: string;
  reason?: string;
};

export type SkillEvaluation = {
  id: string;
  projectId: string;
  skillId: string;
  oldVersionId?: string;
  newVersionId?: string;
  requestId: string;
  subjectRevision: number;
  status: SkillEvaluationStatus;
  revision: number;
  generation: number;
  workloadDigest: string;
  inputDigest: string;
  environmentDigest: string;
  isolationDigest: string;
  blindEvaluatorDigest: string;
  variants: SkillEvaluationVariant[];
  runs: SkillEvaluationRun[];
  comparison?: SkillEvaluationComparison;
  reviewCycleId?: string;
  reviewId?: string;
  reviewReceiptId?: string;
  humanLockSnapshotDigest?: string;
  createdAt: string;
  updatedAt: string;
};

type Data = Record<string, unknown>;
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const text = (value: unknown, code: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[/\x00-\x1f]|vault:\/\/|Bearer\s+/i.test(value)) throw new Error(code);
  return value.trim();
};
const statusSet = new Set<string>(skillEvaluationStatuses);
const kindSet = new Set<string>(skillEvaluationVariantKinds);
const now = (clock?: Clock) => (clock ?? new SystemClock()).now().toISOString();

function validateMetric(metric: SkillEvaluationMetric): SkillEvaluationMetric {
  if (!metric || typeof metric.name !== "string" || !metric.name.trim() ||
      !Number.isFinite(metric.baseline) || !Number.isFinite(metric.candidate)) throw new Error("SKILL_EVALUATION_METRIC_INVALID");
  if (metric.direction !== undefined && metric.direction !== "higher" && metric.direction !== "lower") throw new Error("SKILL_EVALUATION_METRIC_DIRECTION_INVALID");
  if (metric.tolerance !== undefined && (!Number.isFinite(metric.tolerance) || metric.tolerance < 0)) throw new Error("SKILL_EVALUATION_METRIC_TOLERANCE_INVALID");
  return { ...metric };
}

function variantLabels(evaluationId: string, variants: readonly SkillEvaluationVariant[]): SkillEvaluationVariant[] {
  return variants.map((variant, index) => ({ ...variant, blindLabel: digest(["mao.skill-evaluation/blind/1", evaluationId, index, variant.variantId]).slice(7, 19) }));
}

function validateVariant(variant: SkillEvaluationVariant): SkillEvaluationVariant {
  if (!kindSet.has(variant.kind) || !text(variant.variantId, "SKILL_EVALUATION_VARIANT_ID_INVALID")) throw new Error("SKILL_EVALUATION_VARIANT_INVALID");
  if (variant.kind === "new" && (!variant.skillId || !variant.versionId || !variant.contentDigest)) throw new Error("SKILL_EVALUATION_NEW_VERSION_REQUIRED");
  if ((variant.kind === "old" || variant.kind === "new") && !variant.skillId) throw new Error("SKILL_EVALUATION_SKILL_REQUIRED");
  return { ...variant };
}

function assertStatus(value: string): asserts value is SkillEvaluationStatus {
  if (!statusSet.has(value)) throw new Error("SKILL_EVALUATION_STATUS_INVALID");
}

export function blindEvaluatorContext(evaluation: SkillEvaluation): { evaluationId: string; variants: Array<{ variantId: string; label: string }>; digest: string } {
  const variants = evaluation.variants.map(({ variantId, blindLabel }) => ({ variantId, label: blindLabel }));
  return { evaluationId: evaluation.id, variants, digest: digest(["mao.skill-evaluation/blind-context/1", evaluation.id, variants]) };
}

export function skillEvaluationDigest(evaluation: SkillEvaluation): string {
  const { digest: _ignored, ...body } = evaluation as SkillEvaluation & { digest?: string };
  return digest(body);
}

export function createSkillEvaluation(input: {
  id?: string; projectId: string; skillId: string; oldVersionId?: string; newVersionId?: string; requestId: string;
  subjectRevision?: number; workloadDigest: string; inputDigest: string; environmentDigest: string; isolationDigest: string;
  variants?: Array<Omit<SkillEvaluationVariant, "blindLabel"> & { blindLabel?: string }>; generation?: number; createdAt?: string; clock?: Clock;
}): SkillEvaluation {
  const createdAt = input.createdAt ?? now(input.clock);
  const id = input.id ?? "skill-evaluation:" + digest([input.projectId, input.skillId, input.requestId]).slice(7);
  const variants: SkillEvaluationVariant[] = input.variants?.map(variant => validateVariant({ ...variant, blindLabel: variant.blindLabel ?? "" })) ?? [];
  if (!variants.length) {
    if (input.oldVersionId) variants.push({ variantId: "old", kind: "old", skillId: input.skillId, versionId: input.oldVersionId, blindLabel: "" });
    variants.push({ variantId: "new", kind: "new", skillId: input.skillId, versionId: text(input.newVersionId, "SKILL_EVALUATION_NEW_VERSION_REQUIRED"), blindLabel: "" });
    variants.push({ variantId: "no-skill", kind: "no_skill", blindLabel: "" });
  }
  if (!variants.some(v => v.kind === "new") || !variants.some(v => v.kind === "old" || v.kind === "no_skill")) throw new Error("SKILL_EVALUATION_BASELINE_REQUIRED");
  const evaluation: SkillEvaluation = {
    id, projectId: text(input.projectId, "SKILL_EVALUATION_PROJECT_REQUIRED"), skillId: text(input.skillId, "SKILL_EVALUATION_SKILL_REQUIRED"),
    ...(input.oldVersionId ? { oldVersionId: text(input.oldVersionId, "SKILL_EVALUATION_OLD_VERSION_INVALID") } : {}),
    ...(input.newVersionId ? { newVersionId: text(input.newVersionId, "SKILL_EVALUATION_NEW_VERSION_INVALID") } : {}),
    requestId: text(input.requestId, "SKILL_EVALUATION_REQUEST_REQUIRED"), subjectRevision: Math.max(1, Math.trunc(input.subjectRevision ?? 1)),
    status: "draft", revision: 1, generation: Math.max(0, Math.trunc(input.generation ?? 0)),
    workloadDigest: text(input.workloadDigest, "SKILL_EVALUATION_WORKLOAD_DIGEST_REQUIRED"),
    inputDigest: text(input.inputDigest, "SKILL_EVALUATION_INPUT_DIGEST_REQUIRED"),
    environmentDigest: text(input.environmentDigest, "SKILL_EVALUATION_ENVIRONMENT_DIGEST_REQUIRED"),
    isolationDigest: text(input.isolationDigest, "SKILL_EVALUATION_ISOLATION_DIGEST_REQUIRED"),
    blindEvaluatorDigest: "", variants: [], runs: [], createdAt, updatedAt: createdAt,
  };
  evaluation.variants = variantLabels(evaluation.id, variants);
  evaluation.blindEvaluatorDigest = blindEvaluatorContext(evaluation).digest;
  return evaluation;
}

export function transitionSkillEvaluation(evaluation: SkillEvaluation, next: SkillEvaluationStatus, input: {
  comparison?: SkillEvaluationComparison; reviewApproved?: boolean; humanApproved?: boolean; humanLockSnapshotDigest?: string; updatedAt?: string; clock?: Clock;
} = {}): SkillEvaluation {
  assertStatus(next);
  const current = evaluation.status;
  const allowed: Record<SkillEvaluationStatus, SkillEvaluationStatus[]> = {
    draft: ["trial", "blocked", "stale"], trial: ["benchmark", "blocked", "stale"], benchmark: ["review", "blocked", "stale"],
    review: ["accepted", "rejected", "blocked", "stale"], accepted: ["active", "stale"], active: ["stale", "blocked"],
    rejected: ["trial", "stale"], blocked: ["trial", "stale"], stale: ["trial", "stale"],
  };
  if (current !== next && !allowed[current].includes(next)) throw new Error("SKILL_EVALUATION_TRANSITION_INVALID");
  if (next === "benchmark" && !evaluation.runs.length) throw new Error("SKILL_EVALUATION_RUN_REQUIRED");
  if (next === "review" && !input.comparison && !evaluation.comparison) throw new Error("SKILL_EVALUATION_COMPARISON_REQUIRED");
  if (next === "accepted" && !input.reviewApproved) throw new Error("SKILL_EVALUATION_REVIEW_REQUIRED");
  if (next === "active" && (!input.reviewApproved || input.humanApproved === false)) throw new Error("SKILL_EVALUATION_HUMAN_APPROVAL_REQUIRED");
  const comparison = input.comparison ?? evaluation.comparison;
  return { ...evaluation, status: next, ...(comparison ? { comparison } : {}), ...(input.humanLockSnapshotDigest ? { humanLockSnapshotDigest: input.humanLockSnapshotDigest } : {}), revision: evaluation.revision + (current === next ? 0 : 1), updatedAt: input.updatedAt ?? now(input.clock) };
}

export function recordSkillEvaluationRun(evaluation: SkillEvaluation, run: Omit<SkillEvaluationRun, "evaluationId">): SkillEvaluation {
  if (evaluation.status !== "trial" && evaluation.status !== "benchmark") throw new Error("SKILL_EVALUATION_RUN_STAGE_INVALID");
  if (run.inputDigest !== evaluation.inputDigest || run.workloadDigest !== evaluation.workloadDigest || run.environmentDigest !== evaluation.environmentDigest) throw new Error("SKILL_EVALUATION_CONTEXT_MISMATCH");
  if (!evaluation.variants.some(variant => variant.variantId === run.variantId)) throw new Error("SKILL_EVALUATION_VARIANT_NOT_FOUND");
  if (run.sideEffectState !== "none") throw new Error(run.sideEffectState === "unknown" ? "SKILL_EVALUATION_UNKNOWN_EFFECT" : "SKILL_EVALUATION_SIDE_EFFECT_FORBIDDEN");
  if (!run.outputDigest || !run.correctnessDigest || !run.receiptId) throw new Error("SKILL_EVALUATION_RECEIPT_REQUIRED");
  if (evaluation.runs.some(existing => existing.runId === run.runId)) {
    const existing = evaluation.runs.find(existing => existing.runId === run.runId)!;
    if (digest(existing) !== digest({ ...run, evaluationId: evaluation.id })) throw new Error("SKILL_EVALUATION_RUN_CONFLICT");
    return evaluation;
  }
  const next = { ...run, evaluationId: evaluation.id, metrics: run.metrics.map(validateMetric) };
  return { ...evaluation, runs: [...evaluation.runs, next], revision: evaluation.revision + 1, updatedAt: run.createdAt };
}

function metricImprovement(metric: SkillEvaluationMetric): number {
  const delta = metric.candidate - metric.baseline;
  return metric.direction === "lower" ? -delta : delta;
}

export function compareSkillEvaluation(evaluation: SkillEvaluation, input: {
  baselineVariantId?: string; candidateVariantId?: string; requiredVariantIds?: string[]; correctnessEqual?: boolean;
} = {}): SkillEvaluationComparison {
  const candidateVariantId = input.candidateVariantId ?? evaluation.variants.find(v => v.kind === "new")?.variantId;
  const baselineVariantId = input.baselineVariantId ?? evaluation.variants.find(v => v.kind === "old")?.variantId ?? evaluation.variants.find(v => v.kind === "no_skill")?.variantId;
  if (!candidateVariantId || !baselineVariantId) throw new Error("SKILL_EVALUATION_BASELINE_REQUIRED");
  const required = input.requiredVariantIds ?? evaluation.variants.map(v => v.variantId);
  const runs = required.map(variantId => evaluation.runs.find(run => run.variantId === variantId));
  if (runs.some(run => !run)) throw new Error("SKILL_EVALUATION_MISSING_VARIANT_RUN");
  if (runs.some(run => run!.sideEffectState !== "none")) throw new Error("SKILL_EVALUATION_ISOLATION_REQUIRED");
  const candidateRuns = evaluation.runs.filter(run => run.variantId === candidateVariantId);
  const baselineRuns = evaluation.runs.filter(run => run.variantId === baselineVariantId);
  if (!candidateRuns.length || !baselineRuns.length) throw new Error("SKILL_EVALUATION_COMPARISON_RUN_REQUIRED");
  const candidate = candidateRuns.at(-1)!;
  const baseline = baselineRuns.at(-1)!;
  const metrics = candidate.metrics.map(metric => ({ ...metric, baseline: baseline.metrics.find(item => item.name === metric.name)?.candidate ?? metric.baseline }));
  const correctnessEqual = input.correctnessEqual ?? candidate.correctnessDigest === baseline.correctnessDigest;
  const isolationVerified = evaluation.isolationDigest.length > 0 && candidate.sideEffectState === "none" && baseline.sideEffectState === "none";
  const significant = metrics.some(metric => Math.abs(metricImprovement(metric)) > (metric.tolerance ?? 0));
  const status: SkillEvaluationOutcomeStatus = !correctnessEqual ? "incompatible" : significant ? "confirmed_improvement" : "no_significant_change";
  const comparison = { status, baselineVariantId, candidateVariantId, metrics, correctnessEqual, isolationVerified, comparisonDigest: digest(["mao.skill-evaluation/comparison/1", evaluation.id, evaluation.revision, metrics, correctnessEqual, isolationVerified]) };
  return comparison;
}

export async function saveSkillEvaluation(repository: Repository, evaluation: SkillEvaluation): Promise<SkillEvaluation> {
  const record: PerformanceRecord = { id: evaluation.id, projectId: evaluation.projectId, kind: "skill_evaluation", subjectId: evaluation.skillId,
    requestId: evaluation.requestId, status: evaluation.status, revision: evaluation.revision, generation: evaluation.generation,
    createdAt: evaluation.createdAt, updatedAt: evaluation.updatedAt, payload: evaluation, evaluationDigest: skillEvaluationDigest(evaluation) } as PerformanceRecord & { payload: SkillEvaluation; evaluationDigest: string };
  const saved = await savePerformanceRecord(repository, record);
  return (saved.payload ?? evaluation) as SkillEvaluation;
}

export async function loadSkillEvaluation(repository: Repository, id: string): Promise<SkillEvaluation | undefined> {
  const row = await repository.get("performance_records", id);
  if (!row || row.payload.kind !== "skill_evaluation") return undefined;
  const evaluation = row.payload.payload as SkillEvaluation;
  if (skillEvaluationDigest(evaluation) !== row.payload.evaluationDigest && row.payload.evaluationDigest) throw new Error("SKILL_EVALUATION_DIGEST_INVALID");
  return evaluation;
}

export async function beginSkillEvaluation(repository: Repository, input: Parameters<typeof createSkillEvaluation>[0]): Promise<SkillEvaluation> {
  const evaluation = createSkillEvaluation(input);
  return withReviewTransaction(repository, async tx => {
    const existing = await tx.get("performance_records", evaluation.id);
    if (existing) {
      const prior = existing.payload.payload as SkillEvaluation;
      if (prior.requestId !== evaluation.requestId || prior.projectId !== evaluation.projectId || prior.skillId !== evaluation.skillId) throw new Error("SKILL_EVALUATION_REQUEST_CONFLICT");
      return prior;
    }
    await saveSkillEvaluation(tx, evaluation);
    return evaluation;
  });
}

export async function submitSkillEvaluationReview(repository: Repository, evaluation: SkillEvaluation, reviewer: ReviewPrincipal, input: {
  criteria?: unknown; requestId: string; decision?: "accepted" | "changes_requested" | "rejected"; reason?: string; advisory?: boolean;
}): Promise<{ evaluation: SkillEvaluation; cycle: ReviewCycle; review: ReviewRecord; comment: ReviewComment }> {
  const at = repository.now().toISOString();
  const lock = await resolveStoredHumanLock(repository, { projectId: evaluation.projectId, subjectType: "skill", subjectId: evaluation.skillId, subjectRevision: evaluation.subjectRevision }, at);
  const criteria = input.criteria ?? { kind: "skill-evaluation", skillId: evaluation.skillId, newVersionId: evaluation.newVersionId, comparison: evaluation.comparison };
  const reviewerForkDigest = digest(["mao.skill-evaluation/reviewer-fork/1", blindEvaluatorContext(evaluation), reviewer.principalId, reviewer.principalKind]);
  const cycle = createReviewCycle({ reviewCycleId: evaluation.reviewCycleId ?? "skill-cycle:" + evaluation.id, subjectType: "skill", subjectId: evaluation.skillId, projectId: evaluation.projectId,
    subjectRevision: evaluation.subjectRevision, publisher: { principalId: evaluation.skillId, principalKind: "skill" }, publisherForkDigest: evaluation.blindEvaluatorDigest,
    runSnapshotDigest: evaluation.isolationDigest, criteriaDigest: hostReviewCriteriaDigest({ subjectType: "skill", subjectId: evaluation.skillId, projectId: evaluation.projectId, subjectRevision: evaluation.subjectRevision, criteria }),
    reviewerForkDigest, createdAt: at });
  const comment = createReviewComment({ subjectType: "skill", subjectId: evaluation.skillId, projectId: evaluation.projectId, reviewCycleId: cycle.reviewCycleId,
    subjectRevision: evaluation.subjectRevision, author: reviewer, body: input.reason ?? "Skill evaluation review", createdAt: at });
  const reviewReceiptId = "skill-review-receipt:" + digest([evaluation.id, cycle.reviewCycleId, input.requestId]);
  const review = createReviewRecord({ cycle, reviewer, reviewerForkDigest, criteriaDigest: cycle.criteriaDigest,
    decision: input.decision ?? "accepted", advisory: input.advisory ?? lock.locked, humanLockSnapshotDigest: lock.snapshotDigest,
    recommendationCommentIds: [], reviewReceiptId, reviewReceiptDigest: digest([evaluation.id, cycle.reviewCycleId, comment.commentId, input.requestId]), createdAt: at });
  const next = applyReviewRecord(cycle, review);
  await repository.saveReviewCycle({ id: cycle.reviewCycleId, status: next.status, revision: next.revision ?? 1, payload: { ...next, skillEvaluationId: evaluation.id }, createdAt: at, updatedAt: at });
  await repository.saveReviewComment({ id: comment.commentId, status: comment.status, revision: 1, payload: comment, createdAt: at, updatedAt: at });
  await repository.saveReviewCommentRevision({ id: comment.commentId + ":r1", status: comment.status, revision: 1, payload: comment, createdAt: at, updatedAt: at });
  await repository.saveReviewRecord({ id: review.reviewId, status: review.decision, revision: 1, payload: review, createdAt: at, updatedAt: at });
  await repository.saveReviewReceipt({ id: reviewReceiptId, status: review.decision, revision: 1, payload: { ...review, evaluationId: evaluation.id }, createdAt: at, updatedAt: at });
  return { evaluation: { ...evaluation, status: next.status === "human_approval_pending" ? "review" : next.status as SkillEvaluationStatus, reviewCycleId: cycle.reviewCycleId, reviewId: review.reviewId, reviewReceiptId }, cycle: next, review, comment };
}

export async function activateSkillEvaluation(repository: Repository, evaluation: SkillEvaluation, input: {
  review: ReviewRecord; humanApproved?: boolean; requestId: string;
}): Promise<SkillEvaluation> {
  const humanApprovalReview = input.review.decision === "human_approval_pending" && input.humanApproved === true;
  if ((input.review.decision !== "accepted" && !humanApprovalReview) || input.review.reviewReceiptId !== evaluation.reviewReceiptId) throw new Error("SKILL_EVALUATION_REVIEW_REQUIRED");
  const lock = await resolveStoredHumanLock(repository, { projectId: evaluation.projectId, subjectType: "skill", subjectId: evaluation.skillId, subjectRevision: evaluation.subjectRevision });
  if (lock.locked && !lock.approved && input.humanApproved !== true) throw new Error("SKILL_EVALUATION_HUMAN_APPROVAL_REQUIRED");
  const next = transitionSkillEvaluation({ ...evaluation, status: "accepted" }, "active", { reviewApproved: true, humanApproved: lock.locked ? lock.approved : input.humanApproved, humanLockSnapshotDigest: lock.snapshotDigest });
  const skillRow = await repository.get("professor_skills", evaluation.skillId);
  if (skillRow) {
    const skill = skillRow.payload as ProfessorSkill;
    const skillReview: ProfessorSkillReview = { id: input.review.reviewId, skillId: skill.id, versionId: evaluation.newVersionId ?? skill.currentVersion, reviewerId: input.review.reviewerPrincipalId, decision: "approved", receiptId: input.review.reviewReceiptId, createdAt: input.review.createdAt };
    const nextSkill = transitionProfessorSkillStatus({ ...skill, status: "trial" }, "active", skill.ownerProfessorId, [skillReview]);
    await repository.saveProfessorSkill({ ...skillRow, payload: nextSkill, status: nextSkill.status, revision: Number(skillRow.revision ?? 0) + 1, updatedAt: next.updatedAt });
    await repository.saveProfessorSkillReview({ id: skillReview.id, status: "approved", revision: 1, payload: skillReview, createdAt: next.updatedAt, updatedAt: next.updatedAt });
  }
  await saveSkillEvaluation(repository, next);
  return next;
}
