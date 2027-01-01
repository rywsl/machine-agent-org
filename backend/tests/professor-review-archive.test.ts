import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { professorDevelopmentRepository, type PersistedEntity } from "../src/professor-development-store";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";

const entity = (id: string, payload: Record<string, unknown>, status = "active"): PersistedEntity => ({
  id,
  status,
  revision: 1,
  payload,
  createdAt: "2027-01-01T00:00:00.000Z",
  updatedAt: "2027-01-01T00:00:00.000Z",
});

test("Professor review archive preserves comments, history, rework, blockers and receipts across project remap", async () => {
  const source = new SqliteStore(":memory:", ":memory:");
  const target = new SqliteStore(":memory:", ":memory:");
  const sourceRepo = professorDevelopmentRepository(source.db);
  const targetRepo = professorDevelopmentRepository(target.db);
  const projectId = "review-project-source";
  await sourceRepo.saveReviewComment(entity("comment-1", {
    commentId: "comment-1", subjectType: "task", subjectId: "task-1", projectId,
    authorPrincipalId: "principal:user-1", authorKind: "human", subjectRevision: 2,
    body: "Please update the validation", bodyDigest: "sha256:comment", reviewCycleId: "cycle-1", revision: 1,
  }));
  await sourceRepo.saveReviewCommentRevision(entity("comment-1:r1", {
    commentId: "comment-1", revision: 1, subjectType: "task", subjectId: "task-1", projectId,
    bodyDigest: "sha256:comment", body: "Please update the validation",
  }));
  await sourceRepo.saveReviewCycle(entity("cycle-1", {
    reviewCycleId: "cycle-1", subjectType: "task", subjectId: "task-1", projectId,
    subjectRevision: 2, reviewerForkDigest: "sha256:fork", criteriaDigest: "sha256:criteria",
    status: "changes_requested", attempt: 1, validFailureCount: 1,
  }));
  await sourceRepo.saveReviewRecord(entity("review-1", {
    reviewId: "review-1", reviewCycleId: "cycle-1", subjectType: "task", subjectId: "task-1", projectId,
    subjectRevision: 2, reviewerPrincipalId: "professor.qa_verification", reviewerForkDigest: "sha256:fork",
    criteriaDigest: "sha256:criteria", decision: "changes_requested", attempt: 1,
    recommendationCommentIds: ["comment-1"], reviewReceiptId: "review-receipt-1", reviewReceiptDigest: "sha256:receipt",
    validFailure: true,
  }));
  await sourceRepo.saveReviewReworkTask(entity("rework-1", {
    reworkTaskId: "rework-1", projectId, subjectType: "task", subjectId: "task-1", subjectRevision: 2,
    reviewId: "review-1", reviewCycleId: "cycle-1", recommendationCommentIds: ["comment-1"],
    publisherPrincipalId: "professor.backend_developer", assignedPrincipalId: "professor.backend_developer", status: "assigned", attempt: 1,
    runSnapshotDigest: "sha256:run",
  }));
  await sourceRepo.saveHumanReviewBlocker(entity("blocker-1", {
    blockerId: "blocker-1", projectId, subjectType: "task", subjectId: "task-1", reviewCycleId: "cycle-1",
    reviewIds: ["review-1"], commentIds: ["comment-1"], state: "pending", reason: "needs human review",
  }));
  await sourceRepo.saveReviewReceipt(entity("review-receipt-1", {
    reviewReceiptId: "review-receipt-1", projectId, subjectType: "task", subjectId: "task-1", reviewCycleId: "cycle-1",
    reviewId: "review-1", status: "completed", receiptDigest: "sha256:receipt",
  }));
  await sourceRepo.saveHumanLockActionRequest(entity("human-action-1", {
    actionRequestId: "human-action-1", lockId: "lock-1", projectId, subjectType: "task", subjectId: "task-1", subjectRevision: 2,
    reviewCycleId: "cycle-1", action: "qa_review_requested", requestedByPrincipalId: "user:1", requestedByPrincipalKind: "human",
    targetKind: "professor", targetId: "professor.qa_verification", status: "pending", receiptId: "human-receipt-1", digest: "sha256:human-action",
  }));

  const archive = captureProfessorDevelopmentArchiveSync(source.db, [projectId], "2027-01-01T00:00:00.000Z");
  expect(archive).toBeDefined();
  expect(archive!.rows.map(row => row.table)).toEqual(expect.arrayContaining([
    "review_comments", "review_comment_revisions", "review_cycles", "review_records",
    "review_rework_tasks", "human_review_blockers", "review_receipts", "human_lock_action_requests",
  ]));
  expect(JSON.stringify(archive)).not.toContain("sha256:secret");

  const restored = restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([[projectId, "review-project-target"]]));
  expect(restored.restored).toBeGreaterThanOrEqual(8);
  for (const table of ["review_comments", "review_comment_revisions", "review_cycles", "review_records", "review_rework_tasks", "human_review_blockers", "review_receipts", "human_lock_action_requests"]) {
    expect((target.db.query<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count).toBe(1);
  }
  expect((target.db.query<{ project_id: string }>("SELECT project_id FROM review_comments WHERE id=?").get("comment-1"))?.project_id).toBe("review-project-target");
  expect((target.db.query<{ project_id: string }>("SELECT project_id FROM review_rework_tasks WHERE id=?").get("rework-1"))?.project_id).toBe("review-project-target");
  expect((await targetRepo.list("review_records", "project_id=?", ["review-project-target"])).length).toBe(1);
});

test("async Professor review archive preserves the same review closure across project remap", async () => {
  const sourceDb = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const targetDb = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const source = await AsyncBusinessStore.open(sourceDb);
  const target = await AsyncBusinessStore.open(targetDb);
  const projectId = "async-review-source";
  await source.professorDevelopment.saveReviewComment(entity("async-comment-1", {
    commentId: "async-comment-1", subjectType: "task", subjectId: "async-task-1", projectId,
    authorPrincipalId: "principal:user-1", authorKind: "human", subjectRevision: 2,
    body: "Please update the async validation", bodyDigest: "sha256:comment", reviewCycleId: "async-cycle-1", revision: 1,
  }));
  await source.professorDevelopment.saveReviewCommentRevision(entity("async-comment-1:r1", {
    commentId: "async-comment-1", revision: 1, subjectType: "task", subjectId: "async-task-1", projectId,
    bodyDigest: "sha256:comment", body: "Please update the async validation",
  }));
  await source.professorDevelopment.saveReviewCycle(entity("async-cycle-1", {
    reviewCycleId: "async-cycle-1", subjectType: "task", subjectId: "async-task-1", projectId,
    subjectRevision: 2, reviewerForkDigest: "sha256:fork", criteriaDigest: "sha256:criteria",
    status: "changes_requested", attempt: 1, validFailureCount: 1,
  }));
  await source.professorDevelopment.saveReviewRecord(entity("async-review-1", {
    reviewId: "async-review-1", reviewCycleId: "async-cycle-1", subjectType: "task", subjectId: "async-task-1", projectId,
    subjectRevision: 2, reviewerPrincipalId: "professor.qa_verification", reviewerForkDigest: "sha256:fork",
    criteriaDigest: "sha256:criteria", decision: "changes_requested", attempt: 1,
    recommendationCommentIds: ["async-comment-1"], reviewReceiptId: "async-review-receipt-1", validFailure: true,
  }));
  await source.professorDevelopment.saveReviewReworkTask(entity("async-rework-1", {
    reworkTaskId: "async-rework-1", projectId, subjectType: "task", subjectId: "async-task-1", subjectRevision: 2,
    reviewId: "async-review-1", reviewCycleId: "async-cycle-1", recommendationCommentIds: ["async-comment-1"],
    publisherPrincipalId: "professor.backend_developer", assignedPrincipalId: "professor.backend_developer", status: "assigned", attempt: 1,
  }));
  await source.professorDevelopment.saveHumanReviewBlocker(entity("async-blocker-1", {
    blockerId: "async-blocker-1", projectId, subjectType: "task", subjectId: "async-task-1", reviewCycleId: "async-cycle-1",
    reviewIds: ["async-review-1"], commentIds: ["async-comment-1"], state: "pending", reason: "needs human review",
  }));
  await source.professorDevelopment.saveReviewReceipt(entity("async-review-receipt-1", {
    reviewReceiptId: "async-review-receipt-1", projectId, subjectType: "task", subjectId: "async-task-1", reviewCycleId: "async-cycle-1",
    reviewId: "async-review-1", status: "completed", receiptDigest: "sha256:receipt",
  }));
  await source.professorDevelopment.saveHumanLockActionRequest(entity("async-human-action-1", {
    actionRequestId: "async-human-action-1", lockId: "async-lock-1", projectId, subjectType: "task", subjectId: "async-task-1", subjectRevision: 2,
    reviewCycleId: "async-cycle-1", action: "expert_review_requested", requestedByPrincipalId: "user:1", requestedByPrincipalKind: "human",
    targetKind: "expert_group", targetId: "professor-group.expert_review", status: "pending", receiptId: "async-human-receipt-1", digest: "sha256:async-human-action",
  }));

  const { captureProfessorDevelopmentArchive, restoreProfessorDevelopmentArchive } = await import("../src/professor-development-archive");
  const archive = await captureProfessorDevelopmentArchive(source.db, [projectId], "2027-01-01T00:00:00.000Z");
  expect(archive?.rows.map(row => row.table)).toEqual(expect.arrayContaining([
    "review_comments", "review_comment_revisions", "review_cycles", "review_records", "review_rework_tasks", "human_review_blockers", "review_receipts", "human_lock_action_requests",
  ]));
  const restored = await restoreProfessorDevelopmentArchive(target.db, archive, new Map([[projectId, "async-review-target"]]), "2027-01-02T00:00:00.000Z");
  expect(restored.restored).toBeGreaterThanOrEqual(8);
  expect((await target.professorDevelopment.list("review_comments", "project_id=?", ["async-review-target"]))).toHaveLength(1);
  expect((await target.professorDevelopment.list("review_records", "project_id=?", ["async-review-target"]))).toHaveLength(1);
  expect((await target.professorDevelopment.list("review_rework_tasks", "project_id=?", ["async-review-target"]))).toHaveLength(1);
  expect((await target.professorDevelopment.list("human_lock_action_requests", "project_id=?", ["async-review-target"]))).toHaveLength(1);
  await sourceDb.close();
  await targetDb.close();
});
