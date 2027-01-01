import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { handleUnifiedReviewHttp } from "../src/unified-review-http";
import { addExpertMeetingParticipant, beginExpertDeliberation, createExpertMeeting, createProfessorStateFork, decideExpertMeeting, requestExpertDecision, startExpertMeeting } from "../src/expert-meetings";
import { createReviewCycle } from "../src/unified-review";

const open = () => { const store = new SqliteStore(":memory:", ":memory:"); return professorDevelopmentRepository(store.db); };
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost/api/v1${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const principal = { role: "professor", principalId: "professor.backend", principalKind: "professor" };

describe("Unified comments and reviews HTTP", () => {
  test("expert meeting revision derives participant forks and decision receipt from host state and is idempotent", async () => {
    const repository = open();
    const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
    const makeFork = (professorId: string) => createProfessorStateFork({ professorId, promptDigest: digest("a"), skillDigests: [digest("b")], effort: "medium", permissionDigest: digest("c"), repositoryRevisions: { repo: digest("d") }, createdAt: "2027-01-01T00:00:00.000Z" }, `fork:${professorId}`);
    const first = makeFork("professor.a");
    let meeting = createExpertMeeting({ id: "meeting-http", projectId: "project-1", topic: "review", proposerProfessorId: "professor.a", proposerFork: first, createdAt: first.createdAt });
    meeting = addExpertMeetingParticipant(meeting, { professorId: "professor.b", fork: makeFork("professor.b"), joinedAt: first.createdAt });
    meeting = startExpertMeeting(meeting, first.createdAt);
    meeting = beginExpertDeliberation(meeting, first.createdAt);
    meeting = requestExpertDecision(meeting, first.createdAt);
    meeting = decideExpertMeeting(meeting, { outcome: "approve", decidedBy: "professor.a", rationale: "ok", createdAt: first.createdAt });
    await repository.saveExpertMeeting({ id: meeting.id, payload: meeting as unknown as Record<string, unknown>, status: meeting.status, revision: 1, createdAt: meeting.createdAt, updatedAt: meeting.updatedAt });
    await repository.saveExpertMeetingDecisionReceipt({ id: "meeting-decision:meeting-http:1", payload: { meetingId: meeting.id, receiptId: "meeting-decision:meeting-http:1", decisionDigest: digest("e"), receiptDigest: digest("f") }, status: "completed", revision: 1, createdAt: meeting.createdAt, updatedAt: meeting.updatedAt });
    const cycle = createReviewCycle({ reviewCycleId: "cycle-http", subjectType: "design_document", subjectId: "design-http", projectId: "project-1", subjectRevision: 1, publisher: { principalId: "professor.a", principalKind: "professor" }, publisherForkDigest: digest("1"), runSnapshotDigest: digest("2"), criteriaDigest: digest("3"), reviewerForkDigest: digest("4"), createdAt: meeting.createdAt });
    await repository.saveReviewCycle({ id: cycle.reviewCycleId, payload: cycle as unknown as Record<string, unknown>, status: cycle.status, revision: 1, createdAt: cycle.createdAt, updatedAt: cycle.createdAt });
    const principal = { role: "professor", principalId: "professor.a", professorId: "professor.a", principalKind: "agent" };
    const body = { previousCycleId: cycle.reviewCycleId, subjectType: "design_document", subjectId: "design-http", targetRevision: 2, patchDigest: digest("5"), artifactDigest: digest("6"), commentBody: "Applied", requestId: "expert-revision-1", participantForkDigests: [digest("forged")] };
    const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const firstResponse = await handleUnifiedReviewHttp(req("POST", "/review/expert-meetings/meeting-http/revise", body), "/api/v1/review/expert-meetings/meeting-http/revise", principal, repository, respond, "/api/v1", { uuid: () => "unused" });
    expect(firstResponse?.status).toBe(201);
    const secondResponse = await handleUnifiedReviewHttp(req("POST", "/review/expert-meetings/meeting-http/revise", body), "/api/v1/review/expert-meetings/meeting-http/revise", principal, repository, respond, "/api/v1", { uuid: () => "unused" });
    expect(secondResponse?.status).toBe(200);
    expect((await secondResponse!.json()).idempotent).toBe(true);
    expect((await repository.list("review_cycles", "subject_id=?", ["design-http"])).length).toBe(2);
  });

  test("creates replies and edits as immutable comment revisions", async () => {
    const repository = open();
    const options = { repository, principal, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fixed" };
    const created = await handleUnifiedReviewHttp(req("POST", "/review/subjects/task/task-1/comments", { projectId: "project-1", subjectRevision: 1, body: "Please update this" }), "/api/v1/review/subjects/task/task-1/comments", principal, repository, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1", options);
    expect(created?.status).toBe(201);
    const comment = await created!.json() as { comment: { commentId: string } };
    const reply = await handleUnifiedReviewHttp(req("POST", `/review/comments/${comment.comment.commentId}/replies`, { projectId: "project-1", subjectType: "task", subjectId: "task-1", subjectRevision: 1, body: "I will fix it" }), `/api/v1/review/comments/${comment.comment.commentId}/replies`, principal, repository, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1", options);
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

  test("review cycle ignores forged reviewer fork and criteria digests", async () => {
    const repository = open();
    const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const response = await handleUnifiedReviewHttp(req("POST", "/review/cycles", {
      subjectType: "task", subjectId: "task-forged", projectId: "project-1", subjectRevision: 1,
      reviewerForkDigest: "forged-reviewer-fork", criteriaDigest: "forged-criteria", reviewerPrincipalId: "professor.attacker",
    }), "/api/v1/review/cycles", principal, repository, respond, "/api/v1", { uuid: () => "forged-cycle" });
    expect(response?.status).toBe(201);
    const cycleResponse = await response!.json() as { cycle: { reviewCycleId: string; reviewerForkDigest: string; criteriaDigest: string } };
    const cycle = cycleResponse.cycle;
    expect(cycle.reviewerForkDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(cycle.criteriaDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(cycle.reviewerForkDigest).not.toBe("forged-reviewer-fork");
    expect(cycle.criteriaDigest).not.toBe("forged-criteria");
    const cycleId = cycle.reviewCycleId;
    const commentResponse = await handleUnifiedReviewHttp(req("POST", "/review/subjects/task/task-forged/comments", { projectId: "project-1", subjectRevision: 1, body: "Recommendation" }), "/api/v1/review/subjects/task/task-forged/comments", principal, repository, respond, "/api/v1", { uuid: () => "forged-comment" });
    const commentId = (await commentResponse!.json() as { comment: { commentId: string } }).comment.commentId;
    const reviewResponse = await handleUnifiedReviewHttp(req("POST", `/review/cycles/${cycleId}/submit`, { decision: "changes_requested", recommendationCommentIds: [commentId], reviewerForkDigest: "forged-submit-fork", criteriaDigest: "forged-submit-criteria" }), `/api/v1/review/cycles/${cycleId}/submit`, principal, repository, respond, "/api/v1", { uuid: () => "forged-review" });
    expect(reviewResponse?.status).toBe(201);
    const review = (await reviewResponse!.json() as { review: { reviewerForkDigest: string; criteriaDigest: string } }).review;
    expect(review.reviewerForkDigest).toBe(cycle.reviewerForkDigest);
    expect(review.criteriaDigest).toBe(cycle.criteriaDigest);
  });

  test("comment listing supports a stable cursor without exposing another project", async () => {
    const repository = open();
    const options = { repository, principal, now: (() => { let i = 0; return () => `2027-01-01T00:00:0${i++}.000Z`; })(), uuid: (() => { let i = 0; return () => `cursor-${i++}`; })() };
    const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    for (const body of ["first", "second", "third"]) {
      await handleUnifiedReviewHttp(req("POST", "/review/subjects/task/cursor-task/comments", { projectId: "project-1", subjectRevision: 1, body }), "/api/v1/review/subjects/task/cursor-task/comments", principal, repository, respond, "/api/v1", options);
    }
    const first = await handleUnifiedReviewHttp(req("GET", "/review/subjects/task/cursor-task/comments?projectId=project-1&limit=2"), "/api/v1/review/subjects/task/cursor-task/comments", principal, repository, respond, "/api/v1", options);
    const firstBody = await first!.json() as { comments: Array<{ body: string }>; nextCursor?: string };
    expect(firstBody.comments.map(item => item.body)).toEqual(["first", "second"]);
    expect(firstBody.nextCursor).toBeTruthy();
    const second = await handleUnifiedReviewHttp(req("GET", `/review/subjects/task/cursor-task/comments?projectId=project-1&limit=2&cursor=${encodeURIComponent(firstBody.nextCursor!)}`), "/api/v1/review/subjects/task/cursor-task/comments", principal, repository, respond, "/api/v1", options);
    expect((await second!.json() as { comments: Array<{ body: string }> }).comments.map(item => item.body)).toEqual(["third"]);
  });
});

test("sync and async review HTTP preserve comment semantics", async () => {
  const invoke = async (prefix: "/api/v1" | "/api/async") => {
    const repository = open();
    const path = "/review/subjects/task/task-parity/comments";
    const body = { projectId: "project-parity", subjectRevision: 1, body: "parity", requestId: `${prefix}:comment` };
    const response = await handleUnifiedReviewHttp(req("POST", path, body), `${prefix}${path}`, principal, repository, (value, status = 200) => new Response(JSON.stringify(value), { status }), prefix, { repository, principal, now: () => "2027-01-01T00:00:00.000Z", uuid: () => `${prefix}:id` });
    return { status: response?.status, body: await response!.json(), repository };
  };
  const sync = await invoke("/api/v1");
  const asyncResult = await invoke("/api/async");
  expect(sync.status).toBe(201);
  expect(asyncResult.status).toBe(201);
  expect(sync.body.comment.subjectId).toBe(asyncResult.body.comment.subjectId);
  expect((await sync.repository.list("review_receipts", "project_id=?", ["project-parity"]))).toHaveLength(1);
  expect((await asyncResult.repository.list("review_receipts", "project_id=?", ["project-parity"]))).toHaveLength(1);
});
