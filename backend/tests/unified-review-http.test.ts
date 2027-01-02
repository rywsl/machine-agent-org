import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { createDevelopmentWorkItem } from "../src/development-work-items";
import { createHumanLock } from "../src/human-lock";
import { finishDelegation } from "../src/delegation-service";
import { withReviewTransaction } from "../src/human-lock-context";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { workItemAutomationGate } from "../src/development-subscription-dispatcher";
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
      const reviewer = attempt ? { ...principal, principalId: "professor.reviewer." + attempt } : principal;
      const path = `/review/cycles/${cycleId}/submit`;
      const result = await handleUnifiedReviewHttp(req("POST", path, { decision: "changes_requested", recommendationCommentIds: [commentId], reviewerForkDigest: "same-forgery", criteriaDigest: "criteria:1", requestId: `review-${attempt}` }), "/api/v1" + path, reviewer, repository, respond, "/api/v1", options);
      expect(result?.status).toBe(201);
      const output = await result!.json();
      expect(output.review.attempt).toBe(attempt + 1);
      expect(output.review.reviewerPrincipalId).toBe(reviewer.principalId);
      expect(output.review.reviewerForkDigest).not.toBe("same-forgery");
      if (attempt === 0) {
        const duplicate = await create(`/review/cycles/${cycleId}/submit`, { decision: "changes_requested", recommendationCommentIds: [commentId], reviewerForkDigest: "fork:1", criteriaDigest: "criteria:1", requestId: "review-duplicate" });
        expect(duplicate?.status).toBe(200);
        expect((await duplicate!.json()).receiptId).toBe(output.receiptId);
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
    const response = await handleUnifiedReviewHttp(req("POST", path, body), `${prefix}${path}`, principal, repository, (value, status = 200) => new Response(JSON.stringify(value), { status }), prefix, { uuid: () => `${prefix}:id` });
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

for (const prefix of ["/api/v1", "/api/async"] as const) {
  const setup = async (reviewerPrincipalId?: string, assigneeProfessorId?: string) => {
    const db = prefix === "/api/async" ? AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })) : undefined;
    const repository = db ? (await AsyncBusinessStore.open(db)).professorDevelopment : open();
    const human = { role: "user", principalKind: "human", principalId: "principal:alice" };
    const foreman = { role: "foreman", principalKind: "human", principalId: "foreman:1" };
    const actor = (id: string) => ({ ...principal, professorId: id, principalId: "principal:" + id });
    const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const call = async (path: string, body?: unknown, as: typeof principal = principal) => {
      const handler = path.startsWith("/human-lock") ? handleHumanLockHttp : handleUnifiedReviewHttp;
      const result = await handler(req(body ? "POST" : "GET", path, body), prefix + path, as, repository, respond, prefix);
      if (!result) throw new Error("Unmatched review route " + path);
      return { status: result.status, ...await result.json() };
    };
    const subject = { projectId: "p", subjectId: "epic", subjectType: "epic" as const, subjectRevision: 1 };
    const at = new Date().toISOString();
    const item = createDevelopmentWorkItem({ id: "epic", projectId: "p", type: "epic", title: "Original", labels: ["hold"], createdBy: principal.principalId, at });
    if (assigneeProfessorId) item.assigneeProfessorId = assigneeProfessorId;
    await repository.saveWorkItem({ ...item, payload: item });
    const addLock = async (revision: number) => {
      const lock = createHumanLock({ projectId: "p", lockId: "lock:epic", selectorType: "label", selector: { label: "hold" }, createdBy: human, reason: "policy " + revision, revision });
      await repository.saveHumanLock({ id: lock.lockId, revision, status: "active", payload: lock, createdAt: at, updatedAt: at });
    };
    await addLock(1);
    const created = await call("/review/cycles", { ...subject, requestId: "first", reviewerPrincipalId });
    expect(created.status).toBe(201);
    const id = created.cycle.reviewCycleId;
    const submit = "/review/cycles/" + id + "/submit";
    const note = await call("/review/comments", { ...subject, reviewCycleId: id, body: "Repair assertion", requestId: "note" });
    const commentId = note.comment.commentId;
    const reject = { decision: "rejected", recommendationCommentIds: [commentId] };
    return { db, repository, item, human, foreman, actor, call, subject, addLock, cycle: created.cycle, id, submit, commentId, reject };
  };

  test(prefix + " locked reviews stay advisory, freeze snapshots, stop rework at three failures and preserve the handoff", async () => {
    const { db, repository, human, foreman, actor, call, subject, addLock, cycle, id, submit, commentId, reject } = await setup();
    expect((await call("/review/cycles", subject)).code).toBe("REVIEW_NEW_REVISION_REQUIRED");
    for (const decision of ["human_approved", "human_rejected", "human_review_required", "expert_modify_completed", "revised"]) {
      expect((await call(submit, { decision, humanApproved: true }, foreman)).code).toBe("REVIEW_DECISION_INVALID");
      expect((await call(submit, { decision }, principal)).code).toBe("REVIEW_DECISION_INVALID");
    }
    const qa = actor("professor.qa_verification");
    const approval = { decision: "accepted", humanApproved: true, requestId: "advice" };
    const advice = await call(submit, approval, qa);
    expect(advice.review).toMatchObject({ advisory: true, advisoryDecision: "accepted", decision: "human_approval_pending" });
    expect(advice.cycle.status).toBe("human_approval_pending");
    expect(advice.receipt.receiptDigest).toMatch(/^sha256:/);
    expect((await call(submit, approval, qa)).receiptId).toBe(advice.receiptId);
    expect((await call(submit, { decision: "rejected", requestId: "advice" }, qa)).code).toBe("REVIEW_REQUEST_ID_CONFLICT");
    await addLock(2);
    expect((await call(submit, approval, qa)).code).toBe("HUMAN_LOCK_SNAPSHOT_STALE");
    const snapshotDigest = (await call("/review/cycles/" + id)).snapshotDigest;
    const fresh = await call(submit, { decision: "accepted", snapshotDigest }, qa);
    expect(fresh.status).toBe(201);
    expect(fresh.review.reviewerForkDigest).not.toBe(advice.review.reviewerForkDigest);
    expect((await call(submit, approval, qa)).code).toBe("HUMAN_LOCK_SNAPSHOT_STALE");
    expect((await call("/review/comments", { ...subject, body: "overwrite", commentId })).code).toBe("REVIEW_ID_CONFLICT");
    for (const kind of ["provider_unavailable", "timeout", "unknown_effect", "stale_revision", "system_failure", "missing_external_credential", "waiting_for_human_action"]) {
      const result = await call(submit, { ...reject, operationalFailureKind: kind }, actor("professor." + kind));
      expect(result.review.validFailure).toBe(false);
      expect(result.cycle.attempt).toBe(0);
      expect(result.rework).toBeUndefined();
    }
    const first = await call(submit, reject, actor("professor.a"));
    expect(first.rework.assignedPrincipalId).toBe(principal.principalId);
    expect(first.rework.publisherForkDigest).toBe(cycle.publisherForkDigest);
    expect(first.rework.runSnapshotDigest).toBe(cycle.runSnapshotDigest);
    const resubmit = "/review/rework/" + first.rework.reworkTaskId + "/resubmit";
    const revision = { subjectRevision: 2, patch: { title: "After" } };
    expect((await call(resubmit, revision, foreman)).status).toBe(403);
    expect((await call(submit, reject, actor("professor.b"))).cycle.attempt).toBe(2);
    const third = await call(submit, reject, actor("professor.c"));
    expect(third.cycle.status).toBe("human_review_required");
    expect(third.blocker.reviewIds).toHaveLength(12);
    expect(third.blocker.commentIds).toContain(commentId);
    expect((await repository.get("delegations", third.blocker.delegationId))?.payload.recipientPrincipalId).toBe("foreman");
    expect((await call(submit, reject, actor("professor.d"))).code).toBe("HUMAN_REVIEW_REQUIRED");
    expect((await call(resubmit, revision)).code).toBe("HUMAN_REVIEW_REQUIRED");
    expect((await repository.get("review_rework_tasks", first.rework.reworkTaskId))?.status).toBe("blocked");
    const path = "/review/blockers/" + third.blocker.blockerId;
    expect((await call(path + "/resolve", {}, foreman)).status).toBe(403);
    expect((await call(path + "/takeover", {}, foreman)).status).toBe(403);
    expect((await call(path + "/takeover", {}, human)).blocker.userPrincipalId).toBe(human.principalId);
    expect((await repository.get("human_locks", "lock:epic"))?.payload.enabled).toBe(true);
    expect(await repository.list("human_lock_receipts")).toHaveLength(0);
    await db?.close();
  });

  test(prefix + " assigned editorial patch persists a suspended revision, retains history and rejects stale or out-of-scope writes", async () => {
    const { db, repository, item, call, subject, cycle, submit, reject } = await setup();
    expect((await call("/review/cycles", { ...subject, projectId: "other" })).code).toBe("REVIEW_SUBJECT_SCOPE_MISMATCH");
    const result = await call(submit, { ...reject, decision: "changes_requested" });
    const path = "/review/rework/" + result.rework.reworkTaskId + "/resubmit";
    expect((await call(path, { subjectRevision: 2, patch: { title: "New", labels: [], status: "done" } })).code).toBe("REVIEW_PATCH_INVALID");
    expect((await repository.get("development_work_items", "epic"))?.payload.title).toBe("Original");
    const input = { requestId: "patch", subjectRevision: 2, patch: { title: "New" } };
    const revised = await call(path, input);
    expect(revised.status).toBe(201);
    expect(revised.cycle).toMatchObject({ subjectRevision: 2, status: "submitted", previousCycleId: cycle.reviewCycleId, attempt: 0 });
    expect(revised.cycle.historyDigest).not.toBe(cycle.historyDigest);
    expect(revised.cycle.artifactDigest).toMatch(/^sha256:/);
    expect((await call(path, input)).receiptId).toBe(revised.receiptId);
    expect((await repository.get("development_work_items", "epic"))?.payload).toMatchObject({ title: "New", labels: ["hold"], status: "suspend", revision: 2 });
    expect((await repository.list("development_work_item_events"))[0]?.payload.previous).toEqual(item);
    expect((await call(submit, { decision: "accepted" })).code).toBe("REVIEW_CYCLE_REVISION_MISMATCH");
    const again = await call("/review/cycles/" + revised.cycle.reviewCycleId + "/submit", { decision: "accepted" });
    expect(again.review.previousReviewId).toBe(result.review.reviewId);
    expect(again.review.advisory).toBe(true);
    expect(again.cycle.status).toBe("human_approval_pending");
    await db?.close();
  });

  test(prefix + " review assignment, rework and resubmission link the exact delegation replies", async () => {
    const reviewerId = "professor.qa_verification";
    const { db, repository, call, actor, cycle, submit, reject } = await setup(reviewerId);
    expect(cycle.assignedReviewerId).toBe(reviewerId);
    expect((await repository.get("delegations", cycle.delegationId))?.payload).toMatchObject({
      senderPrincipalId: principal.principalId, recipientPrincipalId: reviewerId, status: "in_progress",
    });
    const response = await call(submit, reject, actor(reviewerId));
    expect(response.status).toBe(201);
    const replyId = response.review.delegationReplyId;
    expect((await repository.get("delegation_replies", replyId))?.payload.delegationId).toBe(cycle.delegationId);
    const task = response.rework;
    expect((await repository.get("delegations", task.delegationId))?.payload).toMatchObject({
      senderPrincipalId: reviewerId, recipientPrincipalId: principal.principalId, parentDelegationId: cycle.delegationId,
    });
    const related = async (id: string) => (await repository.list("delegation_relations", "delegation_id=?", [id])).map(row => row.payload.replyId);
    expect(await related(task.delegationId)).toContain(replyId);
    const body = { requestId: "patch", subjectRevision: 2, patch: { title: "New" } };
    const path = "/review/rework/" + task.reworkTaskId + "/resubmit";
    const result = await call(path, body);
    expect(result.status).toBe(201);
    expect(result.cycle.delegationId).not.toBe(cycle.delegationId);
    expect(await related(result.cycle.delegationId)).toContain(result.rework.delegationReplyId);
    expect((await call(path, body)).receiptId).toBe(result.receiptId);
    expect((await repository.list("delegations", "project_id=?", ["p"]))).toHaveLength(3);
    expect((await repository.list("delegation_replies", "project_id=?", ["p"]))).toHaveLength(2);
    await db?.close();
  });

  test(prefix + " generic task and PR acceptance cannot bypass an unresolved QA question", async () => {
    const { db, repository, call } = await setup();
    const question = { projectId: "p", taskId: "qa-task", prId: "pr-1", blocking: true };
    const submit: string[] = [];
    for (const [subjectType, subjectId] of [["pr", question.prId], ["task", question.taskId]]) {
      const { cycle } = await call("/review/cycles", { subjectType, subjectId, subjectRevision: 1, projectId: "p" });
      submit.push("/review/cycles/" + cycle.reviewCycleId + "/submit");
    }
    for (const status of ["open", "answered"]) {
      await repository.saveQaQuestion({ id: "q", payload: { ...question, status }, status });
      for (const path of submit) expect((await call(path, { decision: "accepted" })).code).toBe("QA_BLOCKING_QUESTION_UNRESOLVED");
    }
    await repository.saveQaQuestion({ id: "q", payload: { ...question, status: "answered", answerReceiptId: "answer", answer: "8 GB" }, status: "answered" });
    for (const path of submit) expect((await call(path, { decision: "accepted" })).review.decision).toBe("accepted");
    await db?.close();
  });

  test(prefix + " superseding a delegated review fences its unfinished rework before any revision is written", async () => {
    const reviewerId = "professor.qa_verification";
    const { db, repository, call, actor, cycle, submit, reject } = await setup(reviewerId);
    const result = await call(submit, reject, actor(reviewerId));
    const replyId = result.review.delegationReplyId;
    await withReviewTransaction(repository, tx => finishDelegation(tx, cycle.delegationId, {
      originalBody: "Updated review", supersedesReplyId: replyId,
    }, new Date().toISOString()));
    const stale = await call("/review/rework/" + result.rework.reworkTaskId + "/resubmit", {
      requestId: "patch", subjectRevision: 2, patch: { title: "Obsolete" },
    });
    expect(stale.code).toBe("DELEGATION_DEPENDENCY_STALE");
    expect((await repository.get("development_work_items", "epic"))?.payload.title).toBe("Original");
    expect(await repository.list("review_cycles")).toHaveLength(1);
    expect(await repository.list("delegation_replies")).toHaveLength(2);
    await db?.close();
  });

  test(prefix + " expert edits require the selected participant and the actual human action lease", async () => {
    const { db, repository, call, actor, cycle } = await setup();
    const professorId = "professor.chief_architect";
    const digest = "sha256:" + "a".repeat(64);
    const at = new Date().toISOString();
    const fork = createProfessorStateFork({ professorId, promptDigest: digest, skillDigests: [digest], effort: "medium",
      permissionDigest: digest, repositoryRevisions: { repo: digest }, createdAt: at }, "fork:architect");
    const meeting = createExpertMeeting({ id: "meeting", workItemId: "epic", projectId: "p", topic: "review", proposerProfessorId: professorId, proposerFork: fork, createdAt: at });
    await repository.saveExpertMeeting({ ...meeting, payload: meeting, revision: 1 });
    const path = "/review/expert-meetings/meeting/revise";
    const body = { previousCycleId: cycle.reviewCycleId, patch: { title: "Unauthorized" }, targetRevision: 2,
      decisionReceiptId: "forged", humanApproved: true, leaseToken: "forged", generation: 1 };
    expect((await call(path, body, actor("professor.other"))).code).toBe("EXPERT_MEETING_PARTICIPANT_REQUIRED");
    expect((await call(path, body, actor(professorId))).code).toBe("HUMAN_LOCK_ACTION_FORBIDDEN");
    expect((await call(path, { ...body, actionRequestId: "forged" }, actor(professorId))).code).toBe("HUMAN_LOCK_ACTION_FORBIDDEN");
    expect((await repository.get("development_work_items", "epic"))?.payload.title).toBe("Original");
    expect(await repository.list("review_cycles")).toHaveLength(1);
    await db?.close();
  });

  test(prefix + " after three rejections only human-directed rework can reopen review and the new revision still requires approval", async () => {
    const developer = "professor.backend_developer";
    const { db, repository, actor, call, subject, human, submit, reject, cycle, item } = await setup(undefined, developer);
    const now = () => new Date().toISOString();
    for (const name of ["one", "two"]) expect((await call(submit, reject, actor(name))).status).toBe(201);
    const { blocker } = await call(submit, reject, actor("three"));
    expect((await workItemAutomationGate(repository, item, now())).reason).toBe("HUMAN_REVIEW_REQUIRED");
    const decide = "/human-locks/lock:epic/decide";
    const request = await call(decide, { ...subject, decision: "rework_requested", reviewCycleId: cycle.reviewCycleId, reason: "Fix heading", requestId: "rework" }, human);
    expect(request.status).toBe(201);
    const { actionRequestId, reworkTaskId } = request.actionRequest;
    const path = "/human-lock-actions/" + actionRequestId;
    const owner = actor(developer);
    const lease = await call(path + "/claim", { requestId: "claim", expectedRevision: 1 }, owner);
    expect(lease.status).toBe(200);
    const fence = { actionRequestId, generation: lease.generation, leaseToken: lease.leaseToken };
    const patch = { ...fence, subjectRevision: 2, patch: { title: "Resubmitted" }, requestId: "retry" };
    const resubmit = "/review/rework/" + reworkTaskId + "/resubmit";
    expect((await call(resubmit, { ...patch, generation: 999 }, owner)).status).toBe(409);
    expect((await repository.get("human_review_blockers", blocker.blockerId))?.payload.state).toBe("pending");
    const next = await call(resubmit, patch, owner);
    expect(next.status).toBe(201);
    expect((await call(path + "/complete", { ...fence, reviewReceiptId: next.receiptId, requestId: "done" }, owner)).status).toBe(200);
    expect((await repository.get("human_review_blockers", blocker.blockerId))?.payload).toMatchObject({
      state: "resolved", userPrincipalId: human.principalId, humanDecisionReceiptId: request.receipt.receiptId,
    });
    const edited = (await repository.get("development_work_items", item.id))!.payload as typeof item;
    expect(edited.revision).toBe(2);
    expect((await workItemAutomationGate(repository, edited, now())).reason).toBe("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
    const reviewCycleId = next.cycle.reviewCycleId;
    const qa = await call("/review/cycles/" + reviewCycleId + "/submit", { decision: "accepted" }, actor("professor.qa_verification"));
    expect(qa.review.advisory).toBe(true);
    const approved = await call(decide, { ...subject, subjectRevision: 2, reviewCycleId, decision: "human_approved", requestId: "approve", reason: "Verified heading" }, human);
    expect(approved.status).toBe(201);
    expect((await workItemAutomationGate(repository, edited, now())).approvalReceiptId).toBe(approved.receipt.receiptId);
    expect((await workItemAutomationGate(repository, edited, now())).reason).toBeUndefined();
    const final = await call("/review/cycles/" + reviewCycleId + "/submit", { decision: "accepted" }, actor("professor.qa_verification"));
    expect(final.status).toBe(201);
    expect(final.review).toMatchObject({ decision: "accepted", humanDecisionReceiptId: approved.receipt.receiptId });
    expect(final.review.reviewerForkDigest).not.toBe(qa.review.reviewerForkDigest);
    await db?.close();
  });
}
