import type { PersistedEntity, ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import type { QaAcceptance } from "./qa-professor";
import { qaDigest, type QaTask } from "./qa-professor-evidence";
import {
  applyReviewRecord, commentRevisionId, createReviewComment, createReviewCycle, createReviewRecord, hostReviewCriteriaDigest,
  type ReviewCycle, type ReviewPrincipal,
} from "./unified-review";

export function qaRow(id: string, payload: Record<string, unknown>, at: string, revision = 1): PersistedEntity {
  return { id, status: String(payload.status ?? "active"), revision, payload, createdAt: at, updatedAt: at };
}

export async function qaAudit(repo: Repo, task: QaTask, actor: ReviewPrincipal, action: string, target: string, at: string, receiptId = target) {
  const details = { actorId: actor.principalId, actorKind: actor.principalKind, action, target, receiptId, ...task.subject };
  const digest = qaDigest(details);
  await repo.saveProfessorAuditEvent(qaRow(`qa-audit:${digest}`, { ...details, digest }, at));
  await repo.saveWorkItemEvent(qaRow(`qa-event:${digest}`, { ...details, workItemId: task.taskId, eventType: action, digest }, at));
}

export async function qaComment(repo: Repo, task: QaTask, author: ReviewPrincipal, commentId: string, body: string, at: string,
    links: { parentCommentId?: string; reviewCycleId?: string; questionId?: string; receiptId: string; delegationId?: string; replyId?: string }) {
  if (!links.reviewCycleId) {
    const cycle = (await repo.list("review_cycles", "project_id=? AND subject_id=? AND subject_type=? AND subject_revision=?",
      [task.projectId, task.taskId, task.subject.subjectType, task.subject.subjectRevision]))[0];
    if (cycle) links.reviewCycleId = cycle.id;
  }
  if (await repo.get("review_comments", commentId)) throw new Error("QA_COMMENT_CONFLICT");
  const comment = createReviewComment({ ...task.subject, author, commentId, body, createdAt: at, ...links });
  const payload = { ...comment, ...links, source: "qa" };
  await repo.saveReviewComment(qaRow(commentId, payload, at));
  await repo.saveReviewCommentRevision(qaRow(commentRevisionId(commentId, 1), payload, at));
}

/** A QA re-evaluation may append evidence but may never reset a rework or takeover. */
export async function recordQaReview(repo: Repo, task: QaTask, actor: ReviewPrincipal, result: QaAcceptance, at: string) {
  const { subject } = task;
  const prior = (await repo.list("review_cycles", "subject_id=?", [task.taskId]))
    .filter(row => row.payload.projectId === task.projectId && row.payload.subjectType === subject.subjectType)
    .sort((a,b) => Number(b.payload.subjectRevision) - Number(a.payload.subjectRevision))[0]?.payload as ReviewCycle | undefined;
  if (prior && (prior.subjectRevision > subject.subjectRevision || prior.status === "human_review_required")) throw new Error("QA_REVIEW_CYCLE_BLOCKED");
  const reviewerForkDigest = qaDigest([result.qaRunSnapshotDigest, result.reviewer.reviewerFork.forkDigest, result.evidenceDigest]);
  const criteria = prior?.subjectRevision === subject.subjectRevision ? prior.criteria : task.task.payload.acceptanceCriteria ?? task.task.payload.description;
  const criteriaDigest = hostReviewCriteriaDigest({ ...subject, criteria });
  const cycle = prior?.subjectRevision === subject.subjectRevision ? prior : createReviewCycle({
    ...subject, reviewCycleId: `qa-cycle:${qaDigest(subject)}`, criteriaDigest, reviewerForkDigest,
    publisher: { principalId: result.publication.publisherId, principalKind: "professor" },
    publisherForkDigest: result.publication.publisherFork.forkDigest, previousCycleId: prior?.reviewCycleId, createdAt: at,
  });
  if (cycle.criteriaDigest !== criteriaDigest || ["rejected", "changes_requested", "human_rejected", "rework_assigned", "rework_requested",
      "needs_reconcile", "stale"].includes(cycle.status)) throw new Error("QA_REVIEW_CYCLE_BLOCKED");
  const previous = (await repo.list("review_records", "review_cycle_id=?", [cycle.reviewCycleId]))[0];
  const commentId = `qa-comment:${result.resultDigest}`;
  const pending = result.humanApprovalPending;
  const decision = result.status === "accepted" || result.status === "human_approval_pending" ? "accepted" :
    result.status === "needs_clarification" ? "needs_clarification" : "blocked";
  const review = createReviewRecord({ cycle, reviewId: `qa-review:${result.resultDigest}`, previousReviewId: previous?.id,
    reviewer: actor, reviewerForkDigest, criteriaDigest, decision, advisory: pending, humanLockSnapshotDigest: result.humanLockSnapshotDigest,
    workItemRevision: subject.subjectRevision, reviewReceiptId: result.reviewReceiptId, reviewReceiptDigest: result.resultDigest,
    recommendationCommentIds: [commentId], createdAt: at });
  const links = { qaAcceptanceId: result.id, qaRunSnapshotDigest: result.qaRunSnapshotDigest,
    ...(result.delegationId ? { delegationId: result.delegationId } : {}),
    ...(result.actionRequestId ? { actionRequestId: result.actionRequestId, actionGeneration: result.actionGeneration } : {}),
    publisherForkDigest: result.publication.publisherFork.forkDigest, prReviewerForkDigest: result.reviewer.reviewerFork.forkDigest,
    prId: result.reviewer.prId, headCommit: result.currentHeadCommit, diffDigest: result.currentDiffDigest, testRunReceiptId: result.testRunReceiptId };
  const next = { ...applyReviewRecord(cycle, review), humanLockSnapshotDigest: result.humanLockSnapshotDigest,
    reviewerPrincipalId: actor.principalId, reviewerForkDigest, criteria };
  await qaComment(repo, task, actor, commentId, `QA · ${result.reviewer.prId} · ${result.currentHeadCommit} · ${result.status} · ${result.testRunReceiptId}`,
    at, { reviewCycleId: cycle.reviewCycleId, receiptId: review.reviewReceiptId });
  await repo.saveReviewCycle(qaRow(cycle.reviewCycleId, next, at, next.revision));
  await repo.saveReviewRecord(qaRow(review.reviewId, { ...review, ...links }, at));
  await repo.saveReviewReceipt(qaRow(review.reviewReceiptId, { ...subject, ...links, operation: "review.submit", reviewCycleId: cycle.reviewCycleId, reviewId: review.reviewId,
    receiptId: review.reviewReceiptId, receiptDigest: result.resultDigest, status: review.decision, ...actor }, at));
  await qaAudit(repo, task, actor, "qa.verification", result.id, at, result.verificationReceiptId);
  return { reviewId: review.reviewId, reviewCycleId: cycle.reviewCycleId };
}
