import { createHash } from "node:crypto";
import type { ExpertMeeting, ExpertMeetingMessage } from "./expert-meetings";
import {
  createNextReviewCycle,
  createReviewComment,
  type ReviewComment,
  type ReviewCycle,
  type ReviewPrincipal,
  type ReviewSubjectType,
} from "./unified-review";

const text = (value: unknown, code: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(code);
  return value.trim();
};
const digest = (value: unknown): string => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
const digestField = (value: unknown, code: string): string => {
  const result = text(value, code, 256);
  if (!/^sha256:[a-f0-9]{64}$/i.test(result)) throw new Error(code);
  return result;
};

export type ExpertMeetingRevisionPatch = {
  meetingId: string;
  projectId: string;
  subjectType: ReviewSubjectType;
  subjectId: string;
  sourceRevision: number;
  targetRevision: number;
  changedBy: ReviewPrincipal;
  changedByProfessor: string;
  participantForkDigests: readonly string[];
  decisionReceiptId: string;
  patchDigest: string;
  artifactDigest: string;
  commentBody: string;
  createdAt: string;
};

export type ExpertMeetingRevisionReceipt = ExpertMeetingRevisionPatch & {
  receiptId: string;
  receiptDigest: string;
  sourceCycleId: string;
  targetCycleId: string;
  commentId: string;
};

export type ExpertMeetingRevisionResult = {
  comment: ReviewComment;
  cycle: ReviewCycle;
  receipt: ExpertMeetingRevisionReceipt;
};

/** Project an existing meeting message into the common comment timeline while
 * retaining the original meeting-message row and stable message identity. */
export function projectExpertMeetingMessageComment(input: {
  message: ExpertMeetingMessage;
  subjectType: ReviewSubjectType;
  subjectId: string;
  projectId: string;
  subjectRevision: number;
  reviewCycleId?: string;
  authorKind?: string;
  parentCommentId?: string;
}): ReviewComment {
  const message = input.message;
  return createReviewComment({
    commentId: `meeting-message:${message.id}`,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    projectId: input.projectId,
    author: { principalId: message.authorProfessorId, principalKind: input.authorKind ?? "professor" },
    ...(input.reviewCycleId ? { reviewCycleId: input.reviewCycleId } : {}),
    subjectRevision: input.subjectRevision,
    ...(input.parentCommentId ? { parentCommentId: input.parentCommentId } : {}),
    body: message.body,
    createdAt: message.createdAt,
  });
}

function assertForkSet(meeting: ExpertMeeting, supplied: readonly string[]): string[] {
  const expected = meeting.participants.map(participant => participant.fork.immutableDigest).sort();
  const actual = [...supplied].map(value => digestField(value, "EXPERT_MEETING_FORK_DIGEST_INVALID")).sort();
  if (actual.length !== expected.length || actual.some((value, index) => value !== expected[index])) {
    throw new Error("EXPERT_MEETING_FORK_SET_MISMATCH");
  }
  return actual;
}

/**
 * Turn an approved expert-meeting decision into a new subject revision and a
 * fresh review cycle. The original subject is never mutated. All participant
 * fork digests and the decision receipt remain linked in the immutable patch
 * receipt, while the structured comment is available to the next reviewer.
 */
export function createExpertMeetingRevision(
  meeting: ExpertMeeting,
  previousCycle: ReviewCycle,
  input: ExpertMeetingRevisionPatch,
): ExpertMeetingRevisionResult {
  if (meeting.status !== "approved" || meeting.decision?.outcome !== "approve") throw new Error("EXPERT_MEETING_APPROVAL_REQUIRED");
  if (meeting.id !== text(input.meetingId, "EXPERT_MEETING_ID_INVALID")) throw new Error("EXPERT_MEETING_ID_MISMATCH");
  if (previousCycle.projectId !== text(input.projectId, "EXPERT_MEETING_PROJECT_INVALID")) throw new Error("EXPERT_MEETING_PROJECT_MISMATCH");
  if (previousCycle.subjectType !== input.subjectType || previousCycle.subjectId !== text(input.subjectId, "EXPERT_MEETING_SUBJECT_INVALID")) throw new Error("EXPERT_MEETING_SUBJECT_MISMATCH");
  if (!Number.isSafeInteger(input.sourceRevision) || input.sourceRevision !== previousCycle.subjectRevision) throw new Error("EXPERT_MEETING_SOURCE_REVISION_MISMATCH");
  if (!Number.isSafeInteger(input.targetRevision) || input.targetRevision <= input.sourceRevision) throw new Error("EXPERT_MEETING_TARGET_REVISION_INVALID");
  const decisionReceiptId = text(input.decisionReceiptId, "EXPERT_MEETING_DECISION_RECEIPT_REQUIRED");
  const changedByProfessor = text(input.changedByProfessor, "EXPERT_MEETING_CHANGED_BY_PROFESSOR_REQUIRED");
  const participantForkDigests = assertForkSet(meeting, input.participantForkDigests);
  const patchDigest = digestField(input.patchDigest, "EXPERT_MEETING_PATCH_DIGEST_INVALID");
  const artifactDigest = digestField(input.artifactDigest, "EXPERT_MEETING_ARTIFACT_DIGEST_INVALID");
  const createdAt = text(input.createdAt, "EXPERT_MEETING_CREATED_AT_INVALID", 64);
  const cycle = createNextReviewCycle(previousCycle, {
    subjectRevision: input.targetRevision,
    publisher: previousCycle.publisherPrincipalId ? { principalId: previousCycle.publisherPrincipalId, principalKind: previousCycle.publisherKind } : undefined,
    reviewerForkDigest: previousCycle.reviewerForkDigest,
    criteriaDigest: previousCycle.criteriaDigest,
    ...(previousCycle.publisherForkDigest ? { publisherForkDigest: previousCycle.publisherForkDigest } : {}),
    ...(previousCycle.runSnapshotDigest ? { runSnapshotDigest: previousCycle.runSnapshotDigest } : {}),
    createdAt,
  });
  const comment = createReviewComment({
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    projectId: input.projectId,
    author: input.changedBy,
    reviewCycleId: cycle.reviewCycleId,
    subjectRevision: input.targetRevision,
    body: input.commentBody,
    createdAt,
  });
  const receiptId = `expert-meeting-revision:${meeting.id}:${input.targetRevision}`;
  const receiptPayload = {
    schema: "mao.expert-meeting-revision/1",
    receiptId,
    meetingId: meeting.id,
    projectId: input.projectId,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    sourceRevision: input.sourceRevision,
    targetRevision: input.targetRevision,
    changedByPrincipalId: input.changedBy.principalId,
    changedByPrincipalKind: input.changedBy.principalKind,
    changedByProfessor,
    participantForkDigests,
    decisionReceiptId,
    patchDigest,
    artifactDigest,
    commentId: comment.commentId,
    sourceCycleId: previousCycle.reviewCycleId,
    targetCycleId: cycle.reviewCycleId,
    createdAt,
  };
  const receiptDigest = digest(receiptPayload);
  return {
    comment,
    cycle,
    receipt: { ...input, participantForkDigests, patchDigest, artifactDigest, receiptId, receiptDigest, sourceCycleId: previousCycle.reviewCycleId, targetCycleId: cycle.reviewCycleId, commentId: comment.commentId },
  };
}
