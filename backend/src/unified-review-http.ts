import {
  applyReviewRecord,
  applyReviewOutcome,
  takeOverHumanReview,
  resolveHumanReviewBlocker,
  canStartNewReviewCycle,
  createHumanReviewBlocker,
  createReworkTask,
  createReviewComment,
  createReviewCycle,
  createReviewRecord,
  editReviewComment,
  setReviewCommentStatus,
  type HumanReviewBlocker,
  type ReviewComment,
  type ReviewCycle,
  type ReviewDecision,
  type ReviewPrincipal,
  type ReviewRecord,
  type ReviewSubjectType,
  type ReworkTask,
} from "./unified-review";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { createHash } from "node:crypto";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { createExpertMeetingRevision } from "./expert-review-integration";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Options = { clock?: Clock; uuid?: () => string };
const actor = (p: Principal): ReviewPrincipal => ({
  principalId: p.principalId ?? p.professorId ?? p.role ?? "unknown",
  // The HTTP principal kind is an authentication label. Professor actions are
  // agent actions in the review model, while human/Foreman identity is kept
  // explicit for takeover and approval receipts.
  principalKind: p.role === "professor" ? "agent" : (p.principalKind ?? (p.role === "admin" ? "admin" : p.role === "foreman" ? "foreman" : "human")),
});
const allowed = (p: Principal) => ["admin", "foreman", "professor", "user"].includes(String(p.role));
const scoped = (p: Principal, projectId: string) => !p.scoped || p.role === "admin" || Boolean(p.projects?.has("*") || p.projects?.has(projectId));
const bodyOf = async (r: Request): Promise<Record<string, unknown>> => { const v = await r.json().catch(() => ({})); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}; };
const digest = (v: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(v)).digest("hex")}`;
const entity = (id: string, payload: Record<string, unknown>, status: string, at: string): PersistedEntity => ({ id, payload, status, revision: Number(payload.revision ?? 1), createdAt: String(payload.createdAt ?? at), updatedAt: at });
const saveNamed = async (repo: ProfessorDevelopmentRepository, name: string, value: PersistedEntity) => {
  const fn = (repo as unknown as Record<string, unknown>)[name];
  if (typeof fn === "function") return (fn as (v: PersistedEntity) => Promise<unknown>).call(repo, value);
  return repo.save(name.replace(/^save/, "").replace(/[A-Z]/g, c => `_${c.toLowerCase()}`).replace(/^_/, ""), value);
};
const rows = async (repo: ProfessorDevelopmentRepository, table: string, where = "1=1", params: unknown[] = []) => repo.list(table, where, params);
const one = async (repo: ProfessorDevelopmentRepository, table: string, id: string) => repo.get(table, id);
const json = (respond: Respond, body: unknown, status = 200) => respond(body, status);
const fail = (respond: Respond, code: string, status = 400) => respond({ code }, status);
const audit = async (repository: ProfessorDevelopmentRepository, principal: ReviewPrincipal, action: string, projectId: string, target: string, receiptId: string | undefined, payload: Record<string, unknown>, at: string) => {
  const record = entity(`review-audit:${randomUuid()}`, { projectId, actorId: principal.principalId, action, target, receiptId, digest: digest(payload), ...payload, createdAt: at }, "completed", at);
  await saveNamed(repository, "saveProfessorAuditEvent", record);
};
const assertProjectScope = (principal: Principal, projectId: string) => {
  if (!projectId || !scoped(principal, projectId)) throw new Error("FORBIDDEN_SCOPE");
};
const assertCycleScope = (principal: Principal, cycle: ReviewCycle) => assertProjectScope(principal, cycle.projectId);
const requestIdOf = (input: Record<string, unknown>) => typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : undefined;
const priorRequest = async (repository: ProfessorDevelopmentRepository, requestId: string) => {
  const receipts = await rows(repository, "review_receipts");
  return receipts.find(row => String((row.payload as Record<string, unknown>).requestId ?? "") === requestId);
};
const audit = async (repository: ProfessorDevelopmentRepository, principal: ReviewPrincipal, action: string, projectId: string, target: string, receiptId: string | undefined, payload: Record<string, unknown>, at: string) => {`r`n  const record = entity(`review-audit:${randomUuid()}`, { projectId, actorId: principal.principalId, actorKind: principal.principalKind, action, target, receiptId, digest: digest(payload), ...payload, createdAt: at }, "completed", at);`r`n  await saveNamed(repository, "saveProfessorAuditEvent", record);`r`n};`r`nconst receipt = async (repository: ProfessorDevelopmentRepository, input: { requestId?: string; operation: string; projectId: string; subjectType: string; subjectId: string; reviewCycleId?: string; result: unknown; at: string; uuid: () => string }) => {
  if (!input.requestId) return undefined;
  const receiptId = `review-receipt:${input.uuid()}`;
  const payload = { requestId: input.requestId, operation: input.operation, result: input.result, receiptId, projectId: input.projectId, subjectType: input.subjectType, subjectId: input.subjectId, reviewCycleId: input.reviewCycleId, createdAt: input.at };
  await saveNamed(repository, "saveReviewReceipt", entity(receiptId, payload, "completed", input.at));
  return receiptId;
};
export async function handleUnifiedReviewHttp(request: Request, pathname: string, principal: Principal, repository: ProfessorDevelopmentRepository, respond: Respond, prefix: "/api/v1" | "/api/async", options: Options = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/review/`) || !allowed(principal)) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? new SystemClock();
  const now = () => clock.now().toISOString();
  const uuid = options.uuid ?? randomUuid;
  const p = actor(principal);
  const commentSubject = /^\/review\/subjects\/([^/]+)\/([^/]+)\/comments$/.exec(relative);
  const comment = /^\/review\/comments\/([^/]+)$/.exec(relative);
  const comments = /^\/review\/comments$/.exec(relative);
  const reply = /^\/review\/comments\/([^/]+)\/replies$/.exec(relative);
  const cycle = /^\/review\/cycles(?:\/([^/]+))?$/.exec(relative);
  const cycleAction = /^\/review\/cycles\/([^/]+)\/(submit|history|rework|blocker)$/.exec(relative);
  const subjectHistory = /^\/review\/subjects\/([^/]+)\/([^/]+)\/history$/.exec(relative);
  const rework = /^\/review\/rework(?:\/([^/]+))?$/.exec(relative);
  const reworkAction = /^\/review\/rework\/([^/]+)\/(resubmit)$/.exec(relative);
  const blocker = /^\/review\/blockers\/([^/]+)(?:\/(takeover|resolve))?$/.exec(relative);
  const expertRevision = /^\/review\/expert-meetings\/([^/]+)\/revise$/.exec(relative);
  try {
    if (expertRevision) {
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const meetingRow = await one(repository, "expert_meetings", decodeURIComponent(expertRevision[1]!)); if (!meetingRow) return fail(respond, "EXPERT_MEETING_NOT_FOUND", 404);
      const meeting = meetingRow.payload as any; const projectId = String(meeting.projectId ?? ""); if (!projectId || !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const input = await bodyOf(request);
      const requestedTargetRevision = Number(input.targetRevision);
      const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : undefined;
      const deterministicReceiptId = `expert-meeting-revision:${meeting.id}:${requestedTargetRevision}`;
      const priorReceipt = await one(repository, "review_receipts", deterministicReceiptId);
      if (priorReceipt && requestId && String((priorReceipt.payload as Record<string, unknown>).requestId ?? "") !== requestId) return fail(respond, "REVIEW_REQUEST_ID_CONFLICT", 409);
      if (priorReceipt && (!requestId || String((priorReceipt.payload as Record<string, unknown>).requestId ?? "") === requestId)) {
        const prior = priorReceipt.payload as Record<string, unknown>;
        const priorComment = prior.commentId ? await one(repository, "review_comments", String(prior.commentId)) : undefined;
        const priorCycle = prior.targetCycleId ? await one(repository, "review_cycles", String(prior.targetCycleId)) : undefined;
        return json(respond, { comment: priorComment?.payload, cycle: priorCycle?.payload, receipt: prior, idempotent: true });
      }
      const previousCycleId = String(input.previousCycleId ?? input.reviewCycleId ?? ""); const previousRow = previousCycleId ? await one(repository, "review_cycles", previousCycleId) : undefined; if (!previousRow) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404);
      const decisionRows = await rows(repository, "expert_meeting_decision_receipts", "meeting_id=?", [meeting.id]); if (!decisionRows.length) return fail(respond, "EXPERT_MEETING_DECISION_RECEIPT_REQUIRED", 409);
      const approvedDecision = decisionRows.find(row => { const payload = row.payload as Record<string, unknown>; return String(payload.meetingId ?? payload.meeting_id ?? meeting.id) === meeting.id && String(payload.receiptId ?? row.id).startsWith(`meeting-decision:${meeting.id}:`); });
      if (!approvedDecision) return fail(respond, "EXPERT_MEETING_DECISION_RECEIPT_INVALID", 409);
      const participants = Array.isArray(meeting.participants) ? meeting.participants : []; const participantForkDigests = participants.map((part: any) => String(part?.fork?.immutableDigest ?? ""));
      const result = createExpertMeetingRevision(meeting, previousRow.payload as any, { meetingId: meeting.id, projectId, subjectType: String(input.subjectType ?? (previousRow.payload as any).subjectType) as ReviewSubjectType, subjectId: String(input.subjectId ?? (previousRow.payload as any).subjectId), sourceRevision: Number((previousRow.payload as any).subjectRevision), targetRevision: requestedTargetRevision, changedBy: p, changedByProfessor: principal.professorId ?? p.principalId, participantForkDigests, decisionReceiptId: String(approvedDecision.payload.receiptId ?? approvedDecision.id), patchDigest: String(input.patchDigest ?? ""), artifactDigest: String(input.artifactDigest ?? ""), commentBody: String(input.commentBody ?? input.body ?? ""), createdAt: now() });
      await saveNamed(repository, "saveReviewComment", entity(result.comment.commentId, result.comment as unknown as Record<string, unknown>, result.comment.status, now()));
      await saveNamed(repository, "saveReviewCommentRevision", entity(`${result.comment.commentId}:r${result.comment.revision}`, result.comment as unknown as Record<string, unknown>, result.comment.status, now()));
      await saveNamed(repository, "saveReviewCycle", entity(result.cycle.reviewCycleId, result.cycle as unknown as Record<string, unknown>, result.cycle.status, now()));
      await saveNamed(repository, "saveReviewReceipt", entity(result.receipt.receiptId, { ...result.receipt, ...(requestId ? { requestId } : {}) } as unknown as Record<string, unknown>, "completed", now()));
      return json(respond, { comment: result.comment, cycle: result.cycle, receipt: result.receipt }, 201);
    }
    if (comments || commentSubject || reply) {
      const subjectType = commentSubject ? decodeURIComponent(commentSubject[1]!) : undefined;
      const subjectId = commentSubject ? decodeURIComponent(commentSubject[2]!) : undefined;
      if (method === "GET") {
        const q = new URL(request.url).searchParams;
        const where = subjectType && subjectId ? "subject_type=? AND subject_id=?" : q.get("reviewCycleId") ? "review_cycle_id=?" : "1=1";
        const params = subjectType && subjectId ? [subjectType, subjectId] : q.get("reviewCycleId") ? [q.get("reviewCycleId")] : [];
        const qRows = await rows(repository, "review_comments", where, params);
        const author = q.get("authorPrincipalId"); const status = q.get("status"); const from = q.get("from"); const to = q.get("to");
        const requestedProject = q.get("projectId");
        if (requestedProject && !scoped(principal, requestedProject)) return fail(respond, "FORBIDDEN_SCOPE", 403);
        const filtered = qRows.filter(row => { const value = row.payload as Record<string, unknown>; const projectId = String(value.projectId ?? ""); if (requestedProject && projectId !== requestedProject) return false; if (!requestedProject && principal.scoped && !scoped(principal, projectId)) return false; if (author && value.authorPrincipalId !== author) return false; if (status && value.status !== status) return false; if (from && String(value.createdAt ?? "") < from) return false; if (to && String(value.createdAt ?? "") > to) return false; return true; });
        const offset = Math.max(0, Number(q.get("offset") ?? 0) || 0); const limit = Math.min(200, Math.max(1, Number(q.get("limit") ?? 50) || 50));
        return json(respond, { comments: filtered.slice(offset, offset + limit).map(row => row.payload), nextOffset: offset + limit < filtered.length ? offset + limit : undefined });
      }
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const input = await bodyOf(request);
      const subjectProject = String(input.projectId ?? "");
      const resolvedSubjectType = subjectType ?? String(input.subjectType ?? "");
      const resolvedSubjectId = subjectId ?? String(input.subjectId ?? "");
      if (!resolvedSubjectType || !resolvedSubjectId || !subjectProject || !scoped(principal, subjectProject)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const requestId = requestIdOf(input);
      if (requestId) {
        const prior = await priorRequest(repository, requestId);
        if (prior) return json(respond, (prior.payload as Record<string, unknown>).result ?? prior.payload, 200);
      }
      if (typeof input.reviewCycleId === "string") {
        const cycleRow = await one(repository, "review_cycles", input.reviewCycleId);
        if (!cycleRow || String((cycleRow.payload as Record<string, unknown>).projectId ?? "") !== subjectProject) return fail(respond, "REVIEW_CYCLE_SCOPE_MISMATCH", 409);
      }
      const created = createReviewComment({ commentId: typeof input.commentId === "string" ? input.commentId : `comment:${uuid()}`, subjectType: resolvedSubjectType as ReviewSubjectType, subjectId: resolvedSubjectId, projectId: subjectProject, author: p, reviewCycleId: typeof input.reviewCycleId === "string" ? input.reviewCycleId : undefined, subjectRevision: Number(input.subjectRevision), parentCommentId: reply ? decodeURIComponent(reply[1]!) : (typeof input.parentCommentId === "string" ? input.parentCommentId : undefined), body: String(input.body ?? ""), createdAt: now() });
      await saveNamed(repository, "saveReviewComment", entity(created.commentId, created as unknown as Record<string, unknown>, created.status, now()));
      await saveNamed(repository, "saveReviewCommentRevision", entity(`${created.commentId}:r${created.revision}`, created as unknown as Record<string, unknown>, created.status, now()));
      const receiptId = await receipt(repository, { requestId, operation: reply ? "comment.reply" : "comment.create", projectId: subjectProject, subjectType: resolvedSubjectType, subjectId: resolvedSubjectId, reviewCycleId: created.reviewCycleId, result: { comment: created }, at: now(), uuid });
      await audit(repository, p, reply ? "review.comment.reply" : "review.comment.create", subjectProject, created.commentId, receiptId, { requestId, revision: created.revision }, now());
      return json(respond, { comment: created }, 201);
    }
    if (comment) {
      const id = decodeURIComponent(comment[1]!); const current = await one(repository, "review_comments", id); if (!current) return fail(respond, "REVIEW_COMMENT_NOT_FOUND", 404);
      if (method === "GET") return json(respond, { comment: current.payload, revisions: await rows(repository, "review_comment_revisions", "comment_id=?", [id]) });
      if (method !== "PATCH") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const input = await bodyOf(request); const previous = current.payload as unknown as ReviewComment;
      const requestId = requestIdOf(input);
      if (requestId) { const prior = await priorRequest(repository, requestId); if (prior) return json(respond, (prior.payload as Record<string, unknown>).result ?? prior.payload, 200); }
      if (!scoped(principal, previous.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== previous.revision) return fail(respond, "REVIEW_COMMENT_REVISION_CONFLICT", 409);
      if (previous.authorPrincipalId !== p.principalId && principal.role !== "admin" && principal.role !== "foreman") return fail(respond, "REVIEW_COMMENT_AUTHOR_REQUIRED", 403);
      let next = editReviewComment(previous, { body: String(input.body ?? previous.body), editor: p, updatedAt: now() });
      if (input.status === "active" || input.status === "resolved" || input.status === "deleted") next = setReviewCommentStatus(next, input.status, p, now());
      await saveNamed(repository, "saveReviewCommentRevision", entity(`${id}:r${next.revision}`, next as unknown as Record<string, unknown>, next.status, now()));
      await saveNamed(repository, "saveReviewComment", entity(id, next as unknown as Record<string, unknown>, next.status, now()));
      const receiptId = await receipt(repository, { requestId, operation: "comment.edit", projectId: previous.projectId, subjectType: previous.subjectType, subjectId: previous.subjectId, reviewCycleId: previous.reviewCycleId, result: { comment: next }, at: now(), uuid });
      await audit(repository, p, "review.comment.edit", previous.projectId, id, receiptId, { requestId, beforeRevision: previous.revision, afterRevision: next.revision }, now());
      return json(respond, { comment: next });
    }
    if (cycle && !cycleAction) {
      if (method === "GET") { const id = cycle[1] ? decodeURIComponent(cycle[1]) : ""; if (!id) { const projectId = new URL(request.url).searchParams.get("projectId") ?? ""; if (projectId && !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403); const list = await rows(repository, "review_cycles", projectId ? "project_id=?" : "1=1", projectId ? [projectId] : []); return json(respond, { cycles: list.filter(item => scoped(principal, String((item.payload as Record<string, unknown>).projectId ?? ""))).map(item => item.payload) }); } const row = await one(repository, "review_cycles", id); if (!row) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404); const current = row.payload as unknown as ReviewCycle; return scoped(principal, current.projectId) ? json(respond, { cycle: current }) : fail(respond, "FORBIDDEN_SCOPE", 403); }
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const input = await bodyOf(request); const projectId = String(input.projectId ?? ""); if (!projectId || !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const requestId = requestIdOf(input);
      if (requestId) { const prior = await priorRequest(repository, requestId); if (prior) return json(respond, (prior.payload as Record<string, unknown>).result ?? prior.payload, 200); }
      const hostPublisherId = (principal.role === "foreman" || principal.role === "admin") && typeof input.publisherPrincipalId === "string" ? input.publisherPrincipalId : p.principalId;
      const hostPublisherKind = (principal.role === "foreman" || principal.role === "admin") && typeof input.publisherKind === "string" ? input.publisherKind : p.principalKind;
      const hostPublisherFork = (principal.role === "foreman" || principal.role === "admin") && typeof input.publisherForkDigest === "string" ? input.publisherForkDigest : undefined;
      const hostRunSnapshot = (principal.role === "foreman" || principal.role === "admin") && typeof input.runSnapshotDigest === "string" ? input.runSnapshotDigest : undefined;
      const created = createReviewCycle({ reviewCycleId: typeof input.reviewCycleId === "string" ? input.reviewCycleId : `review-cycle:${uuid()}`, subjectType: String(input.subjectType) as ReviewSubjectType, subjectId: String(input.subjectId), projectId, subjectRevision: Number(input.subjectRevision), publisher: { principalId: hostPublisherId, principalKind: hostPublisherKind }, ...(hostPublisherFork ? { publisherForkDigest: hostPublisherFork } : {}), ...(hostRunSnapshot ? { runSnapshotDigest: hostRunSnapshot } : {}), criteriaDigest: String(input.criteriaDigest ?? ""), reviewerForkDigest: String(input.reviewerForkDigest ?? "") , previousCycleId: typeof input.previousCycleId === "string" ? input.previousCycleId : undefined, createdAt: now() });
      await saveNamed(repository, "saveReviewCycle", entity(created.reviewCycleId, created as unknown as Record<string, unknown>, created.status, now()));
      const receiptId = await receipt(repository, { requestId, operation: "review.cycle.create", projectId, subjectType: created.subjectType, subjectId: created.subjectId, reviewCycleId: created.reviewCycleId, result: { cycle: created }, at: now(), uuid });
      await audit(repository, p, "review.cycle.create", projectId, created.reviewCycleId, receiptId, { requestId, revision: 1 }, now());
      return json(respond, { cycle: created }, 201);
    }
    if (cycleAction) {
      const cycleId = decodeURIComponent(cycleAction[1]!); const row = await one(repository, "review_cycles", cycleId); if (!row) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404); const current = row.payload as unknown as ReviewCycle;
      if (!scoped(principal, current.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      if (cycleAction[2] === "history") return json(respond, { cycle: current, reviews: await rows(repository, "review_records", "review_cycle_id=?", [cycleId]), comments: await rows(repository, "review_comments", "review_cycle_id=?", [cycleId]), rework: await rows(repository, "review_rework_tasks", "review_cycle_id=?", [cycleId]) });
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const input = await bodyOf(request);
      if (cycleAction[2] === "submit") {
        if (String(input.subjectRevision ?? current.subjectRevision) !== String(current.subjectRevision)) return fail(respond, "REVIEW_CYCLE_REVISION_MISMATCH", 409);
        if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== Number(row.revision ?? 1)) return fail(respond, "REVIEW_CYCLE_REVISION_CONFLICT", 409);
        const decision = String(input.decision ?? "in_review") as ReviewDecision;
        const reviewerForkDigest = current.reviewerForkDigest;
        const criteriaDigest = current.criteriaDigest;
        const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : undefined;
        if (requestId) {
          const priorReceipt = (await rows(repository, "review_receipts")).find(item => String((item.payload as Record<string, unknown>).requestId ?? "") === requestId);
          if (priorReceipt) return json(respond, { review: priorReceipt.payload, receipt: priorReceipt.payload, idempotent: true });
        }
        const duplicate = (await rows(repository, "review_records", "review_cycle_id=? AND subject_revision=? AND reviewer_fork_digest=? AND criteria_digest=?", [cycleId, current.subjectRevision, reviewerForkDigest, criteriaDigest]))[0];
        if (duplicate) return json(respond, { review: duplicate.payload, idempotent: true });
        const review = createReviewRecord({ reviewId: typeof input.reviewId === "string" ? input.reviewId : `review:${uuid()}`, cycle: current, reviewer: p, reviewerForkDigest, criteriaDigest, workItemRevision: input.workItemRevision === undefined ? undefined : Number(input.workItemRevision), previousReviewId: typeof input.previousReviewId === "string" ? input.previousReviewId : undefined, decision, recommendationCommentIds: Array.isArray(input.recommendationCommentIds) ? input.recommendationCommentIds.filter((v): v is string => typeof v === "string") : [], reviewReceiptId: `review-receipt:${uuid()}`, reviewReceiptDigest: digest({ cycleId, decision, subjectRevision: current.subjectRevision, reviewerForkDigest, criteriaDigest }), operationalFailure: input.operationalFailure === true, createdAt: now() });
        const recommendation = review.recommendationCommentIds.length ? await rows(repository, "review_comments", `comment_id IN (${review.recommendationCommentIds.map(() => "?").join(",")})`, review.recommendationCommentIds) : [];
        const history = (await rows(repository, "review_records", "review_cycle_id=?", [cycleId])).map(item => item.payload as unknown as ReviewRecord);
        const outcome = applyReviewOutcome(current, review, history, recommendation.map(item => item.payload as unknown as ReviewComment), now());
        await saveNamed(repository, "saveReviewRecord", entity(review.reviewId, review as unknown as Record<string, unknown>, review.decision, now()));
        await saveNamed(repository, "saveReviewCycle", entity(outcome.cycle.reviewCycleId, outcome.cycle as unknown as Record<string, unknown>, outcome.cycle.status, now()));
        await saveNamed(repository, "saveReviewReceipt", entity(review.reviewReceiptId, { ...review, ...(requestId ? { requestId } : {}) } as unknown as Record<string, unknown>, review.decision, now()));
        await audit(repository, p, "review.submit", review.projectId, review.reviewId, review.reviewReceiptId, { subjectRevision: review.subjectRevision, decision: review.decision, validFailure: review.validFailure }, now());
        if (outcome.humanReviewBlocker) {
          await saveNamed(repository, "saveHumanReviewBlocker", entity(outcome.humanReviewBlocker.blockerId, outcome.humanReviewBlocker as unknown as Record<string, unknown>, outcome.humanReviewBlocker.state, now()));
          return json(respond, { cycle: outcome.cycle, review, blocker: outcome.humanReviewBlocker }, 201);
        }
        if (outcome.reworkTask) {
          await saveNamed(repository, "saveReviewReworkTask", entity(outcome.reworkTask.reworkTaskId, outcome.reworkTask as unknown as Record<string, unknown>, outcome.reworkTask.status, now()));
          return json(respond, { cycle: outcome.cycle, review, rework: outcome.reworkTask }, 201);
        }
        return json(respond, { cycle: outcome.cycle, review }, 201);
      }
      if (cycleAction[2] === "rework") return json(respond, { rework: (await rows(repository, "review_rework_tasks", "review_cycle_id=?", [cycleId])).map(row => row.payload) });
      if (cycleAction[2] === "blocker") return json(respond, { blockers: (await rows(repository, "human_review_blockers", "review_cycle_id=?", [cycleId])).map(row => row.payload) });
    }
    if (subjectHistory) {
      const subjectType = decodeURIComponent(subjectHistory[1]!); const subjectId = decodeURIComponent(subjectHistory[2]!); const projectId = new URL(request.url).searchParams.get("projectId") ?? "";
      if (projectId && !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      return json(respond, { comments: (await rows(repository, "review_comments", "subject_type=? AND subject_id=?", [subjectType, subjectId])).map(row => row.payload), cycles: (await rows(repository, "review_cycles", "subject_type=? AND subject_id=?", [subjectType, subjectId])).map(row => row.payload), reviews: (await rows(repository, "review_records", "subject_type=? AND subject_id=?", [subjectType, subjectId])).map(row => row.payload), rework: (await rows(repository, "review_rework_tasks", "subject_type=? AND subject_id=?", [subjectType, subjectId])).map(row => row.payload) });
    }
    if (reworkAction) {
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const taskRow = await one(repository, "review_rework_tasks", decodeURIComponent(reworkAction[1]!)); if (!taskRow) return fail(respond, "REWORK_NOT_FOUND", 404);
      const task = taskRow.payload as unknown as ReworkTask;
      if (!scoped(principal, task.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      if (task.assignedPrincipalId !== p.principalId && principal.role !== "foreman" && principal.role !== "admin") return fail(respond, "REWORK_ASSIGNEE_REQUIRED", 403);
      const cycleRow = await one(repository, "review_cycles", task.reviewCycleId); if (!cycleRow) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404);
      const previous = cycleRow.payload as unknown as ReviewCycle; const input = await bodyOf(request); const subjectRevision = Number(input.subjectRevision);
      if (!canStartNewReviewCycle(previous, subjectRevision)) return fail(respond, "REVIEW_NEW_REVISION_REQUIRED", 409);
      const nextCycle = createReviewCycle({ subjectType: previous.subjectType, subjectId: previous.subjectId, projectId: previous.projectId, subjectRevision, publisher: { principalId: previous.publisherPrincipalId, principalKind: previous.publisherKind }, publisherForkDigest: previous.publisherForkDigest, runSnapshotDigest: previous.runSnapshotDigest, criteriaDigest: previous.criteriaDigest, reviewerForkDigest: String(input.reviewerForkDigest ?? previous.reviewerForkDigest), previousCycleId: previous.reviewCycleId, createdAt: now() });
      await saveNamed(repository, "saveReviewCycle", entity(nextCycle.reviewCycleId, nextCycle as unknown as Record<string, unknown>, nextCycle.status, now()));
      const updatedTask = { ...task, status: "revised" as const, updatedAt: now() };
      await saveNamed(repository, "saveReviewReworkTask", entity(task.reworkTaskId, updatedTask as unknown as Record<string, unknown>, updatedTask.status, now()));
      return json(respond, { rework: updatedTask, cycle: nextCycle }, 201);
    }
    if (rework) {
      if (method === "GET") { const list = rework[1] ? (await one(repository, "review_rework_tasks", decodeURIComponent(rework[1]!)) ? [((await one(repository, "review_rework_tasks", decodeURIComponent(rework[1]!)))!).payload] : []) : (await rows(repository, "review_rework_tasks")).map(row => row.payload); const visible = list.filter((value: any) => !value.projectId || scoped(principal, String(value.projectId))); return json(respond, { tasks: visible }); }
      return fail(respond, "REWORK_READ_ONLY", 405);
    }
    if (blocker) {
      const id = decodeURIComponent(blocker[1]!); const row = await one(repository, "human_review_blockers", id); if (!row) return fail(respond, "HUMAN_REVIEW_BLOCKER_NOT_FOUND", 404);
      if (method === "GET") return json(respond, { blocker: row.payload });
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const input = await bodyOf(request); const current = row.payload as unknown as HumanReviewBlocker;
      if (!scoped(principal, current.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      if (blocker[2] === "takeover") { if (principal.role !== "foreman" && principal.role !== "admin") return fail(respond, "FOREMAN_TAKEOVER_REQUIRED", 403); const next = takeOverHumanReview(current, p, now()); await saveNamed(repository, "saveHumanReviewBlocker", entity(id, next as unknown as Record<string, unknown>, next.state, now())); return json(respond, { blocker: next }); }
      if (blocker[2] === "resolve") { const next = resolveHumanReviewBlocker(current, p, now()); await saveNamed(repository, "saveHumanReviewBlocker", entity(id, next as unknown as Record<string, unknown>, next.state, now())); return json(respond, { blocker: next }); }
    }
    return undefined;
  } catch (error) { return fail(respond, error instanceof Error ? error.message : "REVIEW_REQUEST_INVALID", 400); }
}




