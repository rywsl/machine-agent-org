import { canonicalBytes, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";
import { createHash } from "node:crypto";

export const reviewSubjectTypes = ["idea", "epic", "feature", "user_story", "task", "sub_task", "pr", "research_report", "factory_candidate", "skill", "design_document", "release_candidate", "qa_acceptance", "review_record", "expert_meeting", "other"] as const;
export type ReviewSubjectType = typeof reviewSubjectTypes[number];
export const reviewDecisions = ["submitted", "in_review", "accepted", "changes_requested", "rejected", "needs_clarification", "blocked", "human_review_required", "stale", "needs_reconcile", "human_locked", "human_approval_pending", "human_approved", "human_rejected", "qa_review_requested", "qa_review_completed", "expert_review_requested", "expert_review_completed", "expert_modify_requested", "expert_modify_completed", "rework_requested", "rework_assigned", "revised"] as const;
export type ReviewDecision = typeof reviewDecisions[number];
export const reworkStatuses = ["assigned", "in_progress", "revised", "submitted", "completed", "cancelled", "blocked"] as const;
export type ReworkStatus = typeof reworkStatuses[number];

export type ReviewPrincipal = { principalId: string; principalKind: string };
export type ReviewComment = {
  commentId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  projectId: string;
  authorPrincipalId: string;
  authorKind: string;
  reviewCycleId?: string;
  subjectRevision: number;
  parentCommentId?: string;
  body: string;
  bodyDigest: string;
  revision: number;
  status: "active" | "resolved" | "deleted";
  createdAt: string;
  updatedAt: string;
  previousCommentId?: string;
};

export type ReviewCycle = {
  reviewCycleId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  projectId: string;
  subjectRevision: number;
  publisherPrincipalId: string;
  publisherKind: string;
  publisherForkDigest?: string;
  runSnapshotDigest?: string;
  criteriaDigest: string;
  reviewerForkDigest: string;
  status: ReviewDecision;
  attempt: number;
  validFailureCount: number;
  createdAt: string;
  updatedAt: string;
  previousCycleId?: string;
  reviewerPrincipalId?: string;
  humanLockSnapshotDigest?: string;
  revision?: number;
  criteria?: unknown;
  artifactDigest?: string;
  historyDigest?: string;
  assignedReviewerId?: string;
  delegationId?: string;
  delegationReplyId?: string;
};

export type ReviewRecord = {
  reviewId: string;
  reviewCycleId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  projectId: string;
  subjectRevision: number;
  reviewerPrincipalId: string;
  reviewerKind: string;
  reviewerForkDigest: string;
  criteriaDigest: string;
  workItemRevision?: number;
  previousReviewId?: string;
  historyDigest?: string;
  attempt: number;
  decision: ReviewDecision;
  recommendationCommentIds: string[];
  advisory?: boolean;
  advisoryKind?: string;
  advisoryDecision?: ReviewDecision;
  humanLockSnapshotDigest?: string;
  reviewReceiptId: string;
  reviewReceiptDigest: string;
  validFailure: boolean;
  delegationId?: string;
  delegationReplyId?: string;
  createdAt: string;
  updatedAt: string;
};

export type ReworkTask = {
  reworkTaskId: string;
  projectId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  subjectRevision: number;
  reviewId: string;
  reviewCycleId: string;
  recommendationCommentIds: string[];
  publisherPrincipalId: string;
  publisherKind: string;
  publisherForkDigest?: string;
  runSnapshotDigest?: string;
  status: ReworkStatus;
  assignedPrincipalId: string;
  delegationId?: string;
  delegationReplyId?: string;
  attempt: number;
  createdAt: string;
  updatedAt: string;
};

export type HumanReviewBlocker = {
  blockerId: string;
  projectId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  reviewCycleId: string;
  reason: string;
  reviewIds: string[];
  commentIds: string[];
  state: "pending" | "resolved" | "cancelled";
  foremanPrincipalId?: string;
  userPrincipalId?: string;
  delegationId?: string;
  delegationReplyId?: string;
  createdAt: string;
  updatedAt: string;
};

const subjectSet = new Set<string>(reviewSubjectTypes);
export const hostReviewCriteriaDigest = (input: { subjectType: string; subjectId: string; projectId: string; subjectRevision: number; criteria?: unknown }) => {
  const contract = { schema: "mao.review-criteria/1", subjectType: input.subjectType, subjectId: input.subjectId, projectId: input.projectId,
    subjectRevision: input.subjectRevision, criteria: input.criteria ?? { kind: "default-review-contract" } };
  return "sha256:" + createHash("sha256").update(JSON.stringify(contract)).digest("hex");
};
// Workflow transitions and final human decisions have their own authenticated commands.
const decisionSet = new Set<string>(["submitted", "in_review", "accepted", "changes_requested", "rejected", "needs_clarification", "blocked", "stale", "needs_reconcile"]);
export const isReviewSubmission = (decision: ReviewDecision) => decisionSet.has(decision);
const text = (value: unknown, code: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(code);
  return value.trim();
};
const positive = (value: unknown, code: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error(code);
  return Number(value);
};
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const omitUndefined = <T extends Record<string, unknown>>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
const nowDefault = () => new SystemClock().now().toISOString();
export const commentRevisionId = (commentId: string, revision: number) => `${commentId}:r${revision}`;

function assertSubject(subjectType: unknown, subjectId: unknown, projectId: unknown, subjectRevision: unknown) {
  if (!subjectSet.has(String(subjectType))) throw new Error("REVIEW_SUBJECT_TYPE_INVALID");
  text(subjectId, "REVIEW_SUBJECT_ID_REQUIRED");
  text(projectId, "REVIEW_PROJECT_ID_REQUIRED");
  positive(subjectRevision, "REVIEW_SUBJECT_REVISION_INVALID");
}

export function createReviewComment(input: {
  commentId?: string; subjectType: ReviewSubjectType; subjectId: string; projectId: string; author: ReviewPrincipal;
  reviewCycleId?: string; subjectRevision: number; parentCommentId?: string; body: string; status?: ReviewComment["status"];
  createdAt?: string; revision?: number; previousCommentId?: string;
}): ReviewComment {
  assertSubject(input.subjectType, input.subjectId, input.projectId, input.subjectRevision);
  if (!input.author || !text(input.author.principalId, "REVIEW_COMMENT_AUTHOR_REQUIRED") || !text(input.author.principalKind, "REVIEW_COMMENT_AUTHOR_KIND_REQUIRED")) throw new Error("REVIEW_COMMENT_AUTHOR_REQUIRED");
  const body = text(input.body, "REVIEW_COMMENT_BODY_REQUIRED", 20_000);
  const revision = input.revision ?? 1;
  positive(revision, "REVIEW_COMMENT_REVISION_INVALID");
  const createdAt = input.createdAt ?? nowDefault();
  const commentId = input.commentId ?? `comment:${randomUuid()}`;
  return { commentId, subjectType: input.subjectType, subjectId: input.subjectId, projectId: input.projectId, authorPrincipalId: input.author.principalId, authorKind: input.author.principalKind, ...(input.reviewCycleId ? { reviewCycleId: text(input.reviewCycleId, "REVIEW_CYCLE_ID_INVALID") } : {}), subjectRevision: input.subjectRevision, ...(input.parentCommentId ? { parentCommentId: text(input.parentCommentId, "REVIEW_PARENT_COMMENT_INVALID") } : {}), body, bodyDigest: digestBytes(new TextEncoder().encode(body)), revision, status: input.status ?? "active", createdAt, updatedAt: createdAt, ...(input.previousCommentId ? { previousCommentId: text(input.previousCommentId, "REVIEW_PREVIOUS_COMMENT_INVALID") } : {}) };
}

export function editReviewComment(previous: ReviewComment, input: { body: string; editor: ReviewPrincipal; updatedAt?: string }): ReviewComment {
  if (previous.status === "deleted") throw new Error("REVIEW_COMMENT_DELETED");
  if (!input.editor?.principalId || !input.editor.principalKind) throw new Error("REVIEW_COMMENT_EDITOR_REQUIRED");
  const next = createReviewComment({ ...previous, commentId: previous.commentId, body: input.body,
    author: { principalId: previous.authorPrincipalId, principalKind: previous.authorKind },
    createdAt: previous.createdAt, revision: previous.revision + 1,
    previousCommentId: commentRevisionId(previous.commentId, previous.revision),
    ...(previous.reviewCycleId ? { reviewCycleId: previous.reviewCycleId } : {}), status: previous.status });
  return { ...next, updatedAt: input.updatedAt ?? nowDefault() };
}

export const reviewCommentStatuses = ["active", "resolved", "deleted"] as const;
export type ReviewCommentStatus = typeof reviewCommentStatuses[number];

export function setReviewCommentStatus(previous: ReviewComment, status: ReviewCommentStatus, actor: ReviewPrincipal, updatedAt = nowDefault()): ReviewComment {
  if (!reviewCommentStatuses.includes(status)) throw new Error("REVIEW_COMMENT_STATUS_INVALID");
  if (!actor?.principalId || !actor.principalKind) throw new Error("REVIEW_COMMENT_EDITOR_REQUIRED");
  if (previous.status === "deleted" && status !== "deleted") throw new Error("REVIEW_COMMENT_DELETED");
  return { ...previous, status, revision: previous.revision + 1, previousCommentId: commentRevisionId(previous.commentId, previous.revision), updatedAt };
}
export function createReviewCycle(input: {
  reviewCycleId?: string; subjectType: ReviewSubjectType; subjectId: string; projectId: string; subjectRevision: number;
  publisher: ReviewPrincipal; publisherForkDigest?: string; runSnapshotDigest?: string; criteriaDigest: string; reviewerForkDigest: string;
  previousCycleId?: string; createdAt?: string;
}): ReviewCycle {
  assertSubject(input.subjectType, input.subjectId, input.projectId, input.subjectRevision);
  const criteriaDigest = text(input.criteriaDigest, "REVIEW_CRITERIA_DIGEST_REQUIRED");
  const reviewerForkDigest = text(input.reviewerForkDigest, "REVIEWER_FORK_DIGEST_REQUIRED");
  const createdAt = input.createdAt ?? nowDefault();
  return { reviewCycleId: input.reviewCycleId ?? `review-cycle:${randomUuid()}`, subjectType: input.subjectType, subjectId: input.subjectId, projectId: input.projectId, subjectRevision: input.subjectRevision, publisherPrincipalId: text(input.publisher.principalId, "REVIEW_PUBLISHER_REQUIRED"), publisherKind: text(input.publisher.principalKind, "REVIEW_PUBLISHER_KIND_REQUIRED"), ...(input.publisherForkDigest ? { publisherForkDigest: text(input.publisherForkDigest, "REVIEW_PUBLISHER_FORK_REQUIRED") } : {}), ...(input.runSnapshotDigest ? { runSnapshotDigest: text(input.runSnapshotDigest, "REVIEW_RUN_SNAPSHOT_REQUIRED") } : {}), criteriaDigest, reviewerForkDigest, status: "submitted", attempt: 0, validFailureCount: 0, createdAt, updatedAt: createdAt, ...(input.previousCycleId ? { previousCycleId: text(input.previousCycleId, "REVIEW_PREVIOUS_CYCLE_INVALID") } : {}) };
}

export function reviewUniquenessKey(input: Pick<ReviewRecord, "reviewCycleId" | "subjectRevision" | "reviewerForkDigest" | "criteriaDigest">): string {
  return digest(["mao.review/1", input.reviewCycleId, input.subjectRevision, input.reviewerForkDigest, input.criteriaDigest]);
}

export function isValidReviewFailure(decision: ReviewDecision, operationalFailure = false): boolean {
  return !operationalFailure && (decision === "changes_requested" || decision === "rejected");
}

export function createReviewRecord(input: {
  reviewId?: string; cycle: ReviewCycle; reviewer: ReviewPrincipal; reviewerForkDigest: string; criteriaDigest: string;
  workItemRevision?: number; previousReviewId?: string; decision: ReviewDecision; recommendationCommentIds?: string[];
  reviewReceiptId?: string; reviewReceiptDigest?: string; operationalFailure?: boolean; advisory?: boolean; advisoryKind?: string; humanLockSnapshotDigest?: string; createdAt?: string;
}): ReviewRecord {
  if (!decisionSet.has(input.decision)) throw new Error("REVIEW_DECISION_INVALID");
  if (input.cycle.subjectRevision !== positive(input.cycle.subjectRevision, "REVIEW_SUBJECT_REVISION_INVALID")) throw new Error("REVIEW_SUBJECT_REVISION_INVALID");
  if (input.cycle.criteriaDigest !== text(input.criteriaDigest, "REVIEW_CRITERIA_DIGEST_REQUIRED")) throw new Error("REVIEW_CRITERIA_MISMATCH");
  const reviewerForkDigest = text(input.reviewerForkDigest, "REVIEWER_FORK_DIGEST_REQUIRED");
  const comments = [...new Set(input.recommendationCommentIds ?? [])].map(id => text(id, "REVIEW_RECOMMENDATION_COMMENT_INVALID"));
  if ((input.decision === "changes_requested" || input.decision === "rejected") && !comments.length) throw new Error("REVIEW_RECOMMENDATION_REQUIRED");
  const createdAt = input.createdAt ?? nowDefault();
  if (input.operationalFailure && input.decision === "accepted") throw new Error("REVIEW_OPERATIONAL_FAILURE_CANNOT_ACCEPT");
  const decision = input.advisory && input.decision === "accepted" ? "human_approval_pending" : input.decision;
  const validFailure = isValidReviewFailure(decision, input.operationalFailure);
  const attempt = validFailure ? input.cycle.validFailureCount + 1 : input.cycle.attempt;
  return { reviewId: input.reviewId ?? `review:${randomUuid()}`, reviewCycleId: input.cycle.reviewCycleId, subjectType: input.cycle.subjectType, subjectId: input.cycle.subjectId, projectId: input.cycle.projectId, subjectRevision: input.cycle.subjectRevision, reviewerPrincipalId: text(input.reviewer.principalId, "REVIEWER_PRINCIPAL_REQUIRED"), reviewerKind: text(input.reviewer.principalKind, "REVIEWER_KIND_REQUIRED"), reviewerForkDigest, criteriaDigest: input.criteriaDigest, ...(input.workItemRevision === undefined ? {} : { workItemRevision: positive(input.workItemRevision, "REVIEW_WORK_ITEM_REVISION_INVALID") }), ...(input.previousReviewId ? { previousReviewId: text(input.previousReviewId, "REVIEW_PREVIOUS_ID_INVALID") } : {}), attempt, decision, recommendationCommentIds: comments, ...(input.advisory ? { advisory: true, advisoryDecision: input.decision, advisoryKind: input.advisoryKind ?? "recommendation" } : {}), ...(input.humanLockSnapshotDigest ? { humanLockSnapshotDigest: input.humanLockSnapshotDigest } : {}), reviewReceiptId: text(input.reviewReceiptId ?? `review-receipt:${randomUuid()}`, "REVIEW_RECEIPT_REQUIRED"), reviewReceiptDigest: text(input.reviewReceiptDigest ?? digest(omitUndefined({ reviewCycleId: input.cycle.reviewCycleId, subjectRevision: input.cycle.subjectRevision, decision: input.decision, comments, humanLockSnapshotDigest: input.humanLockSnapshotDigest })), "REVIEW_RECEIPT_DIGEST_REQUIRED"), validFailure, createdAt, updatedAt: createdAt };
}

export function applyReviewRecord(cycle: ReviewCycle, review: ReviewRecord): ReviewCycle {
  if (review.reviewCycleId !== cycle.reviewCycleId || review.subjectRevision !== cycle.subjectRevision) throw new Error("REVIEW_CYCLE_REVISION_MISMATCH");
  if (review.subjectType !== cycle.subjectType || review.subjectId !== cycle.subjectId || review.projectId !== cycle.projectId)
    throw new Error("REVIEW_CYCLE_SCOPE_MISMATCH");
  if (review.criteriaDigest !== cycle.criteriaDigest) throw new Error("REVIEW_CRITERIA_MISMATCH");
  if (cycle.humanLockSnapshotDigest && review.humanLockSnapshotDigest !== cycle.humanLockSnapshotDigest)
    throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
  const nextFailure = cycle.validFailureCount + (review.validFailure ? 1 : 0);
  const nextAttempt = review.validFailure ? cycle.attempt + 1 : cycle.attempt;
  if (!decisionSet.has(review.decision) && !(review.decision === "human_approval_pending" && review.advisory)) throw new Error("REVIEW_DECISION_INVALID");
  const status = nextFailure >= 3 && review.validFailure ? "human_review_required"
    : review.advisory && review.decision === "accepted" ? "human_approval_pending" : review.decision;
  return { ...cycle, status, attempt: nextAttempt, validFailureCount: nextFailure, revision: (cycle.revision ?? 1) + 1, updatedAt: review.updatedAt };
}

export function createReworkTask(input: { reworkTaskId?: string; review: ReviewRecord; cycle: ReviewCycle; assignedPrincipal?: ReviewPrincipal; status?: ReworkStatus; createdAt?: string }): ReworkTask {
  if (input.review.decision !== "changes_requested" && input.review.decision !== "rejected") throw new Error("REWORK_REVIEW_DECISION_REQUIRED");
  if (!input.review.recommendationCommentIds.length) throw new Error("REWORK_RECOMMENDATION_REQUIRED");
  const createdAt = input.createdAt ?? nowDefault();
  return { reworkTaskId: input.reworkTaskId ?? `rework:${randomUuid()}`, projectId: input.cycle.projectId, subjectType: input.cycle.subjectType, subjectId: input.cycle.subjectId, subjectRevision: input.cycle.subjectRevision, reviewId: input.review.reviewId, reviewCycleId: input.review.reviewCycleId, recommendationCommentIds: input.review.recommendationCommentIds, publisherPrincipalId: input.cycle.publisherPrincipalId, publisherKind: input.cycle.publisherKind, ...(input.cycle.publisherForkDigest ? { publisherForkDigest: input.cycle.publisherForkDigest } : {}), ...(input.cycle.runSnapshotDigest ? { runSnapshotDigest: input.cycle.runSnapshotDigest } : {}), status: input.status ?? "assigned", assignedPrincipalId: input.assignedPrincipal?.principalId ?? input.cycle.publisherPrincipalId, attempt: input.review.attempt, createdAt, updatedAt: createdAt };
}

export function createHumanReviewBlocker(input: { blockerId?: string; cycle: ReviewCycle; reviews: readonly ReviewRecord[]; comments?: readonly ReviewComment[]; reason?: string; createdAt?: string }): HumanReviewBlocker {
  if (input.cycle.validFailureCount < 3) throw new Error("HUMAN_REVIEW_THRESHOLD_NOT_REACHED");
  const createdAt = input.createdAt ?? nowDefault();
  return { blockerId: input.blockerId ?? `human-review:${randomUuid()}`, projectId: input.cycle.projectId, subjectType: input.cycle.subjectType, subjectId: input.cycle.subjectId, reviewCycleId: input.cycle.reviewCycleId, reason: text(input.reason ?? "three valid review failures", "HUMAN_REVIEW_REASON_REQUIRED", 2_000), reviewIds: input.reviews.map(review => review.reviewId), commentIds: (input.comments ?? []).map(comment => comment.commentId), state: "pending", createdAt, updatedAt: createdAt };
}

export function canStartNewReviewCycle(previous: ReviewCycle, nextSubjectRevision: number): boolean {
  return Number.isSafeInteger(nextSubjectRevision) && nextSubjectRevision > previous.subjectRevision;
}

export const reviewOperationalFailureKinds = [
  "provider_unavailable", "timeout", "unknown_effect", "stale_revision", "system_failure",
  "missing_external_credential", "waiting_for_human_action",
] as const;
export type ReviewOperationalFailureKind = typeof reviewOperationalFailureKinds[number];
export function isOperationalReviewFailure(kind: unknown): kind is ReviewOperationalFailureKind {
  return typeof kind === "string" && (reviewOperationalFailureKinds as readonly string[]).includes(kind);
}

export type ReviewOutcomeResult = {
  cycle: ReviewCycle;
  review: ReviewRecord;
  reworkTask?: ReworkTask;
  humanReviewBlocker?: HumanReviewBlocker;
};

/**
 * Applies a review record to its cycle and creates the durable responsibility
 * handoff for a failed review. Operational failures never consume the valid
 * failure budget. Once three valid failures are reached, automation stops and
 * a human-review blocker is created instead of another rework assignment.
 */
export function applyReviewOutcome(
  cycle: ReviewCycle,
  review: ReviewRecord,
  history: readonly ReviewRecord[] = [],
  comments: readonly ReviewComment[] = [],
  now = nowDefault(),
): ReviewOutcomeResult {
  if (review.reviewCycleId !== cycle.reviewCycleId || review.subjectRevision !== cycle.subjectRevision) {
    throw new Error("REVIEW_CYCLE_REVISION_MISMATCH");
  }
  if (review.recommendationCommentIds.length) {
    const ids = new Set(review.recommendationCommentIds);
    const matching = comments.filter(comment => ids.has(comment.commentId));
    if (matching.length !== ids.size || matching.some(comment =>
      comment.status !== "active" ||
      comment.projectId !== cycle.projectId ||
      comment.subjectType !== cycle.subjectType ||
      comment.subjectId !== cycle.subjectId ||
      comment.subjectRevision !== cycle.subjectRevision ||
      (comment.reviewCycleId !== undefined && comment.reviewCycleId !== cycle.reviewCycleId))) {
      throw new Error("REVIEW_RECOMMENDATION_SCOPE_MISMATCH");
    }
  }
  const next = applyReviewRecord(cycle, review);
  if (review.validFailure && next.validFailureCount >= 3) {
    return {
      cycle: next,
      review,
      humanReviewBlocker: createHumanReviewBlocker({
        cycle: next,
        reviews: [...history, review],
        comments,
        createdAt: now,
      }),
    };
  }
  if (review.validFailure) {
    return {
      cycle: { ...next, updatedAt: now },
      review,
      reworkTask: createReworkTask({ review, cycle: next, createdAt: now }),
    };
  }
  return { cycle: next, review };
}

/** Create the next cycle only after the subject has a strictly newer revision. */
export function createNextReviewCycle(
  previous: ReviewCycle,
  input: Omit<Parameters<typeof createReviewCycle>[0], "subjectType" | "subjectId" | "projectId" | "subjectRevision" | "previousCycleId" | "publisher"> & {
    subjectRevision: number;
    publisher?: ReviewPrincipal;
  },
): ReviewCycle {
  if (!canStartNewReviewCycle(previous, input.subjectRevision)) throw new Error("REVIEW_NEW_REVISION_REQUIRED");
  return createReviewCycle({
    ...input,
    subjectType: previous.subjectType,
    subjectId: previous.subjectId,
    projectId: previous.projectId,
    subjectRevision: input.subjectRevision,
    publisher: input.publisher ?? { principalId: previous.publisherPrincipalId, principalKind: previous.publisherKind },
    previousCycleId: previous.reviewCycleId,
  });
}

/** A human or Foreman can take ownership of a pending blocker with an auditable Principal. */
export function takeOverHumanReview(
  blocker: HumanReviewBlocker,
  principal: ReviewPrincipal,
  now = nowDefault(),
): HumanReviewBlocker {
  if (blocker.state !== "pending") throw new Error("HUMAN_REVIEW_BLOCKER_NOT_PENDING");
  const principalId = text(principal.principalId, "HUMAN_REVIEW_PRINCIPAL_REQUIRED");
  const principalKind = text(principal.principalKind, "HUMAN_REVIEW_PRINCIPAL_KIND_REQUIRED");
  if (!/^(human|foreman|admin)(:|$)/i.test(`${principalKind}:${principalId}`)
    && !/^(human|foreman|admin)(:|$)/i.test(principalKind)) {
    throw new Error("HUMAN_REVIEW_PRINCIPAL_KIND_INVALID");
  }
  return { ...blocker, state: "pending", foremanPrincipalId: principalKind.toLowerCase() === "foreman" || principalKind.toLowerCase() === "admin" ? principalId : blocker.foremanPrincipalId, userPrincipalId: principalKind.toLowerCase() === "human" ? principalId : blocker.userPrincipalId, updatedAt: now };
}

export function resolveHumanReviewBlocker(
  blocker: HumanReviewBlocker,
  principal: ReviewPrincipal,
  now = nowDefault(),
): HumanReviewBlocker {
  if (blocker.state !== "pending") throw new Error("HUMAN_REVIEW_BLOCKER_NOT_PENDING");
  const kind = text(principal.principalKind, "HUMAN_REVIEW_PRINCIPAL_KIND_REQUIRED").toLowerCase();
  if (kind !== "human" && kind !== "foreman" && kind !== "admin") throw new Error("HUMAN_REVIEW_PRINCIPAL_KIND_INVALID");
  return { ...blocker, state: "resolved", updatedAt: now };
}
