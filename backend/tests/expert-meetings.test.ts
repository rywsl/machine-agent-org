import { describe, expect, test } from "bun:test";
import {
  addExpertMeetingParticipant,
  appendExpertMeetingMessage,
  archiveExpertMeeting,
  authorizeSuspendToTodo,
  beginExpertDeliberation,
  createExpertMeeting,
  createProfessorStateFork,
  decideExpertMeeting,
  isImmutableProfessorFork,
  requestExpertDecision,
  startExpertMeeting,
} from "../src/expert-meetings";

const fork = (professorId: string, at = "2026-01-01T00:00:00.000Z") => createProfessorStateFork({
  professorId,
  promptDigest: "sha256:" + "1".repeat(64),
  skillDigests: ["sha256:" + "2".repeat(64)],
  blockedSkillIds: ["old-skill"],
  memoryDigest: "sha256:" + "3".repeat(64),
  effort: "xhigh",
  permissionDigest: "sha256:" + "4".repeat(64),
  repositoryRevisions: { repo: "sha256:" + "5".repeat(64) },
  artifactRefs: ["artifact:design"],
  createdAt: at,
});

const meeting = () => createExpertMeeting({
  id: "meeting-1",
  projectId: "project-1",
  workItemId: "work-item-1",
  topic: "Review the architecture proposal",
  proposerProfessorId: "professor-architect",
  proposerFork: fork("professor-architect"),
  budget: { turns: 12, tokens: 100_000 },
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("Professor state forks", () => {
  test("freeze the proposer state and expose a stable digest", () => {
    const snapshot = fork("professor-architect");
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(isImmutableProfessorFork(snapshot)).toBe(true);
    expect(snapshot.immutableDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(() => ((snapshot as any).effort = "low")).toThrow();
  });

  test("reject a fork whose professor does not match the proposer", () => {
    expect(() => createExpertMeeting({
      id: "meeting-mismatch",
      topic: "Mismatch",
      proposerProfessorId: "professor-a",
      proposerFork: fork("professor-b"),
      createdAt: "2026-01-01T00:00:00.000Z",
    })).toThrow("EXPERT_MEETING_PROPOSER_FORK_MISMATCH");
  });
});

describe("expert meeting lifecycle", () => {
  test("keeps participant forks immutable and records each message against its fork", () => {
    let current = meeting();
    current = addExpertMeetingParticipant(current, {
      professorId: "professor-security",
      role: "security",
      fork: fork("professor-security"),
      joinedAt: "2026-01-01T00:01:00.000Z",
    });
    current = startExpertMeeting(current, "2026-01-01T00:02:00.000Z");
    current = appendExpertMeetingMessage(current, {
      id: "message-1",
      authorProfessorId: "professor-security",
      body: "The proposal needs a rollback invariant.",
      evidenceRefs: ["artifact:review"],
      createdAt: "2026-01-01T00:03:00.000Z",
    });
    expect(current.participants).toHaveLength(2);
    expect(current.messages[0]).toMatchObject({ authorProfessorId: "professor-security", forkId: current.participants[1]!.fork.id });
    expect(Object.isFrozen(current.participants[1]!.fork)).toBe(true);
  });

  test("requires a decision sequence before approval", () => {
    let current = startExpertMeeting(meeting(), "2026-01-01T00:01:00.000Z");
    current = beginExpertDeliberation(current, "2026-01-01T00:02:00.000Z");
    current = requestExpertDecision(current, "2026-01-01T00:03:00.000Z");
    current = decideExpertMeeting(current, {
      outcome: "approve",
      decidedBy: "professor-architect",
      rationale: "The rollback invariant is now covered.",
      evidenceRefs: ["artifact:proof"],
      approvedWorkItemId: "work-item-1",
      createdAt: "2026-01-01T00:04:00.000Z",
    });
    expect(current.status).toBe("approved");
    expect(current.decision?.outcome).toBe("approve");
  });

  test("rejects duplicate participants and messages after their first write", () => {
    let current = addExpertMeetingParticipant(meeting(), {
      professorId: "professor-security", fork: fork("professor-security"), joinedAt: "2026-01-01T00:01:00.000Z",
    });
    expect(() => addExpertMeetingParticipant(current, {
      professorId: "professor-security", fork: fork("professor-security"), joinedAt: "2026-01-01T00:02:00.000Z",
    })).toThrow("EXPERT_MEETING_PARTICIPANT_DUPLICATE");
    current = startExpertMeeting(current, "2026-01-01T00:03:00.000Z");
    current = appendExpertMeetingMessage(current, {
      id: "message-1", authorProfessorId: "professor-security", body: "one", createdAt: "2026-01-01T00:04:00.000Z",
    });
    expect(() => appendExpertMeetingMessage(current, {
      id: "message-1", authorProfessorId: "professor-security", body: "duplicate", createdAt: "2026-01-01T00:05:00.000Z",
    })).toThrow("EXPERT_MEETING_MESSAGE_DUPLICATE");
  });

  test("archives only after a terminal decision", () => {
    let current = startExpertMeeting(meeting(), "2026-01-01T00:01:00.000Z");
    expect(() => archiveExpertMeeting(current, "2026-01-01T00:02:00.000Z")).toThrow("EXPERT_MEETING_TRANSITION_INVALID:active:archived");
    current = beginExpertDeliberation(current, "2026-01-01T00:02:00.000Z");
    current = requestExpertDecision(current, "2026-01-01T00:03:00.000Z");
    current = decideExpertMeeting(current, {
      outcome: "reject", decidedBy: "professor-architect", rationale: "Insufficient evidence.", createdAt: "2026-01-01T00:04:00.000Z",
    });
    expect(archiveExpertMeeting(current, "2026-01-01T00:05:00.000Z").status).toBe("archived");
  });
});

describe("suspend to todo authorization", () => {
  test("only an approved meeting can authorize the work-item transition", () => {
    let current = startExpertMeeting(meeting(), "2026-01-01T00:01:00.000Z");
    current = beginExpertDeliberation(current, "2026-01-01T00:02:00.000Z");
    current = requestExpertDecision(current, "2026-01-01T00:03:00.000Z");
    current = decideExpertMeeting(current, {
      outcome: "approve", decidedBy: "professor-architect", rationale: "Approved.", approvedWorkItemId: "work-item-1", createdAt: "2026-01-01T00:04:00.000Z",
    });
    const authorization = authorizeSuspendToTodo(current, { workItemId: "work-item-1", currentStatus: "suspend", changedAt: "2026-01-01T00:05:00.000Z" });
    expect(authorization).toMatchObject({ previousStatus: "suspend", nextStatus: "todo", approvedBy: "professor-architect" });
    expect(() => authorizeSuspendToTodo(current, { workItemId: "work-item-1", currentStatus: "todo", changedAt: "2026-01-01T00:06:00.000Z" })).toThrow("EXPERT_MEETING_SUSPEND_REQUIRED");
  });

  test("does not authorize a different work item or an unapproved meeting", () => {
    expect(() => authorizeSuspendToTodo(meeting(), { workItemId: "work-item-1", currentStatus: "suspend", changedAt: "2026-01-01T00:01:00.000Z" })).toThrow("EXPERT_MEETING_APPROVAL_REQUIRED");
    let current = startExpertMeeting(meeting(), "2026-01-01T00:01:00.000Z");
    current = beginExpertDeliberation(current, "2026-01-01T00:02:00.000Z");
    current = requestExpertDecision(current, "2026-01-01T00:03:00.000Z");
    current = decideExpertMeeting(current, {
      outcome: "approve", decidedBy: "professor-architect", rationale: "Approved.", approvedWorkItemId: "work-item-1", createdAt: "2026-01-01T00:04:00.000Z",
    });
    expect(() => authorizeSuspendToTodo(current, { workItemId: "other", currentStatus: "suspend", changedAt: "2026-01-01T00:05:00.000Z" })).toThrow("EXPERT_MEETING_WORK_ITEM_MISMATCH");
  });
});
