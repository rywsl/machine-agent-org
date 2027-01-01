import { describe, expect, test } from "bun:test";
import {
  addExpertMeetingParticipant,
  beginExpertDeliberation,
  createExpertMeeting,
  createProfessorStateFork,
  decideExpertMeeting,
  requestExpertDecision,
  startExpertMeeting,
} from "../src/expert-meetings";
import { createReviewCycle } from "../src/unified-review";
import { createExpertMeetingRevision, projectExpertMeetingMessageComment } from "../src/expert-review-integration";

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const fork = (professorId: string, at: string) => createProfessorStateFork({
  professorId,
  promptDigest: digest("a"), skillDigests: [digest("b")], effort: "medium", permissionDigest: digest("c"),
  repositoryRevisions: { repo: digest("d") }, createdAt: at,
}, `fork:${professorId}`);

function approvedMeeting() {
  const first = fork("professor.a", "2027-01-01T00:00:00.000Z");
  let meeting = createExpertMeeting({ id: "meeting-1", projectId: "project-1", topic: "Improve design", proposerProfessorId: "professor.a", proposerFork: first, createdAt: first.createdAt });
  meeting = addExpertMeetingParticipant(meeting, { professorId: "professor.b", fork: fork("professor.b", first.createdAt), joinedAt: first.createdAt });
  meeting = startExpertMeeting(meeting, first.createdAt);
  meeting = beginExpertDeliberation(meeting, first.createdAt);
  meeting = requestExpertDecision(meeting, first.createdAt);
  return decideExpertMeeting(meeting, { outcome: "approve", decidedBy: "professor.a", rationale: "approved", createdAt: first.createdAt });
}

function priorCycle() {
  return createReviewCycle({
    reviewCycleId: "cycle-1", subjectType: "design_document", subjectId: "design-1", projectId: "project-1", subjectRevision: 1,
    publisher: { principalId: "professor.a", principalKind: "professor" }, publisherForkDigest: digest("e"), runSnapshotDigest: digest("f"), criteriaDigest: digest("1"), reviewerForkDigest: digest("2"), createdAt: "2027-01-01T00:00:00.000Z",
  });
}

describe("expert meeting unified review integration", () => {
  test("creates a new subject revision, structured comment, and next review cycle from approved meeting", () => {
    const meeting = approvedMeeting();
    const previous = priorCycle();
    const result = createExpertMeetingRevision(meeting, previous, {
      meetingId: meeting.id, projectId: "project-1", subjectType: "design_document", subjectId: "design-1",
      sourceRevision: 1, targetRevision: 2, changedBy: { principalId: "human:1", principalKind: "human" }, changedByProfessor: "professor.a",
      participantForkDigests: meeting.participants.map(participant => participant.fork.immutableDigest), decisionReceiptId: "meeting-decision:meeting-1:1",
      patchDigest: digest("3"), artifactDigest: digest("4"), commentBody: "Applied the expert group patch", createdAt: "2027-01-01T00:01:00.000Z",
    });
    expect(result.cycle.previousCycleId).toBe(previous.reviewCycleId);
    expect(result.cycle.subjectRevision).toBe(2);
    expect(result.comment.reviewCycleId).toBe(result.cycle.reviewCycleId);
    expect(result.comment.authorPrincipalId).toBe("human:1");
    expect(result.receipt).toMatchObject({ meetingId: meeting.id, sourceRevision: 1, targetRevision: 2, decisionReceiptId: "meeting-decision:meeting-1:1", commentId: result.comment.commentId });
    expect(result.receipt.receiptDigest).toMatch(/^sha256:/);
  });

  test("rejects unapproved meetings, stale source revisions, and forged participant fork sets", () => {
    const first = fork("professor.a", "2027-01-01T00:00:00.000Z");
    const draft = createExpertMeeting({ id: "meeting-draft", projectId: "project-1", topic: "draft", proposerProfessorId: "professor.a", proposerFork: first, createdAt: first.createdAt });
    const previous = priorCycle();
    const base = {
      meetingId: draft.id, projectId: "project-1", subjectType: "design_document" as const, subjectId: "design-1", sourceRevision: 1, targetRevision: 2,
      changedBy: { principalId: "professor.a", principalKind: "professor" }, changedByProfessor: "professor.a", participantForkDigests: [first.immutableDigest], decisionReceiptId: "receipt", patchDigest: digest("3"), artifactDigest: digest("4"), commentBody: "patch", createdAt: first.createdAt,
    };
    expect(() => createExpertMeetingRevision(draft, previous, base)).toThrow("EXPERT_MEETING_APPROVAL_REQUIRED");
    const approved = approvedMeeting();
    expect(() => createExpertMeetingRevision(approved, previous, { ...base, meetingId: approved.id, sourceRevision: 2, participantForkDigests: approved.participants.map(participant => participant.fork.immutableDigest) })).toThrow("EXPERT_MEETING_SOURCE_REVISION_MISMATCH");
    expect(() => createExpertMeetingRevision(approved, previous, { ...base, meetingId: approved.id, participantForkDigests: [first.immutableDigest] })).toThrow("EXPERT_MEETING_FORK_SET_MISMATCH");
  });

  test("projects a retained expert meeting message into the shared comment timeline", () => {
    const meeting = approvedMeeting();
    const message = {
      id: "message-1", meetingId: meeting.id, authorProfessorId: "professor.a", forkId: meeting.proposerFork.id,
      sequence: 1, body: "The artifact needs a retry boundary", evidenceRefs: ["artifact:1"], createdAt: "2027-01-01T00:00:00.000Z",
    };
    const comment = projectExpertMeetingMessageComment({ message, subjectType: "design_document", subjectId: "design-1", projectId: "project-1", subjectRevision: 1, reviewCycleId: "cycle-1" });
    expect(comment.commentId).toBe("meeting-message:message-1");
    expect(comment.authorPrincipalId).toBe("professor.a");
    expect(comment.reviewCycleId).toBe("cycle-1");
    expect(comment.body).toContain("retry boundary");
  });
});
