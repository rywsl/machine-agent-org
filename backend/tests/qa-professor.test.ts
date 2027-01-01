import { describe, expect, test } from "bun:test";
import {
  answerQaQuestion,
  createQaForkSnapshot,
  createQaQuestion,
  createQaReviewerSnapshot,
  createQaTaskPublication,
  evaluateQaAcceptance,
  qaAcceptanceReceipt,
  transitionQaAcceptance,
} from "../src/qa-professor";

const fork = (actorId: string, actorKind: "professor" | "user" = "professor", forkId = `${actorId}:fork`) => createQaForkSnapshot({
  forkId,
  actorId,
  actorKind,
  promptDigest: `prompt:${actorId}`,
  skillsDigest: `skills:${actorId}`,
  permissionDigest: `permissions:${actorId}`,
  effort: "high",
  subagentsEnabled: true,
  createdAt: "2027-01-01T00:00:00.000Z",
});

const publication = () => createQaTaskPublication({
  taskId: "task-1",
  projectId: "project-1",
  publisherId: "professor.backend-developer",
  publisherFork: fork("professor.backend-developer"),
  workItemRevision: "work:7",
  repositoryRevision: "repo:3",
  environmentRevision: "env:2",
  descriptionDigest: "description:1",
  acceptanceCriteriaDigest: "criteria:1",
  attachmentsDigest: "attachments:1",
  createdAt: "2027-01-01T00:00:00.000Z",
});

const reviewer = () => createQaReviewerSnapshot({
  reviewerId: "professor.chief-architect",
  reviewerFork: fork("professor.chief-architect", "professor", "reviewer:fork"),
  taskId: "task-1",
  projectId: "project-1",
  repositoryId: "repo-1",
  prId: "pr-1",
  branch: "feature/qa",
  headCommit: "commit:9",
  diffDigest: "diff:9",
  workItemRevision: "work:7",
  testResultsDigest: "tests:8",
  artifactDigest: "artifact:8",
  createdAt: "2027-01-01T00:01:00.000Z",
});

const baseAcceptance = (overrides: Record<string, unknown> = {}) => ({
  id: "acceptance-1",
  taskId: "task-1",
  projectId: "project-1",
  qaProfessorId: "professor.qa_verification",
  codingProfessorId: "professor.backend-developer",
  publication: publication(),
  reviewer: reviewer(),
  qaRunSnapshotDigest: "snapshot:qa:1",
  currentWorkItemRevision: "work:7",
  currentHeadCommit: "commit:9",
  currentDiffDigest: "diff:9",
  currentAcceptanceCriteriaDigest: "criteria:1",
  testRunReceiptId: "receipt:test:1",
  reviewReceiptId: "receipt:review:1",
  verificationReceiptId: "receipt:verification:1",
  questions: [],
  createdAt: "2027-01-01T00:02:00.000Z",
  ...overrides,
});

describe("QA Professor acceptance contracts", () => {
  test("freezes publisher and reviewer fork digests and rejects tampering", () => {
    const published = publication();
    const review = reviewer();
    expect(published.publisherFork.forkDigest).toMatch(/^sha256:/);
    expect(review.reviewerFork.forkDigest).toMatch(/^sha256:/);
    expect(() => createQaForkSnapshot({ ...published.publisherFork, forkDigest: "sha256:tampered" })).toThrow("QA_FORK_DIGEST_MISMATCH");
    expect(() => createQaTaskPublication({ ...published, publisherId: "professor.other" })).toThrow("QA_PUBLISHER_FORK_MISMATCH");
    expect(() => createQaReviewerSnapshot({ ...review, reviewerId: "professor.other" })).toThrow("QA_REVIEWER_FORK_MISMATCH");
  });

  test("blocking questions require the target fork and prevent acceptance until answered", () => {
    const question = createQaQuestion({
      questionId: "question-1", taskId: "task-1", projectId: "project-1", prId: "pr-1",
      askedBy: "professor.qa_verification", targetKind: "code_author", targetId: "professor.backend-developer",
      targetForkId: "professor.backend-developer:fork", targetForkDigest: publication().publisherFork.forkDigest,
      question: "Which compatibility behavior is required?", contextDigest: "context:1", blocking: true,
      createdAt: "2027-01-01T00:02:00.000Z",
    });
    const pending = evaluateQaAcceptance(baseAcceptance({ questions: [question] }) as any);
    expect(pending.status).toBe("needs_clarification");
    expect(() => answerQaQuestion(question, { answer: "answer", answerReceiptId: "receipt:answer", answeredAt: "2027-01-01T00:03:00.000Z", targetForkDigest: "sha256:wrong" })).toThrow("QA_QUESTION_FORK_MISMATCH");
    const answered = answerQaQuestion(question, { answer: "Use the documented compatibility mode.", answerReceiptId: "receipt:answer", answeredAt: "2027-01-01T00:03:00.000Z", targetForkDigest: question.targetForkDigest });
    expect(answered.status).toBe("answered");
    expect(evaluateQaAcceptance(baseAcceptance({ questions: [answered] }) as any).status).toBe("accepted");
  });

  test("missing evidence and revision drift never become accepted", () => {
    expect(evaluateQaAcceptance(baseAcceptance({ testRunReceiptId: undefined }) as any).status).toBe("testing");
    expect(() => evaluateQaAcceptance(baseAcceptance({ currentHeadCommit: "commit:10" }) as any)).toThrow("QA_STALE_PR");
    expect(() => evaluateQaAcceptance(baseAcceptance({ currentWorkItemRevision: "work:8" }) as any)).toThrow("QA_STALE_WORK_ITEM");
    expect(() => evaluateQaAcceptance(baseAcceptance({ currentAcceptanceCriteriaDigest: "criteria:2" }) as any)).toThrow("QA_STALE_ACCEPTANCE_CRITERIA");
  });

  test("the coding Professor cannot self-accept and accepted receipts retain all evidence links", () => {
    expect(() => evaluateQaAcceptance(baseAcceptance({ qaProfessorId: "professor.backend-developer" }) as any)).toThrow("QA_SELF_ACCEPT_FORBIDDEN");
    const accepted = evaluateQaAcceptance(baseAcceptance() as any);
    expect(accepted.status).toBe("accepted");
    expect(accepted.resultDigest).toMatch(/^sha256:/);
    expect(qaAcceptanceReceipt(accepted)).toMatchObject({
      kind: "qa.verification", status: "accepted", taskId: "task-1", projectId: "project-1",
      publisherForkDigest: publication().publisherFork.forkDigest,
      reviewerForkDigest: reviewer().reviewerFork.forkDigest,
      qaRunSnapshotDigest: "snapshot:qa:1", headCommit: "commit:9", diffDigest: "diff:9",
      testRunReceiptId: "receipt:test:1",
    });
  });

  test("acceptance state machine only permits safe transitions", () => {
    expect(transitionQaAcceptance("pending", "preparing")).toBe("preparing");
    expect(transitionQaAcceptance("testing", "failed")).toBe("failed");
    expect(transitionQaAcceptance("failed", "changes_requested")).toBe("changes_requested");
    expect(transitionQaAcceptance("ready_for_review", "accepted")).toBe("accepted");
    expect(() => transitionQaAcceptance("pending", "accepted")).toThrow("QA_ACCEPTANCE_TRANSITION_INVALID");
    expect(() => transitionQaAcceptance("accepted", "preparing")).toThrow("QA_ACCEPTANCE_TRANSITION_INVALID");
  });
});
