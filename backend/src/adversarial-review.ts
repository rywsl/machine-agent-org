import { canonicalBytes, digestBytes, randomUuid } from "./legacy/foundation";
import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import type { ProfessorDevelopmentRepository as Repository, PersistedEntity } from "./professor-development-store";
import { hostReviewerForkDigest, saveReviewHandoff } from "./unified-review-http";
import {
  applyReviewOutcome, createReviewComment, createReviewCycle, createReviewRecord, hostReviewCriteriaDigest,
  type ReviewComment, type ReviewCycle, type ReviewDecision, type ReviewPrincipal, type ReviewRecord, type ReviewSubjectType,
} from "./unified-review";

export const adversarialPerspectives = ["skeptic", "architect", "minimalist", "operator", "user_requirement"] as const;
export type AdversarialPerspective = typeof adversarialPerspectives[number];
export const adversarialVerdicts = ["PASS", "CONTESTED", "REJECT", "NEEDS_CLARIFICATION", "BLOCKED"] as const;
export type AdversarialVerdict = typeof adversarialVerdicts[number];

export type AdversarialFork = {
  perspective: AdversarialPerspective;
  principalId: string;
  principalKind: string;
  forkDigest: string;
  promptDigest?: string;
  skillDigest?: string;
  permissionDigest?: string;
  createdAt: string;
};
export type AdversarialFinding = {
  perspective: AdversarialPerspective;
  verdict: AdversarialVerdict;
  summary: string;
  concerns?: string[];
  evidence?: string[];
  recommendation?: string;
  fork?: AdversarialFork;
};
export type AdversarialReviewInput = {
  projectId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  subjectRevision: number;
  principalId: string;
  principalKind: string;
  requestId: string;
  findings: readonly AdversarialFinding[];
  criteria?: unknown;
  publisherPrincipalId?: string;
  workItemRevision?: number;
};
export type AdversarialReviewResult = {
  adversarialReviewId: string;
  projectId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  subjectRevision: number;
  status: AdversarialVerdict;
  decision: ReviewDecision;
  advisory: boolean;
  disagreement: boolean;
  findings: AdversarialFinding[];
  forks: AdversarialFork[];
  reviewCycleId: string;
  reviewIds: string[];
  commentIds: string[];
  reviewReceiptId: string;
  reworkTaskId?: string;
  blockerId?: string;
  receiptDigest: string;
};

const digest = (value: unknown) => digestBytes(canonicalBytes(JSON.parse(JSON.stringify(value))));
const record = (id: string, payload: Record<string, unknown>, status: string, at: string, revision = 1): PersistedEntity =>
  ({ id, payload, status, revision, createdAt: String(payload.createdAt ?? at), updatedAt: at });
const row = async (repo: Repository, table: string, id: string) => repo.get(table, id);
const rows = async (repo: Repository, table: string, where: string, params: unknown[]) => repo.list(table, where, params);
const perspectiveSet = new Set<string>(adversarialPerspectives);
const verdictSet = new Set<string>(adversarialVerdicts);

function text(value: unknown, code: string, max = 20_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(code);
  return value.trim();
}
function normalizeFinding(input: AdversarialFinding): AdversarialFinding {
  if (!perspectiveSet.has(input.perspective) || !verdictSet.has(input.verdict)) throw new Error("ADVERSARIAL_FINDING_INVALID");
  const summary = text(input.summary, "ADVERSARIAL_SUMMARY_REQUIRED");
  const concerns = input.concerns?.map(value => text(value, "ADVERSARIAL_CONCERN_INVALID", 4_000)) ?? [];
  const evidence = input.evidence?.map(value => text(value, "ADVERSARIAL_EVIDENCE_INVALID", 4_000)) ?? [];
  const recommendation = input.recommendation === undefined ? undefined : text(input.recommendation, "ADVERSARIAL_RECOMMENDATION_INVALID", 8_000);
  return { perspective: input.perspective, verdict: input.verdict, summary, ...(concerns.length ? { concerns } : {}),
    ...(evidence.length ? { evidence } : {}), ...(recommendation ? { recommendation } : {}) };
}
function aggregate(findings: readonly AdversarialFinding[]): AdversarialVerdict {
  if (findings.some(item => item.verdict === "BLOCKED")) return "BLOCKED";
  if (findings.some(item => item.verdict === "REJECT")) return "REJECT";
  if (findings.some(item => item.verdict === "NEEDS_CLARIFICATION")) return "NEEDS_CLARIFICATION";
  if (findings.some(item => item.verdict === "CONTESTED")) return "CONTESTED";
  return "PASS";
}
function mapDecision(verdict: AdversarialVerdict): ReviewDecision {
  if (verdict === "PASS") return "accepted";
  if (verdict === "REJECT") return "changes_requested";
  if (verdict === "CONTESTED") return "needs_clarification";
  if (verdict === "NEEDS_CLARIFICATION") return "needs_clarification";
  return "blocked";
}
function validFailure(decision: ReviewDecision) { return decision === "changes_requested" || decision === "rejected"; }

async function ensureActor(repo: Repository, input: AdversarialReviewInput) {
  if (!input.projectId?.trim() || !input.principalId?.trim() || !input.requestId?.trim()) throw new Error("ADVERSARIAL_PRINCIPAL_REQUIRED");
  if (input.principalKind !== "professor" && input.principalKind !== "agent" && input.principalKind !== "foreman")
    throw new Error("ADVERSARIAL_PRINCIPAL_FORBIDDEN");
  const agent = await repo.get("professor_agents", input.principalId);
  if (input.principalKind !== "foreman" &&
      (!agent || agent.status !== "active" || agent.payload.status !== "active" ||
       agent.payload.scope === "project" && agent.payload.projectId !== input.projectId))
    throw new Error("ADVERSARIAL_PRINCIPAL_FORBIDDEN");
}
async function buildFork(repo: Repository, input: AdversarialReviewInput, perspective: AdversarialPerspective, at: string,
  lockSnapshot: string): Promise<AdversarialFork> {
  const base = await hostReviewerForkDigest(repo, input.principalId, input.projectId, input.subjectType, input.subjectId, input.subjectRevision, lockSnapshot);
  const forkDigest = digest({ schema: "mao.adversarial-fork/1", base, perspective, principalId: input.principalId,
    subjectRevision: input.subjectRevision, requestId: input.requestId, lockSnapshot });
  return { perspective, principalId: input.principalId, principalKind: input.principalKind, forkDigest, createdAt: at };
}
function verdictComment(finding: AdversarialFinding, fork: AdversarialFork, cycleId: string, input: AdversarialReviewInput, at: string) {
  const body = [
    "[" + finding.perspective + "] " + finding.verdict,
    finding.summary,
    ...(finding.concerns ?? []).map(item => "Concern: " + item),
    ...(finding.evidence ?? []).map(item => "Evidence: " + item),
    finding.recommendation ? "Recommendation: " + finding.recommendation : "",
  ].filter(Boolean).join("\n");
  return createReviewComment({ subjectType: input.subjectType, subjectId: input.subjectId, projectId: input.projectId,
    reviewCycleId: cycleId, subjectRevision: input.subjectRevision,
    author: { principalId: input.principalId, principalKind: input.principalKind }, body, createdAt: at });
}
export async function reviewAdversarial(repo: Repository, input: AdversarialReviewInput, at?: string): Promise<AdversarialReviewResult> {
  const effectiveAt = at ?? repo.now().toISOString();
  return withReviewTransaction(repo, async tx => {
    await ensureActor(tx, input);
    const existing = (await rows(tx, "adversarial_reviews", "project_id=? AND subject_id=? AND subject_revision=? AND request_id=?",
      [input.projectId, input.subjectId, input.subjectRevision, input.requestId]))[0]?.payload as AdversarialReviewResult | undefined;
    if (existing) return existing;
    const severity: Record<AdversarialVerdict, number> = { BLOCKED: 5, REJECT: 4, NEEDS_CLARIFICATION: 3, CONTESTED: 2, PASS: 1 };
    const findings = input.findings.map(normalizeFinding).sort((a, b) => severity[a.verdict] - severity[b.verdict]);
    if (!findings.length || new Set(findings.map(item => item.perspective)).size !== findings.length)
      throw new Error("ADVERSARIAL_FINDINGS_REQUIRED");
    const subject = { projectId: input.projectId, subjectType: input.subjectType, subjectId: input.subjectId, subjectRevision: input.subjectRevision };
    const lock = await resolveStoredHumanLock(tx, subject, effectiveAt);
    const priorCycles = (await rows(tx, "review_cycles", "project_id=? AND subject_type=? AND subject_id=?",
      [input.projectId, input.subjectType, input.subjectId])).map(item => item.payload as unknown as ReviewCycle)
      .sort((a, b) => b.subjectRevision - a.subjectRevision);
    if (priorCycles[0] && priorCycles[0].subjectRevision > input.subjectRevision) throw new Error("ADVERSARIAL_SUBJECT_STALE");
    const criteria = input.criteria ?? { kind: "adversarial-review", perspectives: findings.map(item => item.perspective).sort() };
    const baseCycle = priorCycles.find(item => item.subjectRevision === input.subjectRevision);
    const cycle: ReviewCycle = baseCycle ?? {
      ...createReviewCycle({ ...subject, publisher: { principalId: input.publisherPrincipalId ?? input.principalId, principalKind: "professor" },
        criteriaDigest: hostReviewCriteriaDigest({ ...subject, criteria }),
        reviewerForkDigest: digest({ kind: "adversarial-cycle", subject, criteria }), createdAt: effectiveAt }),
      criteria, revision: 1, humanLockSnapshotDigest: lock.snapshotDigest, historyDigest: digest(priorCycles),
    };
    if (cycle.humanLockSnapshotDigest && cycle.humanLockSnapshotDigest !== lock.snapshotDigest)
      throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
    const forks: AdversarialFork[] = [];
    const reviewIds: string[] = [];
    const commentIds: string[] = [];
    let current = cycle;
    let finalReview: ReviewRecord | undefined;
    let finalOutcome: ReturnType<typeof applyReviewOutcome> | undefined;
    for (const finding of findings) {
      const fork = await buildFork(tx, input, finding.perspective, effectiveAt, lock.snapshotDigest);
      forks.push(fork);
      const comment = verdictComment(finding, fork, current.reviewCycleId, input, effectiveAt);
      const decision = mapDecision(finding.verdict);
      const advisory = lock.locked && !lock.approved;
      const reviewId = "adversarial-review:" + digest([input.requestId, finding.perspective, input.subjectRevision]);
      const reviewReceiptId = "adversarial-receipt:" + digest([input.requestId, finding.perspective, input.subjectRevision]);
      const review = {
        ...createReviewRecord({ reviewId, cycle: current, reviewer: { principalId: input.principalId, principalKind: input.principalKind },
          reviewerForkDigest: fork.forkDigest, criteriaDigest: current.criteriaDigest, workItemRevision: input.workItemRevision,
          previousReviewId: finalReview?.reviewId, decision, advisory, advisoryKind: "adversarial",
          recommendationCommentIds: decision === "changes_requested" ? [comment.commentId] : [],
          reviewReceiptId, reviewReceiptDigest: digest({ finding, fork, lock: lock.snapshotDigest }),
          humanLockSnapshotDigest: lock.snapshotDigest, createdAt: effectiveAt }),
        adversarialPerspective: finding.perspective, adversarialVerdict: finding.verdict,
      } as ReviewRecord & Record<string, unknown>;
      const isFinalFinding = finding === findings.at(-1);
      const outcome = isFinalFinding
        ? applyReviewOutcome(current, review, finalReview ? [finalReview] : [], [comment], effectiveAt)
        : { cycle: current, review, reworkTask: undefined, humanReviewBlocker: undefined };
      await tx.saveReviewComment(record(comment.commentId, { ...comment, adversarialPerspective: finding.perspective,
        adversarialVerdict: finding.verdict, forkDigest: fork.forkDigest }, comment.status, effectiveAt));
      await tx.saveReviewCommentRevision(record(comment.commentId + ":r1", { ...comment }, comment.status, effectiveAt));
      await tx.saveReviewRecord(record(review.reviewId, review as unknown as Record<string, unknown>, review.decision, effectiveAt));
      await tx.saveReviewReceipt(record(reviewReceiptId, { ...review, finding, fork, receiptDigest: review.reviewReceiptDigest,
        projectId: input.projectId, subjectType: input.subjectType, subjectId: input.subjectId, reviewCycleId: current.reviewCycleId }, "completed", effectiveAt));
      current = outcome.cycle;
      finalReview = review;
      finalOutcome = outcome;
      reviewIds.push(review.reviewId);
      commentIds.push(comment.commentId);
    }
    const finalVerdict = aggregate(findings);
    const decision = mapDecision(finalVerdict);
    const advisory = lock.locked && !lock.approved;
    if (advisory && decision === "accepted") current = { ...current, status: "human_approval_pending" };
    const resultReceiptId = "adversarial-review-receipt:" + digest([input.requestId, input.subjectRevision, finalVerdict]);
    const result: AdversarialReviewResult = {
      adversarialReviewId: "adversarial:" + digest([input.projectId, input.subjectId, input.subjectRevision, input.requestId]),
      projectId: input.projectId, subjectType: input.subjectType, subjectId: input.subjectId, subjectRevision: input.subjectRevision,
      status: finalVerdict, decision: advisory && decision === "accepted" ? "human_approval_pending" : decision, advisory,
      disagreement: new Set(findings.map(item => item.verdict)).size > 1, findings: findings.map((item, index) => ({ ...item, fork: forks[index] })),
      forks, reviewCycleId: current.reviewCycleId, reviewIds, commentIds, reviewReceiptId: resultReceiptId,
      ...(finalOutcome?.reworkTask ? { reworkTaskId: finalOutcome.reworkTask.reworkTaskId } : {}),
      ...(finalOutcome?.humanReviewBlocker ? { blockerId: finalOutcome.humanReviewBlocker.blockerId } : {}),
      receiptDigest: digest({ reviewIds, commentIds, finalVerdict, forks, lock: lock.snapshotDigest }),
    };
    if (finalOutcome && finalOutcome.reworkTask) {
      await saveReviewHandoff(tx, finalOutcome, findings.map((finding, index) => ({ ...verdictComment(finding, forks[index]!, current.reviewCycleId, input, effectiveAt), commentId: commentIds[index]! } as ReviewComment)), effectiveAt, undefined, []);
    }
    await tx.saveReviewCycle(record(current.reviewCycleId, { ...current, status: result.decision, humanLockSnapshotDigest: lock.snapshotDigest }, result.decision, effectiveAt));
    await tx.save("adversarial_reviews", record(result.adversarialReviewId, { ...result, requestId: input.requestId, digest: result.receiptDigest }, "completed", effectiveAt), {
      project_id: input.projectId, subject_type: input.subjectType, subject_id: input.subjectId,
      subject_revision: input.subjectRevision, request_id: input.requestId, digest: result.receiptDigest,
    });
    await tx.saveReviewReceipt(record(resultReceiptId, { ...result, requestId: input.requestId, operation: "adversarial.review", receiptDigest: result.receiptDigest }, "completed", effectiveAt));
    return result;
  });
}
