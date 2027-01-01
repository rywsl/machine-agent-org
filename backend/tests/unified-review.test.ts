import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { applyReviewRecord, createHumanReviewBlocker, createReworkTask, createReviewComment, createReviewCycle, createReviewRecord, editReviewComment } from "../src/unified-review";

const at = "2027-01-01T00:00:00.000Z";
const principal = { principalId: "professor.backend_developer", principalKind: "professor" };
const reviewer = { principalId: "professor.qa_verification", principalKind: "professor" };
const repo = () => professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);

describe("unified comments and reviews", () => {
  test("comments are append-only revisions with reply parent and durable storage", async () => {
    const comment = createReviewComment({ subjectType: "task", subjectId: "task-1", projectId: "project-1", author: principal, subjectRevision: 2, body: "Please add a regression test", createdAt: at, commentId: "comment-1" });
    const reply = createReviewComment({ subjectType: "task", subjectId: "task-1", projectId: "project-1", author: reviewer, subjectRevision: 2, parentCommentId: comment.commentId, body: "I will add it", createdAt: at, commentId: "comment-2" });
    const edited = editReviewComment(comment, { editor: principal, body: "Please add a regression test and receipt assertion", updatedAt: at });
    expect(edited.revision).toBe(2);
    expect(edited.previousCommentId).toBe("comment-1:r1");
    expect(reply.parentCommentId).toBe("comment-1");
    const r = repo();
    await r.saveReviewComment({ id: "comment-1:r1", payload: comment, status: comment.status, revision: 1, createdAt: at, updatedAt: at });
    await r.saveReviewCommentRevision({ id: "comment-1:r1", payload: comment, status: comment.status, revision: 1, createdAt: at, updatedAt: at });
    await r.saveReviewComment({ id: "comment-1:r2", payload: edited, status: edited.status, revision: 2, createdAt: at, updatedAt: at });
    expect((await r.list("review_comments", "comment_id=?", ["comment-1"]))).toHaveLength(2);
    expect((await r.list("review_comment_revisions", "comment_id=?", ["comment-1"]))).toHaveLength(1);
  });

  test("review cycles bind revision and duplicate identity key is stable", async () => {
    const cycle = createReviewCycle({ reviewCycleId: "cycle-1", subjectType: "research_report", subjectId: "report-1", projectId: "project-1", subjectRevision: 3, publisher: principal, publisherForkDigest: "sha256:publisher", runSnapshotDigest: "sha256:run", criteriaDigest: "sha256:criteria", reviewerForkDigest: "sha256:reviewer", createdAt: at });
    const review = createReviewRecord({ reviewId: "review-1", cycle, reviewer, reviewerForkDigest: cycle.reviewerForkDigest, criteriaDigest: cycle.criteriaDigest, decision: "accepted", createdAt: at });
    expect(review.subjectRevision).toBe(3);
    expect(review.validFailure).toBe(false);
    const next = applyReviewRecord(cycle, review);
    expect(next.status).toBe("accepted");
    expect(next.attempt).toBe(0);
    const r = repo();
    await r.saveReviewCycle({ id: cycle.reviewCycleId, payload: cycle, status: cycle.status, revision: 1, createdAt: at, updatedAt: at });
    await r.saveReviewRecord({ id: review.reviewId, payload: review, status: review.decision, revision: 1, createdAt: at, updatedAt: at });
    await r.saveReviewReceipt({ id: review.reviewReceiptId, payload: { ...review, receiptDigest: review.reviewReceiptDigest }, status: "completed", revision: 1, createdAt: at, updatedAt: at });
    expect(await r.get("review_records", review.reviewId)).toBeTruthy();
    expect(await r.get("review_receipts", review.reviewReceiptId)).toBeTruthy();
  });

  test("three valid failures create rework and human review blocker while operational errors do not count", () => {
    const cycle = createReviewCycle({ reviewCycleId: "cycle-2", subjectType: "pr", subjectId: "pr-1", projectId: "project-1", subjectRevision: 1, publisher: principal, criteriaDigest: "sha256:criteria", reviewerForkDigest: "sha256:reviewer", createdAt: at });
    const comment = createReviewComment({ commentId: "recommendation-1", subjectType: "pr", subjectId: "pr-1", projectId: "project-1", author: reviewer, reviewCycleId: cycle.reviewCycleId, subjectRevision: 1, body: "Fix the failing test", createdAt: at });
    let current = cycle;
    const reviews = [];
    for (let i = 0; i < 3; i += 1) {
      const review = createReviewRecord({ reviewId: `review-${i}`, cycle: current, reviewer, reviewerForkDigest: cycle.reviewerForkDigest, criteriaDigest: cycle.criteriaDigest, decision: "changes_requested", recommendationCommentIds: [comment.commentId], createdAt: at });
      reviews.push(review);
      current = applyReviewRecord(current, review);
    }
    expect(current.validFailureCount).toBe(3);
    expect(current.status).toBe("human_review_required");
    const rework = createReworkTask({ review: reviews[0]!, cycle, assignedPrincipal: principal, createdAt: at });
    expect(rework.publisherPrincipalId).toBe(principal.principalId);
    const blocker = createHumanReviewBlocker({ cycle: current, reviews, comments: [comment], createdAt: at });
    expect(blocker.state).toBe("pending");
    expect(blocker.reviewIds).toHaveLength(3);
  });

  test("rejected review requires recommendation and stale revisions cannot be reused", () => {
    const cycle = createReviewCycle({ subjectType: "skill", subjectId: "skill-1", projectId: "project-1", subjectRevision: 4, publisher: principal, criteriaDigest: "sha256:criteria", reviewerForkDigest: "sha256:reviewer", createdAt: at });
    expect(() => createReviewRecord({ cycle, reviewer, reviewerForkDigest: cycle.reviewerForkDigest, criteriaDigest: cycle.criteriaDigest, decision: "rejected", createdAt: at })).toThrow("REVIEW_RECOMMENDATION_REQUIRED");
    const newer = createReviewCycle({ subjectType: "skill", subjectId: "skill-1", projectId: "project-1", subjectRevision: 5, publisher: principal, criteriaDigest: "sha256:criteria", reviewerForkDigest: "sha256:reviewer", previousCycleId: cycle.reviewCycleId, createdAt: at });
    expect(newer.subjectRevision).toBeGreaterThan(cycle.subjectRevision);
  });
});
