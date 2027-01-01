import { describe, expect, test } from "bun:test";
import {
  applyReviewOutcome, createHumanReviewBlocker, createNextReviewCycle, createReviewComment, createReviewCycle,
  createReviewRecord, createReworkTask, editReviewComment, takeOverHumanReview, type ReviewPrincipal,
} from "../src/unified-review";

const publisher: ReviewPrincipal = { principalId: "professor.backend_developer", principalKind: "professor" };
const reviewer: ReviewPrincipal = { principalId: "professor.qa_verification", principalKind: "professor" };
const cycle = () => createReviewCycle({ subjectType: "task", subjectId: "task-1", projectId: "project-1", subjectRevision: 3, publisher, publisherForkDigest: "fork:pub", runSnapshotDigest: "snapshot:1", criteriaDigest: "criteria:1", reviewerForkDigest: "fork:review", createdAt: "2027-01-01T00:00:00.000Z" });

test("review rework policy creates a publisher-bound rework task", () => {
  const current = cycle();
  const comment = createReviewComment({ subjectType: "task", subjectId: "task-1", projectId: "project-1", author: reviewer, reviewCycleId: current.reviewCycleId, subjectRevision: 3, body: "Add regression coverage", createdAt: "2027-01-01T00:00:01.000Z" });
  const review = createReviewRecord({ cycle: current, reviewer, reviewerForkDigest: "fork:review", criteriaDigest: "criteria:1", decision: "changes_requested", recommendationCommentIds: [comment.commentId], createdAt: "2027-01-01T00:00:02.000Z" });
  const result = applyReviewOutcome(current, review, [], [comment], "2027-01-01T00:00:03.000Z");
  expect(result.cycle.validFailureCount).toBe(1);
  expect(result.reworkTask).toMatchObject({ subjectRevision: 3, assignedPrincipalId: publisher.principalId, publisherForkDigest: "fork:pub", runSnapshotDigest: "snapshot:1", recommendationCommentIds: [comment.commentId] });
});

test("operational review failures do not consume the failure budget", () => {
  const current = cycle();
  const review = createReviewRecord({ cycle: current, reviewer, reviewerForkDigest: "fork:review", criteriaDigest: "criteria:1", decision: "needs_reconcile", operationalFailure: true, createdAt: "2027-01-01T00:00:02.000Z" });
  const result = applyReviewOutcome(current, review);
  expect(result.cycle.validFailureCount).toBe(0);
  expect(result.cycle.attempt).toBe(0);
  expect(result.reworkTask).toBeUndefined();
});

test("three valid failures stop automation and create a human blocker", () => {
  let current = cycle();
  const reviews = [] as any[];
  const comments = [] as any[];
  for (let i = 0; i < 3; i += 1) {
    const comment = createReviewComment({ subjectType: "task", subjectId: "task-1", projectId: "project-1", author: reviewer, reviewCycleId: current.reviewCycleId, subjectRevision: 3, body: `Fix ${i}`, createdAt: `2027-01-01T00:00:0${i + 1}.000Z` });
    const review = createReviewRecord({ cycle: current, reviewer, reviewerForkDigest: "fork:review", criteriaDigest: "criteria:1", decision: "rejected", recommendationCommentIds: [comment.commentId], createdAt: `2027-01-01T00:00:1${i}.000Z` });
    const result = applyReviewOutcome(current, review, reviews, [...comments, comment], `2027-01-01T00:00:2${i}.000Z`);
    reviews.push(review); comments.push(comment); current = result.cycle;
    if (i === 2) expect(result.humanReviewBlocker).toMatchObject({ state: "pending", reviewIds: reviews.map(item => item.reviewId), commentIds: comments.map(item => item.commentId) });
  }
  expect(current.status).toBe("human_review_required");
  expect(current.validFailureCount).toBe(3);
});

test("new review cycle requires a newer subject revision and preserves history", () => {
  const previous = cycle();
  expect(() => createNextReviewCycle(previous, { subjectRevision: 3, publisherForkDigest: "fork:new", runSnapshotDigest: "snapshot:2", criteriaDigest: "criteria:2", reviewerForkDigest: "fork:review-2" })).toThrow("REVIEW_NEW_REVISION_REQUIRED");
  const next = createNextReviewCycle(previous, { subjectRevision: 4, publisherForkDigest: "fork:new", runSnapshotDigest: "snapshot:2", criteriaDigest: "criteria:2", reviewerForkDigest: "fork:review-2" });
  expect(next.previousCycleId).toBe(previous.reviewCycleId);
  expect(next.subjectRevision).toBe(4);
  expect(next.validFailureCount).toBe(0);
});

test("comment edits preserve revision history and human takeover records principal", () => {
  const current = cycle();
  const original = createReviewComment({ subjectType: "task", subjectId: "task-1", projectId: "project-1", author: reviewer, reviewCycleId: current.reviewCycleId, subjectRevision: 3, body: "Original" });
  const edited = editReviewComment(original, { editor: reviewer, body: "Updated", updatedAt: "2027-01-01T00:01:00.000Z" });
  expect(edited.revision).toBe(2);
  expect(edited.previousCommentId).toBe(`${original.commentId}:r1`);
  expect(edited.updatedAt).toBe("2027-01-01T00:01:00.000Z");
  const blocker = createHumanReviewBlocker({ cycle: { ...current, validFailureCount: 3 }, reviews: [], comments: [edited] });
  const taken = takeOverHumanReview(blocker, { principalId: "user:1", principalKind: "human" });
  expect(taken.userPrincipalId).toBe("user:1");
});

test("recommendation comments must belong to the reviewed subject revision", () => {
  const current = cycle();
  const foreign = createReviewComment({ subjectType: "task", subjectId: "other-task", projectId: current.projectId, subjectRevision: current.subjectRevision, author: reviewer, body: "Foreign recommendation" });
  const review = createReviewRecord({ cycle: current, reviewer, reviewerForkDigest: "fork:review", criteriaDigest: "criteria:1", decision: "changes_requested", recommendationCommentIds: [foreign.commentId] });
  expect(() => applyReviewOutcome(current, review, [], [foreign])).toThrow("REVIEW_RECOMMENDATION_SCOPE_MISMATCH");
});
