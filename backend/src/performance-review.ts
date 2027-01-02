import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { isBenchmarkRun, type BenchmarkComparison, type BenchmarkRun, type BenchmarkVerification } from "./performance-benchmark";
import { performanceRecordDigest } from "./performance-store";
import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import type { ProfessorDevelopmentRepository as Repository } from "./professor-development-store";
import { hostReviewerForkDigest, saveReviewHandoff } from "./unified-review-http";
import {
  applyReviewOutcome, commentRevisionId, createReviewComment, createReviewCycle, createReviewRecord,
  hostReviewCriteriaDigest, reviewSubjectTypes, type ReviewComment, type ReviewCycle, type ReviewRecord, type ReviewSubjectType,
} from "./unified-review";

export const performanceBudgetLimits = {
  maxP95Ms: "p95Ms", maxP99Ms: "p99Ms", minThroughput: "throughput", maxMemoryBytes: "memoryBytes",
  maxPeakMemoryBytes: "peakMemoryBytes", maxColdStartMs: "coldStartMs", maxCpuMs: "cpuMs", maxGpuMs: "gpuMs",
  maxTokens: "tokens", maxExecutionCost: "executionCost", maxErrorRate: "errorRate", maxRegressionPct: "regressionPct",
} as const;
type Limit = keyof typeof performanceBudgetLimits;
type Limits = Partial<Record<Limit, number>>;
export type PerformanceBudget = Limits & {
  enabled?: boolean; mandatory?: boolean; limits?: Limits; id?: string; revision?: number;
  projectId?: string; capabilityId?: string; digest?: string;
};
type Violation = { limit: Limit; metric: string; actual: number; threshold: number; direction: "min" | "max" };
type Data = Record<string, unknown>;
const digest = (value: unknown) => digestBytes(canonicalBytes(JSON.parse(JSON.stringify(value))));
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

export function evaluatePerformanceBudget(budget: PerformanceBudget | undefined | null, measurement: Data) {
  const violations: Violation[] = [];
  const missing: string[] = [];
  const enabled = !!budget && budget.enabled !== false;
  const mandatory = enabled && budget?.mandatory === true;
  if (budget && (["mandatory", "enabled"] as const).some(key => budget[key] !== undefined && typeof budget[key] !== "boolean"))
    throw new Error("PERFORMANCE_BUDGET_INVALID");
  const limits = budget?.limits ?? budget ?? {};
  if (typeof limits !== "object" || Array.isArray(limits) ||
      Object.keys(limits).some(key => (budget?.limits !== undefined || /^(max|min)/.test(key)) && !own(performanceBudgetLimits, key)))
    throw new Error("PERFORMANCE_BUDGET_INVALID");
  const metrics = (measurement.metrics ?? measurement) as Data;
  const measured = measurement.status === undefined || measurement.status === "completed";
  const configured = (Object.keys(performanceBudgetLimits) as Limit[]).filter(key => own(limits, key));
  if (mandatory && !configured.length) throw new Error("PERFORMANCE_BUDGET_EMPTY");
  for (const limit of configured) {
    const threshold = limits[limit];
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 ||
        (limit === "maxErrorRate" && threshold > 1)) throw new Error("PERFORMANCE_BUDGET_INVALID");
    if (!enabled) continue;
    const metric = performanceBudgetLimits[limit];
    const value = metric === "regressionPct" && typeof measurement.improvementPct === "number" ?
      Math.max(0, -measurement.improvementPct) : metrics[metric];
    if (!measured || typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      missing.push(metric);
      continue;
    }
    const direction = limit === "minThroughput" ? "min" : "max";
    if (direction === "min" ? value < threshold : value > threshold) violations.push({ limit, metric, actual: value, threshold, direction });
  }
  const status = !measured ? "inconclusive" : !mandatory ? "advisory" : violations.length ? "regression" :
    missing.length ? "inconclusive" : "passed";
  return { status, enabled, mandatory, passed: status === "passed", violations, missing,
    blocking: mandatory && status !== "passed" };
}

export type PerformanceReviewInput = {
  projectId: string; principalId: string; principalKind: string; requestId: string;
  subjectType: ReviewSubjectType; subjectId: string; subjectRevision: number;
  run: BenchmarkRun; budget?: PerformanceBudget; comparison?: BenchmarkComparison; verification?: BenchmarkVerification;
  workItemId?: string; publisherPrincipalId?: string; repositoryId?: string; headCommit?: string;
};
type Subject = Pick<PerformanceReviewInput, "projectId" | "subjectId" | "subjectType" | "subjectRevision">;

async function verifyRun(repo: Repository, input: PerformanceReviewInput) {
  const { projectId, run, comparison, verification, budget } = input;
  if (!isBenchmarkRun(run) || run.projectId !== projectId || !["development", "test"].includes(run.environment))
    throw new Error("PERFORMANCE_RUN_INVALID");
  const stored = await repo.get("performance_records", run.runId);
  const source = stored?.payload;
  if (!source || source.projectId !== projectId || source.kind !== "run" || source.digest !== performanceRecordDigest(source) ||
      !isBenchmarkRun(source.measurement) || source.measurement.digest !== run.digest ||
      source.measurement.runId !== run.runId || source.revision !== stored?.revision ||
      source.generation === undefined || stored.status !== source.status || source.status !== run.status)
    throw new Error("PERFORMANCE_RUN_INTEGRITY");
  if (budget?.projectId && budget.projectId !== projectId || budget?.capabilityId && budget.capabilityId !== run.capabilityId)
    throw new Error("PERFORMANCE_BUDGET_SCOPE_MISMATCH");
  const savedPolicy = (await repo.list("performance_records", "project_id=? AND kind=?", [projectId, "budget"]))
    .find(row => row.payload.capabilityId === run.capabilityId)?.payload;
  if (savedPolicy) {
    const limits = budget?.limits ?? Object.fromEntries(Object.entries(budget ?? {}).filter(([key]) => own(performanceBudgetLimits, key)));
    if (savedPolicy.digest !== performanceRecordDigest(savedPolicy) || savedPolicy.enabled !== budget?.enabled ||
        savedPolicy.mandatory !== budget?.mandatory || digest(savedPolicy.limits) !== digest(limits) ||
        budget?.digest && budget.digest !== savedPolicy.digest) throw new Error("PERFORMANCE_BUDGET_STALE");
  }
  if (comparison && (comparison.candidateDigest !== run.digest || comparison.digest !== performanceRecordDigest(comparison)))
    throw new Error("PERFORMANCE_COMPARISON_MISMATCH");
  if (verification && (verification.projectId !== projectId || verification.digest !== performanceRecordDigest(verification) ||
      verification.workloadDigest !== run.workloadDigest || verification.candidateDigest !== run.implementationDigest ||
      verification.capabilityId !== run.capabilityId || (comparison?.verificationDigest && comparison.verificationDigest !== verification.digest)))
    throw new Error("PERFORMANCE_VERIFICATION_MISMATCH");
  return { source, savedPolicy };
}

async function reviewer(repo: Repository, input: PerformanceReviewInput) {
  const { principalId, principalKind, projectId } = input;
  if (!principalId?.trim() || !projectId?.trim() || !input.requestId?.trim()) throw new Error("PERFORMANCE_PRINCIPAL_REQUIRED");
  const agent = await repo.get("professor_agents", principalId);
  if (agent || principalId.startsWith("professor.") || ["professor", "agent"].includes(principalKind)) {
    if (!["professor", "agent"].includes(principalKind) || agent?.payload.kind !== "perf" || agent.status !== "active" ||
        agent.payload.status !== "active" || agent.payload.scope === "project" && agent.payload.projectId !== projectId)
      throw new Error("PERFORMANCE_REVIEW_FORBIDDEN");
  } else if (!["human", "foreman"].includes(principalKind) &&
    !(principalKind === "agent" && principalId === "foreman")) throw new Error("PERFORMANCE_REVIEW_FORBIDDEN");
  return { principalId, principalKind };
}

async function resolveTarget(repo: Repository, input: PerformanceReviewInput, at: string) {
  const { projectId, subjectId, subjectType, subjectRevision, run } = input;
  if (!reviewSubjectTypes.includes(subjectType) || !subjectId?.trim() || !Number.isSafeInteger(subjectRevision) || subjectRevision < 1)
    throw new Error("PERFORMANCE_SUBJECT_INVALID");
  const subject = { projectId, subjectId, subjectType, subjectRevision };
  const snapshot = subjectType === "pr" ? (await repo.list("qa_reviewer_snapshots", "project_id=? AND pr_id=?", [projectId, subjectId]))[0]?.payload : undefined;
  const repositoryId = snapshot?.repositoryId ?? input.repositoryId ?? run.repositoryId;
  const headCommit = snapshot?.headCommit ?? input.headCommit ?? run.commit ?? run.sourceRevision;
  if (subjectType === "pr" && (!headCommit || headCommit !== (run.commit ?? run.sourceRevision) ||
      input.headCommit && input.headCommit !== headCommit || input.repositoryId && input.repositoryId !== repositoryId ||
      (run.repositoryId && repositoryId !== run.repositoryId))) throw new Error("PERFORMANCE_PR_STALE");
  const repository = repositoryId ? await repo.get("project_repositories", String(repositoryId)) : undefined;
  if (repository && (repository.payload.projectId !== projectId ||
      subjectType === "pr" && repository.payload.currentRevision && repository.payload.currentRevision !== headCommit))
    throw new Error("PERFORMANCE_REPOSITORY_STALE");
  const workItemId = snapshot?.taskId ?? input.workItemId ?? subjectId;
  const item = await repo.get("development_work_items", String(workItemId));
  if (input.workItemId && input.workItemId !== workItemId || !item && (input.workItemId || snapshot?.taskId) ||
      item && (item.payload.projectId !== projectId || item.revision !== item.payload.revision ||
      snapshot?.workItemRevision && Number(snapshot.workItemRevision) !== item.revision ||
      workItemId === subjectId && (item.revision !== subjectRevision || item.payload.type !== subjectType)))
    throw new Error("PERFORMANCE_WORK_ITEM_STALE");
  const targets = [subject];
  if (item && item.id !== subjectId) targets.push({ projectId, subjectId: item.id, subjectType: item.payload.type as ReviewSubjectType, subjectRevision: Number(item.revision) });
  const locks = await Promise.all(targets.map(target => resolveStoredHumanLock(repo, target, at)));
  const pending = locks.some(lock => lock.locked && !lock.approved);
  const handoff = await repo.list("human_review_blockers", "project_id=? AND state=?", [projectId, "pending"]);
  const blockers = handoff.filter(row => targets.some(t => t.subjectId === row.payload.subjectId && t.subjectType === row.payload.subjectType));
  const questions = await repo.list("qa_questions", "project_id=?", [projectId]);
  const unresolved = questions.filter(({ payload: q }) => q.blocking === true &&
    (q.taskId === workItemId || subjectType === "pr" && q.prId === subjectId) &&
    (q.status !== "answered" || !q.answerReceiptId || !String(q.answer ?? "").trim()));
  return { subject, item, repositoryId, headCommit, snapshot, pending, blockers, unresolved, locks };
}

const subjectRows = (repo: Repository, table: string, s: Subject) =>
  repo.list(table, "project_id=? AND subject_type=? AND subject_id=?", [s.projectId, s.subjectType, s.subjectId]);

/** A generic reviewer or a later advisory comment cannot clear a measured PR
 * regression. QA must see a fresh, verified result for each affected workload. */
export async function assertNoBlockingPerformanceReview(repo: Repository, projectId: string, prId: string, headCommit: string, workItemId: string) {
  const rows = await repo.list("review_records", "project_id=? AND subject_type=? AND subject_id=?", [projectId, "pr", prId]);
  const records = rows.map(row => row.payload).filter(r => r.source === "performance")
    .sort((a, b) => Number(b.subjectRevision) - Number(a.subjectRevision) || Number(b.reviewSequence) - Number(a.reviewSequence));
  if (!records.length) return;
  const policies = await repo.list("performance_records", "project_id=? AND kind=?", [projectId, "budget"]);
  const checked = new Set<string>();
  for (const review of records) {
    const perf = review.performance as Data;
    if (perf.workItemId && perf.workItemId !== workItemId || !(perf.evaluation as Evaluation)?.mandatory) continue;
    const key = digest([perf.capabilityId, perf.workloadDigest]);
    if (checked.has(key)) continue;
    checked.add(key);
    const current = policies.find(r => r.payload.capabilityId === perf.capabilityId)?.payload;
    if (current && current.digest !== performanceRecordDigest(current)) throw new Error("QA_PERFORMANCE_REVIEW_REQUIRED");
    if (current && (!current.enabled || !current.mandatory)) continue;
    const receipt = (await repo.get("review_receipts", String(review.reviewReceiptId)))?.payload;
    if (perf.blocking || perf.headCommit !== headCommit || !perf.verificationDigest || !receipt ||
        receipt.projectId !== projectId || receipt.reviewId !== review.reviewId || receipt.receiptDigest !== review.reviewReceiptDigest ||
        (current && current.digest !== perf.budgetDigest)) throw new Error("QA_PERFORMANCE_REVIEW_REQUIRED");
  }
}
type Evaluation = ReturnType<typeof evaluatePerformanceBudget>;
type PerformanceReviewResult = {
  status: string; blocking: boolean; advisory: boolean; decision: string; runId: string; runDigest: string;
  evaluation: Evaluation; subjectType: ReviewSubjectType; subjectId: string; subjectRevision: number;
  reviewCycleId: string; reviewId: string; reviewReceiptId: string; commentId: string; reworkTaskId?: string;
  blockerId?: string; humanLockSnapshotDigest: string; comparisonDigest?: string; verificationDigest?: string;
  budgetDigest: string; headCommit?: string; reason: string; delegationId?: string;
};

/** Internal command. The host supplies the authenticated Principal, measurements
 * and configured project budget. Clients cannot supply a verdict or QA evidence. */
export async function reviewPerformance(repository: Repository, input: PerformanceReviewInput, at: string): Promise<PerformanceReviewResult> {
  return withReviewTransaction(repository, async repo => {
    const actor = await reviewer(repo, input);
    const { source, savedPolicy } = await verifyRun(repo, input);
    const { projectId, requestId, run, budget, comparison, verification } = input;
    const { subject, item, headCommit, snapshot, pending, locks, blockers, unresolved } = await resolveTarget(repo, input, at);
    const budgetDigest = String(savedPolicy?.digest ?? digest(budget ?? null));
    const comparisonDigest = comparison?.digest;
    const verificationDigest = verification?.digest;
    const evidence = { ...subject, runId: run.runId, runDigest: run.digest, budgetDigest, comparisonDigest, verificationDigest,
      capabilityId: run.capabilityId, workloadDigest: run.workloadDigest,
      headCommit: typeof headCommit === "string" ? headCommit : undefined, diffDigest: snapshot?.diffDigest,
      sourceDigest: run.sourceDigest, artifactDigest: run.artifactDigest, sourceRevision: run.sourceRevision,
      workItemId: item?.id, workItemRevision: item?.revision, performanceRecordDigest: source.digest,
      unresolvedQuestionIds: unresolved.map(row => row.id).sort(),
      humanLockSnapshotDigest: locks[0]!.snapshotDigest, lockSnapshots: locks.map(l => ({
        digest: l.snapshotDigest, approvalReceiptId: l.approvalReceiptId, overrideReceiptId: l.overrideReceiptId,
      })),
    };
    const commandDigest = digest({ evidence, actor });
    const requestKey = digest(["perf.review", projectId, actor.principalId, requestId]);
    const cycles = (await subjectRows(repo, "review_cycles", subject)).map(row => row.payload as unknown as ReviewCycle)
      .sort((a, b) => b.subjectRevision - a.subjectRevision);
    const previous = cycles[0];
    if (previous && previous.subjectRevision > subject.subjectRevision) throw new Error("PERFORMANCE_SUBJECT_STALE");
    const prior = await repo.get("review_receipts", "perf-review-receipt:" + requestKey);
    if (prior) {
      if (prior.payload.commandDigest !== commandDigest) throw new Error("PERFORMANCE_REVIEW_CONFLICT");
      const priorResult = prior.payload.result as PerformanceReviewResult;
      if (priorResult?.decision === "accepted" && blockers.length) throw new Error("PERFORMANCE_REVIEW_BLOCKED");
      return priorResult;
    }
    const history = (await subjectRows(repo, "review_records", subject)).map(row => row.payload as unknown as ReviewRecord).reverse();
    const notes = (await subjectRows(repo, "review_comments", subject)).map(row => row.payload as unknown as ReviewComment).reverse();
    const active = previous?.subjectRevision === subject.subjectRevision ? previous : undefined;
    if (subject.subjectType === "pr" && active && history.some(row => {
      const measured = (row as ReviewRecord & { performance?: Data }).performance;
      return row.reviewCycleId === active.reviewCycleId && measured && measured.headCommit !== evidence.headCommit;
    })) throw new Error("PERFORMANCE_PR_STALE");
    const fork = (principal: string) => hostReviewerForkDigest(repo, principal, projectId, subject.subjectType, subject.subjectId,
      subject.subjectRevision, evidence.humanLockSnapshotDigest);
    const reviewerForkDigest = digest({ fork: await fork(actor.principalId), evidence });
    const duplicate = history.find(record => record.reviewCycleId === active?.reviewCycleId && record.reviewerForkDigest === reviewerForkDigest);
    if (duplicate) {
      const saved = await repo.get("review_receipts", duplicate.reviewReceiptId);
      if (!saved || saved.payload.commandDigest !== commandDigest) throw new Error("PERFORMANCE_REVIEW_CONFLICT");
      const priorResult = saved.payload.result as PerformanceReviewResult;
      if (priorResult?.decision === "accepted" && blockers.length) throw new Error("PERFORMANCE_REVIEW_BLOCKED");
      return priorResult;
    }
    if (active?.humanLockSnapshotDigest && active.humanLockSnapshotDigest !== evidence.humanLockSnapshotDigest)
      throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
    const openRework = (await subjectRows(repo, "review_rework_tasks", subject))
      .some(row => ["assigned", "in_progress", "blocked"].includes(String(row.status)));
    if (!active && previous && openRework) throw new Error("PERFORMANCE_REWORK_RESUBMIT_REQUIRED");
    const publisherId = String(item?.payload.assigneeProfessorId ?? input.publisherPrincipalId ?? previous?.publisherPrincipalId ??
      item?.payload.createdBy ?? actor.principalId);
    const publisher = { principalId: publisherId, principalKind: publisherId.startsWith("professor.") ? "professor" : actor.principalKind };
    const criteria = item?.payload.acceptanceCriteria ?? { kind: "default-review-contract" };
    const historyDigest = digest({ history, notes });
    const cycle: ReviewCycle = active ?? {
      ...createReviewCycle({ ...subject, publisher, publisherForkDigest: await fork(publisherId),
        runSnapshotDigest: run.runSnapshotDigest ?? digest(evidence), reviewerForkDigest,
        criteriaDigest: hostReviewCriteriaDigest({ ...subject, criteria }), previousCycleId: previous?.reviewCycleId, createdAt: at }),
      reviewerPrincipalId: actor.principalId, humanLockSnapshotDigest: evidence.humanLockSnapshotDigest, criteria, historyDigest, revision: 1,
    };
    if (active?.artifactDigest && subject.subjectType === "pr" && active.artifactDigest !== run.artifactDigest)
      throw new Error("PERFORMANCE_ARTIFACT_MISMATCH");
    const comparable = comparison && ["regression", "confirmed_improvement", "no_significant_change"].includes(comparison.outcome);
    const evaluation = evaluatePerformanceBudget(budget, {
      metrics: run.metrics, status: run.status, improvementPct: comparable ? comparison.improvementPct : undefined,
    });
    const reason = run.status !== "completed" ? "MEASUREMENT_INCOMPLETE" :
      run.scope !== "end_to_end" ? "END_TO_END_EVIDENCE_REQUIRED" :
      verification && (!verification.passed || verification.outputDigest !== run.outputDigest) ? "CORRECTNESS_NOT_VERIFIED" :
      comparison && ["failed", "blocked", "unknown_effect", "incompatible"].includes(comparison.outcome) ? "COMPARISON_UNAVAILABLE" :
      evaluation.status === "regression" ? "PERFORMANCE_BUDGET_EXCEEDED" :
      !evaluation.mandatory ? "ADVISORY_ONLY" : evaluation.missing.length ? "METRICS_REQUIRED" :
      !verification?.passed ? "CORRECTNESS_EVIDENCE_REQUIRED" : blockers.length ? "HUMAN_REVIEW_REQUIRED" :
      unresolved.length ? "QA_QUESTION_UNANSWERED" : openRework ? "REWORK_REQUIRED" :
      pending ? "HUMAN_APPROVAL_PENDING" : "BUDGET_MET";
    const regression = reason === "PERFORMANCE_BUDGET_EXCEEDED";
    const passed = reason === "BUDGET_MET" || reason === "HUMAN_APPROVAL_PENDING";
    const eligible = passed && subject.subjectType === "pr";
    const blocking = evaluation.mandatory && !passed;
    const advisory = pending || !evaluation.mandatory || (!regression && !eligible && !blocking);
    const decision = regression ? "changes_requested" : eligible ? "accepted" : blocking ? "blocked" : "in_review";
    const concerns = evaluation.violations.map(v => v.metric + " = " + v.actual + " (" + v.direction + " " + v.threshold + ")");
    const body = [
      "Performance " + reason + " · " + run.implementationId + " @ " + (evidence.headCommit ?? run.revision),
      ...concerns,
      ...(evaluation.missing.length ? ["Missing metrics: " + evaluation.missing.join(", ")] : []),
      regression ? "Restore the previous implementation or address the measured bottleneck. Retest the unchanged workload and submit a new revision." :
        blocking ? "Resolve the missing evidence or outstanding review before acceptance." :
        "Retain the measured evidence for this workload. QA and release approvals are independent.",
      "Benchmark " + run.runId + " · " + run.digest,
    ].join("\n");
    const reviewCycleId = cycle.reviewCycleId;
    const comment = createReviewComment({ ...subject, reviewCycleId, author: actor, body, createdAt: at });
    const commentId = comment.commentId;
    const performance = { ...evidence, evaluation, reason, blocking, action: regression ? "rework" : "inspect" };
    const note = { ...comment, source: "performance", performance };
    const reviewReceiptId = "perf-review-receipt:" + requestKey;
    const review = {
      ...createReviewRecord({ cycle, reviewer: actor, reviewerForkDigest, criteriaDigest: cycle.criteriaDigest,
        workItemRevision: item?.revision, previousReviewId: history.at(-1)?.reviewId, decision, advisory,
        recommendationCommentIds: [commentId], reviewReceiptId, humanLockSnapshotDigest: evidence.humanLockSnapshotDigest,
        reviewReceiptDigest: digest({ performance, reviewCycleId, reviewerForkDigest, actor, requestId, commentId, decision }), createdAt: at }),
      source: "performance", performance, historyDigest, reviewSequence: history.length + 1,
      advisoryKind: regression ? "blocking_concern" : "recommendation",
    };
    const outcome = applyReviewOutcome(cycle, review, history, [...notes, comment], at);
    // An opinion must not revoke an existing human decision, reset a blocker, or grant QA acceptance.
    const terminal = blockers.length || (cycle.status === "accepted" && !blocking) ||
      ["human_approved", "human_rejected", "human_review_required"].includes(cycle.status);
    if (!terminal && (regression || eligible || blocking))
      await repo.saveReviewCycle(record(reviewCycleId, outcome.cycle, outcome.cycle.status, at));
    else if (!active) await repo.saveReviewCycle(record(reviewCycleId, cycle, cycle.status, at));
    if (regression && !terminal) await saveReviewHandoff(repo, outcome, [note], at, undefined, history);
    const result: PerformanceReviewResult = {
      ...evidence, status: passed ? "passed" : regression ? "regression" : blocking ? "inconclusive" : "advisory",
      blocking, advisory, decision: review.decision, reason, evaluation, reviewCycleId, reviewId: review.reviewId, reviewReceiptId, commentId,
      reworkTaskId: !terminal ? outcome.reworkTask?.reworkTaskId : undefined,
      blockerId: !terminal ? outcome.humanReviewBlocker?.blockerId : undefined,
      delegationId: outcome.reworkTask?.delegationId ?? outcome.humanReviewBlocker?.delegationId,
    };
    await repo.saveReviewComment(record(commentId, { ...note, receiptId: reviewReceiptId }, comment.status, at));
    await repo.saveReviewCommentRevision(record(commentRevisionId(commentId, 1), { ...note, receiptId: reviewReceiptId }, comment.status, at));
    await repo.saveReviewRecord(record(review.reviewId, review, review.decision, at));
    await repo.saveReviewReceipt(record(reviewReceiptId, {
      ...review, ...actor, requestId, commandDigest, receiptId: reviewReceiptId, receiptDigest: review.reviewReceiptDigest,
      operation: "performance.review", result,
    }, "completed", at));
    const audit = { ...subject, actorId: actor.principalId, actorKind: actor.principalKind, requestId,
      action: "performance.review", target: subject.subjectId, receiptId: reviewReceiptId, reviewId: review.reviewId,
      reviewCycleId, commentId, digest: review.reviewReceiptDigest, createdAt: at };
    await repo.saveProfessorAuditEvent(record("audit:" + reviewReceiptId, audit, "completed", at));
    if (item) await repo.saveWorkItemEvent(record("event:" + reviewReceiptId, { ...audit, workItemId: item.id, eventType: audit.action }, "completed", at));
    return result;
  });
}

function record(id: string, payload: Data, status: string, at: string) {
  return { id, payload, status, revision: Number(payload.revision ?? 1), createdAt: String(payload.createdAt ?? at), updatedAt: at };
}
