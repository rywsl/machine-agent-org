import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { handleUnifiedReviewHttp } from "../src/unified-review-http";

const open = () => { const store = new SqliteStore(":memory:", ":memory:"); return professorDevelopmentRepository(store.db); };
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost/api/v1${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const principal = { role: "professor", principalId: "professor.backend", principalKind: "professor" };

describe("Unified comments and reviews HTTP", () => {
  test("creates replies and edits as immutable comment revisions", async () => {
    const repository = open();
    const options = { repository, principal, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fixed" };
    const created = await handleUnifiedReviewHttp(req("POST", "/review/subjects/task/task-1/comments", { projectId: "project-1", subjectRevision: 1, body: "Please update this" }), "/api/v1/review/subjects/task/task-1/comments", principal, repository, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1", options);
    expect(created?.status).toBe(201);
    const comment = await created!.json() as { comment: { commentId: string } };
    const reply = await handleUnifiedReviewHttp(req("POST", `/review/comments/${comment.comment.commentId}/replies`, { projectId: "project-1", subjectType: "task", subjectId: "task-1", subjectRevision: 1, body: "I will fix it" }), "/api/v1/review/comments/${comment.comment.commentId}/replies", principal, repository, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1", options);
    expect(reply?.status).toBe(201);
    const edited = await handleUnifiedReviewHttp(req("PATCH", `/review/comments/${comment.comment.commentId}`, { expectedRevision: 1, body: "Please update this urgently" }), `/api/v1/review/comments/${comment.comment.commentId}`, principal, repository, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1", options);
    expect(edited?.status).toBe(200);
    expect((await repository.list("review_comment_revisions", "comment_id=?", [comment.comment.commentId])).length).toBe(2);
  });

  test("creates review cycle, deduplicates review, creates rework and human blocker after three valid failures", async () => {
    const repository = open();
    const options = { repository, principal, now: () => "2027-01-01T00:00:00.000Z", uuid: (() => { let i = 0; return () => `id-${++i}`; })() };
    const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const create = (path: string, body: unknown, method = "POST") => handleUnifiedReviewHttp(req(method, path, body), `/api/v1${path}`, principal, repository, respond, "/api/v1", options);
    const c = await create("/review/subjects/task/task-1/comments", { projectId: "project-1", subjectRevision: 1, body: "Fix assertion" });
    const commentId = ((await c!.json()) as { comment: { commentId: string } }).comment.commentId;
    const cycleResponse = await create("/review/cycles", { subjectType: "task", subjectId: "task-1", projectId: "project-1", subjectRevision: 1, criteriaDigest: "criteria:1", reviewerForkDigest: "fork:1", publisherPrincipalId: "professor.backend", publisherKind: "professor", publisherForkDigest: "publisher:1", runSnapshotDigest: "run:1" });
    expect(cycleResponse?.status).toBe(201);
    const cycleId = ((await cycleResponse!.json()) as { cycle: { reviewCycleId: string } }).cycle.reviewCycleId;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const currentCycle = await repository.get("review_cycles", cycleId);
      const fork = `fork:${attempt + 1}`;
      if (currentCycle) await repository.saveReviewCycle({ ...currentCycle, payload: { ...(currentCycle.payload as Record<string, unknown>), reviewerForkDigest: fork } });
      const result = await create(`/review/cycles/${cycleId}/submit`, { decision: "changes_requested", recommendationCommentIds: [commentId], reviewerForkDigest: fork, criteriaDigest: "criteria:1", requestId: `review-${attempt}` });
      expect(result?.status).toBe(201);
      if (attempt === 0) {
        const duplicate = await create(`/review/cycles/${cycleId}/submit`, { decision: "changes_requested", recommendationCommentIds: [commentId], reviewerForkDigest: "fork:1", criteriaDigest: "criteria:1", requestId: "review-duplicate" });
        expect(duplicate?.status).toBe(200);
      }
    }
    const blockers = await repository.list("human_review_blockers", "review_cycle_id=?", [cycleId]);
    expect(blockers.length).toBe(1);
    const foreman = { role: "foreman", principalId: "foreman-1", principalKind: "foreman" };
    const takeover = await handleUnifiedReviewHttp(req("POST", `/review/blockers/${blockers[0]!.id}/takeover`, { reason: "Need human decision" }), `/api/v1/review/blockers/${blockers[0]!.id}/takeover`, foreman, repository, respond, "/api/v1", options);
    expect(takeover?.status).toBe(200);
    const history = await create(`/review/subjects/task/task-1/history`, undefined, "GET");
    expect(history?.status).toBe(200);
    expect(((await history!.json()) as { reviews: unknown[] }).reviews.length).toBe(3);
  });

  test("Professor project scope blocks comments for another project", async () => {
    const repository = open();
    const scopedPrincipal = { ...principal, scoped: true, projects: new Set(["project-a"]) };
    const response = await handleUnifiedReviewHttp(req("POST", "/review/subjects/task/task-1/comments", { projectId: "project-b", subjectRevision: 1, body: "x" }), "/api/v1/review/subjects/task/task-1/comments", scopedPrincipal, repository, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1");
    expect(response?.status).toBe(403);
  });
});
