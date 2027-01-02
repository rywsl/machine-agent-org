import type { DevelopmentWorkItem } from "./development-work-items";
import { assertFreshDelegation, createDelegation, finishDelegation } from "./delegation-service";
import type { ExpertMeeting } from "./expert-meetings";
import { assertClaimedHumanAction } from "./human-lock-actions";
import { canonicalBytes, digestBytes } from "./legacy/foundation";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import {
  applyReviewOutcome, commentRevisionId, createReviewComment, createReviewCycle, createReviewRecord, hostReviewCriteriaDigest,
  type ReviewComment, type ReviewCycle, type ReviewRecord,
} from "./unified-review";
import { hostReviewerForkDigest, saveReviewHandoff } from "./unified-review-http";

const digest = (value: unknown) => digestBytes(canonicalBytes(value));
type MeetingPrincipal = { role?: string; principalKind?: string; principalId?: string; professorId?: string };
export type DelegatedMeeting = ExpertMeeting & {
  delegationId?: string; delegationReplyId?: string; actionRequestId?: string; humanLockSnapshotDigest?: string; advisory?: boolean;
};

export async function requestMeetingDelegation(
  tx: ProfessorDevelopmentRepository, meeting: ExpertMeeting, principal: MeetingPrincipal,
  input: Record<string, unknown>, item?: DevelopmentWorkItem, snapshot?: string,
): Promise<DelegatedMeeting> {
  if (!meeting.projectId) return meeting;
  const at = meeting.updatedAt;
  let parentDelegationId: string | undefined;
  if (input.actionRequestId !== undefined) {
    if (!item || principal.role !== "professor" || !principal.professorId) throw new Error("HUMAN_LOCK_ACTION_OWNER_REQUIRED");
    const action = await assertClaimedHumanAction(tx, input, principal.professorId, {
      projectId: item.projectId, subjectType: item.type, subjectId: item.id, subjectRevision: item.revision,
    }, ["expert_review_requested", "expert_modify_requested"], at);
    if (typeof action.delegationId !== "string") throw new Error("HUMAN_LOCK_DELEGATION_REQUIRED");
    parentDelegationId = action.delegationId;
  }
  const request = await createDelegation(tx, {
    projectId: meeting.projectId, workItemId: meeting.workItemId, parentDelegationId,
    senderPrincipalId: principal.professorId ?? principal.principalId ?? principal.role!,
    senderPrincipalKind: principal.role === "professor" ? "professor" : principal.principalKind ?? principal.role!,
    recipientPrincipalId: meeting.id, recipientPrincipalKind: "expert_meeting", status: "in_progress",
    body: meeting.topic, requestId: "expert-meeting:decision:" + meeting.id,
    context: [{ kind: "expert_meeting", meetingId: meeting.id, workItemRevision: item?.revision,
      humanLockSnapshotDigest: snapshot, proposerForkDigest: meeting.proposerFork.immutableDigest,
      participantForkDigests: meeting.participants.map(member => member.fork.immutableDigest),
      messages: meeting.messages.map(message => ({ id: message.id, sequence: message.sequence, forkId: message.forkId })),
    }],
  }, at);
  return { ...meeting, delegationId: request.delegationId, humanLockSnapshotDigest: snapshot,
    ...(parentDelegationId ? { actionRequestId: String(input.actionRequestId) } : {}) };
}

export async function replyMeetingDelegation(tx: ProfessorDevelopmentRepository, meeting: DelegatedMeeting, advisory: boolean) {
  if (!meeting.delegationId) return {};
  const delegation = await assertFreshDelegation(tx, meeting.projectId!, meeting.delegationId);
  if (delegation.recipientPrincipalId !== meeting.id || delegation.workItemId !== meeting.workItemId ||
      delegation.status !== "in_progress") throw new Error("EXPERT_MEETING_DELEGATION_STALE");
  const decision = meeting.decision!;
  const reply = await finishDelegation(tx, meeting.delegationId, {
    originalBody: decision.rationale, status: "completed",
    structuredResult: { meetingId: meeting.id, ...decision, advisory },
    evidence: decision.evidenceRefs.map(ref => ({ kind: "expert_meeting", meetingId: meeting.id, ref })),
    context: [{ kind: "expert_decision", meetingId: meeting.id, proposerForkDigest: meeting.proposerFork.immutableDigest,
      messages: meeting.messages.map(message => ({ id: message.id, forkId: message.forkId, evidenceRefs: message.evidenceRefs })) }],
  }, decision.createdAt);
  return { delegationId: meeting.delegationId, delegationReplyId: reply.replyId };
}

/** The meeting's vote is evidence for the human reviewer. It never authorizes
 * a work-item transition, even when a human initiated the meeting. */
export async function saveMeetingAdvisory(
  tx: ProfessorDevelopmentRepository,
  meeting: DelegatedMeeting,
  item: DevelopmentWorkItem,
  gate: { snapshotDigest: string; reason?: string },
  principal: MeetingPrincipal,
  input: Record<string, unknown>,
) {
  const decision = meeting.decision!;
  const at = decision.createdAt;
  const subject = { subjectId: item.id, projectId: item.projectId, subjectType: item.type, subjectRevision: item.revision };
  const rows = await tx.list("review_cycles", "project_id=? AND subject_type=? AND subject_id=?", [item.projectId, item.type, item.id]);
  const cycles = rows.map(row => row.payload as ReviewCycle).sort((a, b) => b.subjectRevision - a.subjectRevision);
  const previous = cycles[0];
  if (previous && previous.subjectRevision > item.revision) throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT");
  const forkDigests = meeting.participants.map(participant => participant.fork.immutableDigest);
  const reviewerForkDigest = digest({ meetingId: meeting.id, forkDigests });
  const actor = {
    principalId: principal.principalId ?? principal.professorId ?? principal.role ?? "unknown",
    principalKind: principal.principalKind ?? principal.role ?? "agent",
  };
  const reviewer = { principalId: decision.decidedBy, principalKind: "professor" };
  const publisher = { principalId: item.assigneeProfessorId ?? item.createdBy, principalKind: item.assigneeProfessorId ? "agent" : "publisher" };
  const criteria = (await tx.get("development_work_items", item.id))?.payload.acceptanceCriteria ?? { kind: "default-review-contract" };
  const current: ReviewCycle = previous?.subjectRevision === item.revision ? previous : {
    ...createReviewCycle({
      ...subject, publisher,
      publisherForkDigest: await hostReviewerForkDigest(tx, publisher.principalId, item.projectId, item.type, item.id, item.revision, gate.snapshotDigest),
      runSnapshotDigest: digest({ subject, publisher, item, snapshot: gate.snapshotDigest }),
      criteriaDigest: hostReviewCriteriaDigest({ ...subject, criteria }), reviewerForkDigest, createdAt: at,
      ...(previous ? { previousCycleId: previous.reviewCycleId } : {}),
    }),
    attempt: previous?.attempt ?? 0, validFailureCount: previous?.validFailureCount ?? 0,
    revision: 1, criteria, reviewerPrincipalId: decision.decidedBy, humanLockSnapshotDigest: gate.snapshotDigest,
  };
  if (current.humanLockSnapshotDigest && current.humanLockSnapshotDigest !== gate.snapshotDigest) throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
  const reviewCycleId = current.reviewCycleId;
  if (input.actionRequestId !== undefined) {
    if (principal.role !== "professor" || !principal.professorId) throw new Error("HUMAN_LOCK_ACTION_OWNER_REQUIRED");
    await assertClaimedHumanAction(tx, input, principal.professorId, { ...subject, reviewCycleId }, ["expert_review_requested", "expert_modify_requested"], at);
  }
  const comment = createReviewComment({ ...subject, reviewCycleId, author: reviewer, body: decision.rationale, createdAt: at });
  const review = createReviewRecord({
    cycle: current, reviewer, reviewerForkDigest, criteriaDigest: current.criteriaDigest, workItemRevision: item.revision,
    advisory: true, advisoryKind: "expert_meeting", decision: decision.outcome === "approve" ? "accepted" : "rejected",
    recommendationCommentIds: [comment.commentId], humanLockSnapshotDigest: gate.snapshotDigest, createdAt: at,
  });
  const receiptPayload = {
    ...(meeting.delegationId ? { delegationId: meeting.delegationId, delegationReplyId: meeting.delegationReplyId } : {}),
    ...actor, ...subject, workItemId: item.id, workItemRevision: item.revision, meetingId: meeting.id, advisory: true,
    participantForkDigests: forkDigests, reviewerForkDigest, decisionDigest: digest({ ...decision, approvedWorkItemId: decision.approvedWorkItemId ?? null }),
    reviewCycleId, reviewId: review.reviewId, reviewReceiptId: review.reviewReceiptId, recommendationCommentIds: review.recommendationCommentIds,
    humanLockSnapshotDigest: gate.snapshotDigest, rationale: decision.rationale, evidenceRefs: decision.evidenceRefs,
    outcome: decision.outcome, decidedBy: decision.decidedBy, createdAt: at,
    ...(input.actionRequestId ? { actionRequestId: input.actionRequestId, actionGeneration: input.generation, claimedByProfessorId: principal.professorId } : {}),
  };
  const receiptDigest = digest(receiptPayload);
  const record = (id: string, payload: Record<string, unknown>, status = "completed") => ({ id, status, payload, createdAt: at, updatedAt: at });
  const receipt = record(`meeting-decision:${meeting.id}:${item.revision}`, { ...receiptPayload, receiptDigest });
  const history = await tx.list("review_records", "project_id=? AND subject_type=? AND subject_id=?", [item.projectId, item.type, item.id]);
  const comments = await tx.list("review_comments", "project_id=? AND subject_type=? AND subject_id=?", [item.projectId, item.type, item.id]);
  const outcome = applyReviewOutcome(current, review, history.map(row => row.payload as ReviewRecord),
    [...comments.map(row => row.payload as ReviewComment), comment], at);
  const pending = gate.reason === "HUMAN_REVIEW_REQUIRED";
  const cycle = pending || ["human_approved", "human_rejected"].includes(current.status) ? current : outcome.cycle;
  const evidence = { meetingId: meeting.id, decisionReceiptId: receipt.id, evidenceRefs: decision.evidenceRefs,
    ...(meeting.delegationId ? { delegationId: meeting.delegationId, delegationReplyId: meeting.delegationReplyId } : {}) };
  await tx.saveExpertMeetingDecisionReceipt(receipt);
  await tx.saveReviewComment(record(comment.commentId, { ...comment, ...evidence }, comment.status));
  await tx.saveReviewCommentRevision(record(commentRevisionId(comment.commentId, 1), { ...comment, ...evidence }, comment.status));
  await tx.saveReviewRecord(record(review.reviewId, { ...review, ...evidence }, review.decision));
  await tx.saveReviewReceipt(record(review.reviewReceiptId, { ...review, ...evidence, receiptDigest: review.reviewReceiptDigest }, review.decision));
  await tx.saveReviewCycle(record(reviewCycleId, { ...cycle, humanLockSnapshotDigest: gate.snapshotDigest }, cycle.status));
  if (cycle === outcome.cycle) await saveReviewHandoff(tx, outcome, [comment], at, evidence, history.map(row => row.payload as ReviewRecord));
  await tx.saveProfessorAuditEvent(record(`audit:${receipt.id}`, {
    projectId: item.projectId, actorId: actor.principalId, actorKind: actor.principalKind, target: item.id,
    action: "expert_meeting.advisory", receiptId: receipt.id, digest: receiptDigest, ...evidence,
  }));
  return { receipt, review, comment, advisory: true };
}
