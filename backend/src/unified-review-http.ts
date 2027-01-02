import {
  applyReviewOutcome,
  hostReviewCriteriaDigest,
  isReviewSubmission,
  takeOverHumanReview,
  resolveHumanReviewBlocker,
  canStartNewReviewCycle,
  createReviewComment,
  createReviewCycle,
  createReviewRecord,
  editReviewComment,
  isOperationalReviewFailure,
  setReviewCommentStatus,
  type HumanReviewBlocker,
  type ReviewComment,
  type ReviewOutcomeResult,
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
import { isHumanPrincipal } from "./human-lock";
import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import type { DevelopmentWorkItem } from "./development-work-items";
import { assertClaimedHumanAction } from "./human-lock-actions";
import type { ExpertMeeting } from "./expert-meetings";
import { assertFreshDelegation, cancelDelegation, createDelegation, finishDelegation } from "./delegation-service";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Options = { clock?: Clock; uuid?: () => string };
const actor = (p: Principal): ReviewPrincipal => ({
  principalId: (p.role === "professor" ? p.professorId : undefined) ?? p.principalId ?? p.role ?? "unknown",
  principalKind: p.role === "professor" ? "agent" : p.role === "foreman" ? "foreman"
    : p.principalId?.trim() && p.principalKind === "human" && !p.professorId ? "human" : p.role === "admin" ? "admin" : "user",
});
const allowed = (p: Principal) => ["admin", "foreman", "professor", "user", "human"].includes(String(p.role));
const scoped = (p: Principal, projectId: string) => !p.scoped || p.role === "admin" || Boolean(p.projects?.has("*") || p.projects?.has(projectId));
const bodyOf = async (r: Request): Promise<Record<string, unknown>> => { const v = await r.json().catch(() => ({})); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}; };
const digest = (v: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(v)).digest("hex")}`;
const encodeReviewCursor = (createdAt: string, id: string) => Buffer.from(JSON.stringify({ createdAt, id }), "utf8").toString("base64url");
const decodeReviewCursor = (value: string | null): { createdAt: string; id: string } | undefined => {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string" || !parsed.createdAt || !parsed.id) return undefined;
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch { return undefined; }
};
export const hostReviewerForkDigest = async (repository: ProfessorDevelopmentRepository, principalId: string, projectId: string, subjectType: string, subjectId: string, subjectRevision: number, lockSnapshot?: string) => {
  const professor = await one(repository, "professor_agents", principalId);
  const payload = professor?.payload ?? {};
  const workItem = await one(repository, "development_work_items", subjectId);
  return digest({
    schema: "mao.review-fork/1", principalId, projectId, subjectType, subjectId, subjectRevision,
    lockSnapshot,
    professorRevision: professor?.revision ?? 0,
    professor: {
      promptRevision: payload.defaultPromptRevision ?? payload.default_prompt_revision,
      skillPackRevision: payload.defaultSkillPackRevision ?? payload.default_skill_pack_revision,
      effort: payload.effort ?? "high", subagentsEnabled: payload.subagentsEnabled === true,
      permissionTemplate: payload.permissionTemplate ?? payload.permission_template,
    },
    workItemRevision: workItem ? subjectRevision : 0,
  });
};
const entity = (id: string, payload: Record<string, unknown>, status: string, at: string): PersistedEntity => ({ id, payload, status, revision: Number(payload.revision ?? 1), createdAt: String(payload.createdAt ?? at), updatedAt: at });
const rows = async (repo: ProfessorDevelopmentRepository, table: string, where = "1=1", params: unknown[] = []) => repo.list(table, where, params);
const one = async (repo: ProfessorDevelopmentRepository, table: string, id: string) => repo.get(table, id);
const json = (respond: Respond, body: unknown, status = 200) => respond(body, status);
const fail = (respond: Respond, code: string, status = 400) => respond({ code }, status);
const requestIdOf = (input: Record<string, unknown>) => typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : undefined;
const audit = async (repository: ProfessorDevelopmentRepository, principal: ReviewPrincipal, action: string, projectId: string, target: string, receiptId: string | undefined, payload: Record<string, unknown>, at: string) => {
  const record = entity(`review-audit:${randomUuid()}`, { projectId, actorId: principal.principalId, actorKind: principal.principalKind, action, target, receiptId, digest: digest(payload), ...payload, createdAt: at }, "completed", at);
  await repository.saveProfessorAuditEvent(record);
};
type Subject = Pick<ReviewCycle, "projectId" | "subjectType" | "subjectId" | "subjectRevision">;
type Command = Record<string, unknown>;
type Upstream = { delegationId?: string; delegationReplyId?: string };
const participantKind = (kind: string) => kind === "foreman" ? "foreman" : ["human", "user", "admin"].includes(kind) ? "human" : "professor";
const handOff = async (repo: ProfessorDevelopmentRepository, cycle: ReviewCycle, sender: ReviewPrincipal, recipient: ReviewPrincipal,
  requestId: string, body: string, operation: string, at: string, source?: Upstream) => {
  const record = await createDelegation(repo, {
    projectId: cycle.projectId, rootTaskId: cycle.subjectId, workItemId: cycle.subjectId,
    senderPrincipalId: sender.principalId, senderPrincipalKind: participantKind(sender.principalKind),
    recipientPrincipalId: recipient.principalId, recipientPrincipalKind: participantKind(recipient.principalKind),
    requestId, body, status: "in_progress",
    ...(source?.delegationId ? { parentDelegationId: source.delegationId } : {}),
    ...(source?.delegationId && source.delegationReplyId ? { dependencies: [{
      delegationId: source.delegationId, replyId: source.delegationReplyId, relation: operation === "review.rework" ? "rework" : "review_basis",
    }] } : {}),
    context: [{ kind: "review", operation, reviewCycleId: cycle.reviewCycleId, subjectType: cycle.subjectType, subjectId: cycle.subjectId,
      subjectRevision: cycle.subjectRevision, criteriaDigest: cycle.criteriaDigest, historyDigest: cycle.historyDigest }],
  }, at);
  return record.delegationId;
};

const assignReviewer = async (repo: ProfessorDevelopmentRepository, cycle: ReviewCycle, sender: ReviewPrincipal,
  reviewerId: string, at: string, upstream?: Upstream) => {
  const target = await repo.get("professor_agents", reviewerId);
  if (!target || target.status !== "active" || target.payload.status === "disabled" ||
      (target.payload.scope === "project" && target.payload.projectId !== cycle.projectId)) throw new Error("REVIEW_ASSIGNEE_FORBIDDEN");
  cycle.assignedReviewerId = reviewerId;
  cycle.reviewerPrincipalId = reviewerId;
  cycle.reviewerForkDigest = await hostReviewerForkDigest(repo, reviewerId, cycle.projectId, cycle.subjectType, cycle.subjectId, cycle.subjectRevision, cycle.humanLockSnapshotDigest);
  const workItem = await repo.get("development_work_items", cycle.subjectId);
  const body = JSON.stringify({ operation: "review.request", reviewCycleId: cycle.reviewCycleId, subjectId: cycle.subjectId,
    subjectRevision: cycle.subjectRevision, title: workItem?.payload.title, description: workItem?.payload.description,
    criteria: cycle.criteria, criteriaDigest: cycle.criteriaDigest, historyDigest: cycle.historyDigest });
  cycle.delegationId = await handOff(repo, cycle, sender, { principalId: reviewerId, principalKind: "professor" },
    "review.request:" + cycle.reviewCycleId, body, "review.request", at, upstream);
};

const actionSource = async (repo: ProfessorDevelopmentRepository, id: unknown): Promise<Upstream> => {
  if (typeof id !== "string") return {};
  const request = await repo.get("human_lock_action_requests", id);
  const delegationId = request?.payload.delegationId;
  return typeof delegationId === "string" ? { delegationId } : {};
};
const subjectRows = async (repo: ProfessorDevelopmentRepository, table: string, s: Subject) =>
  rows(repo, table, "project_id=? AND subject_type=? AND subject_id=?", [s.projectId, s.subjectType, s.subjectId]);
const latestCycle = async (repo: ProfessorDevelopmentRepository, s: Subject) =>
  (await subjectRows(repo, "review_cycles", s)).map(row => row.payload as unknown as ReviewCycle)
    .sort((a, b) => b.subjectRevision - a.subjectRevision)[0];

const assertSubjectRevision = async (repo: ProfessorDevelopmentRepository, s: Subject) => {
  if (s.subjectType === "idea") {
    const row = await one(repo, "ideas", s.subjectId);
    if (!row || String(row.payload.projectId) !== s.projectId) throw new Error("REVIEW_SUBJECT_NOT_FOUND");
    if (Number(row.revision ?? row.payload.revision ?? 0) !== s.subjectRevision || Number(row.payload.revision ?? row.revision ?? 0) !== s.subjectRevision)
      throw new Error("REVIEW_CYCLE_REVISION_MISMATCH");
    return row;
  }
  const row = await one(repo, "development_work_items", s.subjectId);
  if (row && (row.payload.projectId !== s.projectId || row.payload.type !== s.subjectType)) throw new Error("REVIEW_SUBJECT_SCOPE_MISMATCH");
  if (row && (row.revision !== s.subjectRevision || Number(row.payload.revision ?? row.revision) !== s.subjectRevision)) throw new Error("REVIEW_CYCLE_REVISION_MISMATCH");
  return row;
};
const currentReview = async (repo: ProfessorDevelopmentRepository, cycle: ReviewCycle, at: string) => {
  const workItem = await assertSubjectRevision(repo, cycle);
  if ((await latestCycle(repo, cycle))?.reviewCycleId !== cycle.reviewCycleId) throw new Error("REVIEW_CYCLE_REVISION_MISMATCH");
  const lock = await resolveStoredHumanLock(repo, cycle, at);
  return { workItem, lock };
};
const assertFresh = (cycle: ReviewCycle, snapshot: string) => {
  if (cycle.humanLockSnapshotDigest && cycle.humanLockSnapshotDigest !== snapshot) throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
};
const assertQuestionsResolved = async (repo: ProfessorDevelopmentRepository, subject: Subject) => {
  const questions = subject.subjectType === "pr" ? await rows(repo, "qa_questions", "project_id=?", [subject.projectId]) :
    await rows(repo, "qa_questions", "project_id=? AND task_id=?", [subject.projectId, subject.subjectId]);
  for (const { payload: question } of questions) {
    if (question.blocking !== true || (subject.subjectType === "pr" && question.prId !== subject.subjectId)) continue;
    if (question.status !== "answered" || !question.answerReceiptId || typeof question.answer !== "string" || !question.answer.trim())
      throw new Error("QA_BLOCKING_QUESTION_UNRESOLVED");
    if (typeof question.delegationId !== "string") continue;
    const answer = await assertFreshDelegation(repo, subject.projectId, question.delegationId);
    if (!question.replyId || question.replyId !== answer.latestReplyId || answer.status !== "completed" ||
        answer.workItemId !== question.taskId || answer.recipientPrincipalId !== question.targetId) throw new Error("QA_STALE_ANSWER");
  }
};
const historyFor = async (repo: ProfessorDevelopmentRepository, s: Subject) => {
  const reviews = (await subjectRows(repo, "review_records", s)).map(row => row.payload as unknown as ReviewRecord).reverse();
  const comments = (await subjectRows(repo, "review_comments", s)).map(row => row.payload as unknown as ReviewComment).reverse();
  const revisions = (await subjectRows(repo, "review_comment_revisions", s)).map(row => row.payload).reverse();
  return { reviews, comments, historyDigest: digest({ reviews, revisions }) };
};
const freshId = async (repo: ProfessorDevelopmentRepository, table: string, proposed: unknown, generated: string) => {
  if (proposed !== undefined) {
    if (typeof proposed !== "string" || proposed !== proposed.trim() || !proposed || proposed.length > 512) throw new Error("REVIEW_ID_INVALID");
    if (await one(repo, table, proposed)) throw new Error("REVIEW_ID_CONFLICT");
    return proposed;
  }
  let id = generated;
  for (let suffix = 1; await one(repo, table, id); suffix++) id = generated + ":" + suffix;
  return id;
};
const verifyAction = async (repo: ProfessorDevelopmentRepository, principal: Principal, cycle: ReviewCycle, input: Command,
  action: string, at: string, taskId?: string) => {
  if (principal.role !== "professor" || !principal.professorId) throw new Error("HUMAN_LOCK_ACTION_FORBIDDEN");
  const claim = await assertClaimedHumanAction(repo, input, principal.professorId, cycle, [action], at);
  if (taskId && claim.reworkTaskId !== taskId) throw new Error("HUMAN_LOCK_ACTION_REQUIRED");
};
const fenceRework = async (repo: ProfessorDevelopmentRepository, cycle: ReviewCycle, status: "blocked" | "cancelled", at: string,
  receiptId: string, except?: string, includeHumanActions = false) => {
  for (const row of await rows(repo, "review_rework_tasks", "review_cycle_id=? AND project_id=?", [cycle.reviewCycleId, cycle.projectId])) {
    if (row.id === except || !["assigned", "in_progress", "blocked"].includes(String(row.status)) ||
        row.payload.subjectId !== cycle.subjectId || row.payload.subjectType !== cycle.subjectType) continue;
    const payload = { ...row.payload, status, revision: Number(row.revision ?? 1) + 1, updatedAt: at, cancellationReceiptId: receiptId };
    if (typeof row.payload.delegationId === "string" && !row.payload.delegationReplyId && (!row.payload.actionRequestId || includeHumanActions)) {
      await cancelDelegation(repo, row.payload.delegationId, cycle.projectId, at, "Rework " + status + " by " + receiptId);
    }
    await repo.saveReviewReworkTask(entity(row.id, payload, status, at));
  }
};
export const cancelReviewRework = (repo: ProfessorDevelopmentRepository, cycle: ReviewCycle, receiptId: string, at: string) =>
  fenceRework(repo, cycle, "cancelled", at, receiptId, undefined, true);

export async function saveReviewHandoff(repository: ProfessorDevelopmentRepository, outcome: ReviewOutcomeResult,
    recommendations: ReviewComment[], at: string, source?: Upstream, history: ReviewRecord[] = []) {
  const { review, cycle: current } = outcome;
  const { reviewReceiptId } = review;
  const p = { principalId: review.reviewerPrincipalId, principalKind: review.reviewerKind };
  if (outcome.humanReviewBlocker) {
    const blocker = outcome.humanReviewBlocker;
    await fenceRework(repository, current, "blocked", at, reviewReceiptId);
    blocker.delegationId = await handOff(repository, current, p, { principalId: "foreman", principalKind: "foreman" },
      "review.handoff:" + blocker.blockerId, JSON.stringify({ ...blocker, review, historyDigest: review.historyDigest }),
      "review.handoff", at, source);
    await repository.saveHumanReviewBlocker(entity(blocker.blockerId, {
      ...blocker, subjectRevision: current.subjectRevision, historyDigest: review.historyDigest, publisherForkDigest: current.publisherForkDigest,
      runSnapshotDigest: current.runSnapshotDigest, receiptIds: [...history, review].map(item => item.reviewReceiptId),
    }, blocker.state, at));
  }
  if (outcome.reworkTask) {
    const task = outcome.reworkTask;
    task.delegationId = await handOff(repository, current, p, { principalId: task.assignedPrincipalId, principalKind: task.publisherKind },
      "review.rework:" + task.reworkTaskId, JSON.stringify({ ...task, recommendations, reviewReceiptId }), "review.rework", at, source);
    await repository.saveReviewReworkTask(entity(task.reworkTaskId, { ...task }, task.status, at));
  }
}

// Only editorial changes can be made here. Routing, labels, approvals, status and ancestry are host-owned.
const revisionPatch = (row: PersistedEntity | undefined, previous: ReviewCycle, target: number, input: Command, at: string) => {
  if (target !== previous.subjectRevision + 1) throw new Error("REVIEW_NEW_REVISION_REQUIRED");
  if (!row) {
    if (typeof input.artifactDigest !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(input.artifactDigest)) throw new Error("REVIEW_ARTIFACT_REQUIRED");
    return { patchDigest: String(input.patchDigest ?? ""), artifactDigest: input.artifactDigest };
  }
  if (!input.patch || typeof input.patch !== "object" || Array.isArray(input.patch)) throw new Error("REVIEW_PATCH_REQUIRED");
  const patch = input.patch as Command;
  const fields = Object.keys(patch);
  if (fields.some(field => !["title", "description"].includes(field) || typeof patch[field] !== "string" ||
      !(patch[field] as string).trim() || (patch[field] as string).length > (field === "title" ? 512 : 20000)) ||
      !fields.some(field => patch[field] !== row.payload[field])) throw new Error("REVIEW_PATCH_INVALID");
  const payload = { ...row.payload, ...patch, status: "suspend", revision: target, updatedAt: at };
  return { nextItem: entity(row.id, payload, payload.status, at), patchDigest: digest(patch), artifactDigest: digest(payload) };
};
const saveRevision = async (repo: ProfessorDevelopmentRepository, previous: ReviewCycle, cycle: ReviewCycle,
  change: ReturnType<typeof revisionPatch>, actor: ReviewPrincipal, receiptId: string, at: string, taskId?: string, actionRequestId?: unknown) => {
  const pending = await rows(repo, "human_review_blockers", "project_id=? AND review_cycle_id=? AND state=?", [previous.projectId, previous.reviewCycleId, "pending"]);
  if (pending.length) {
    const action = typeof actionRequestId === "string" ? (await repo.get("human_lock_action_requests", actionRequestId))?.payload : undefined;
    if (!action || action.reviewCycleId !== previous.reviewCycleId || action.requestedByPrincipalKind !== "human" ||
        !action.requestedByPrincipalId || !action.receiptId) throw new Error("HUMAN_REVIEW_REQUIRED");
    for (const blocker of pending) {
      const human = { principalId: String(action.requestedByPrincipalId), principalKind: "human" };
      const resolved = resolveHumanReviewBlocker(blocker.payload as unknown as HumanReviewBlocker, human, at);
      const transition = { actionRequestId, humanDecisionReceiptId: action.receiptId, receiptId, targetCycleId: cycle.reviewCycleId };
      if (resolved.delegationId) await cancelDelegation(repo, resolved.delegationId, previous.projectId, at, "Human-directed revision " + receiptId);
      await repo.saveHumanReviewBlocker(entity(blocker.id, { ...resolved, ...transition, userPrincipalId: human.principalId, revision: Number(blocker.payload.revision ?? 1) + 1 }, resolved.state, at));
      await audit(repo, human, "review.blocker.revised", previous.projectId, blocker.id, receiptId, transition, at);
    }
  }
  if (change.nextItem) {
    const source = await assertSubjectRevision(repo, previous);
    await repo.saveWorkItem(change.nextItem);
    await repo.saveWorkItemEvent(entity("review-revision:" + receiptId, {
      workItemId: cycle.subjectId, projectId: cycle.projectId, eventType: "review.revised", actor, receiptId,
      sourceCycleId: previous.reviewCycleId, reviewCycleId: cycle.reviewCycleId, sourceRevision: previous.subjectRevision,
      targetRevision: cycle.subjectRevision, previous: source?.payload, next: change.nextItem.payload,
      patchDigest: change.patchDigest, artifactDigest: change.artifactDigest, createdAt: at,
    }, "completed", at));
  }
  await fenceRework(repo, previous, "cancelled", at, receiptId, taskId);
  if (previous.delegationId && !previous.delegationReplyId) await cancelDelegation(repo, previous.delegationId, previous.projectId, at, "Superseded by " + cycle.reviewCycleId);
  const revised = { ...previous, status: "revised", revision: (previous.revision ?? 1) + 1, updatedAt: at };
  await repo.saveReviewCycle(entity(previous.reviewCycleId, revised, revised.status, at));
  await repo.saveReviewCycle(entity(cycle.reviewCycleId, { ...cycle }, cycle.status, at));
};
const freezeNext = async (repo: ProfessorDevelopmentRepository, next: ReviewCycle, previous: ReviewCycle, artifactDigest: string, snapshot: string) => {
  const reviewerPrincipalId = previous.reviewerPrincipalId ?? previous.publisherPrincipalId;
  const reviewerForkDigest = await hostReviewerForkDigest(repo, reviewerPrincipalId, next.projectId, next.subjectType, next.subjectId, next.subjectRevision, snapshot);
  const { historyDigest } = await historyFor(repo, previous);
  return { ...next, revision: 1, artifactDigest, historyDigest, reviewerPrincipalId, reviewerForkDigest, humanLockSnapshotDigest: snapshot,
    criteria: previous.criteria, criteriaDigest: previous.criteria === undefined ? previous.criteriaDigest : hostReviewCriteriaDigest({ ...next, criteria: previous.criteria }) };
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
  const reviewReceipt = /^\/review\/receipts\/([^/]+)$/.exec(relative);
  const expertRevision = /^\/review\/expert-meetings\/([^/]+)\/revise$/.exec(relative);
  if (!(expertRevision || reviewReceipt || comments || commentSubject || reply || comment || cycle || cycleAction || subjectHistory || rework || reworkAction || blocker)) return undefined;
  const input = method === "GET" ? {} : await bodyOf(request);
  const commandDigest = digest({ relative, method, input, actor: p });
  const requestId = requestIdOf(input) ?? randomUuid();
  const execute = async (repository: ProfessorDevelopmentRepository): Promise<Response> => {
    const prior = async (projectId: string, activeSnapshot?: string) => {
      if (!requestIdOf(input)) return;
      const saved = (await rows(repository, "review_receipts", "project_id=?", [projectId]))
        .find(row => row.payload.requestId === requestId && row.payload.principalId === p.principalId);
      if (!saved) return;
      if (saved.payload.commandDigest !== commandDigest) return fail(respond, "REVIEW_REQUEST_ID_CONFLICT", 409);
      if (activeSnapshot && saved.payload.humanLockSnapshotDigest !== activeSnapshot) return fail(respond, "HUMAN_LOCK_SNAPSHOT_STALE", 409);
      return json(respond, { ...(saved.payload.result as Command), receiptId: saved.id, receipt: saved.payload, idempotent: true });
    };
    const receipt = async (operation: string, subject: Subject & { reviewCycleId?: string }, result: Command, extra: Command = {}, id?: string) => {
      const receiptId = await freshId(repository, "review_receipts", id, "review-receipt:" + uuid());
      const payload = { ...extra, ...(extra.actionRequestId ? { actionGeneration: input.generation } : {}), requestId, commandDigest, ...p, operation, result, receiptId, projectId: subject.projectId,
        subjectType: subject.subjectType, subjectId: subject.subjectId, subjectRevision: subject.subjectRevision,
        reviewCycleId: subject.reviewCycleId, createdAt: now() };
      const value = { ...payload, receiptDigest: digest(payload) };
      await repository.saveReviewReceipt(entity(receiptId, value, "completed", now()));
      return value;
    };
    if (expertRevision) {
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const meeting = (await one(repository, "expert_meetings", decodeURIComponent(expertRevision[1]!)))?.payload as unknown as ExpertMeeting;
      if (!meeting) return fail(respond, "EXPERT_MEETING_NOT_FOUND", 404);
      const projectId = meeting.projectId;
      if (!projectId || !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      if (principal.role !== "professor" || !principal.professorId || !meeting.participants.some(part => part.professorId === principal.professorId)) return fail(respond, "EXPERT_MEETING_PARTICIPANT_REQUIRED", 403);
      const replay = await prior(projectId); if (replay) return replay;
      const previousRow = await one(repository, "review_cycles", String(input.previousCycleId ?? input.reviewCycleId ?? ""));
      if (!previousRow) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404);
      const previous = previousRow.payload as unknown as ReviewCycle;
      if (previous.projectId !== projectId || (meeting.workItemId && meeting.workItemId !== previous.subjectId)) return fail(respond, "EXPERT_MEETING_SUBJECT_MISMATCH", 409);
      const { workItem, lock } = await currentReview(repository, previous, now());
      if (workItem && meeting.workItemId !== previous.subjectId) return fail(respond, "EXPERT_MEETING_SUBJECT_MISMATCH", 409);
      assertFresh(previous, lock.snapshotDigest);
      if (lock.locked || input.actionRequestId) await verifyAction(repository, principal, previous, input, "expert_modify_requested", now());
      const decisions = await rows(repository, "expert_meeting_decision_receipts", "meeting_id=?", [meeting.id]);
      const approved = decisions.find(row => row.payload.meetingId === meeting.id && row.id.startsWith("meeting-decision:" + meeting.id + ":") &&
        (!row.payload.outcome || row.payload.outcome === "approve") && (!row.payload.projectId || row.payload.projectId === projectId) &&
        (!workItem || (row.payload.workItemId === previous.subjectId && row.payload.workItemRevision === previous.subjectRevision)) &&
        (!lock.locked || (row.payload.humanLockSnapshotDigest === lock.snapshotDigest && row.payload.actionRequestId === input.actionRequestId &&
          row.payload.claimedByProfessorId === principal.professorId)));
      if (!approved) return fail(respond, "EXPERT_MEETING_DECISION_RECEIPT_REQUIRED", 409);
      const targetRevision = Number(input.targetRevision);
      const change = revisionPatch(workItem, previous, targetRevision, input, now());
      const result = createExpertMeetingRevision(meeting, previous, {
        meetingId: meeting.id, projectId, subjectType: (input.subjectType ?? previous.subjectType) as ReviewSubjectType,
        subjectId: String(input.subjectId ?? previous.subjectId), sourceRevision: previous.subjectRevision, targetRevision,
        changedBy: p, changedByProfessor: principal.professorId, participantForkDigests: meeting.participants.map(part => part.fork.immutableDigest),
        decisionReceiptId: approved.id, patchDigest: change.patchDigest, artifactDigest: change.artifactDigest,
        commentBody: String(input.commentBody ?? input.body ?? ""), createdAt: now(),
      });
      const nextLock = await resolveStoredHumanLock(repository, result.cycle, now(), change.nextItem?.payload as DevelopmentWorkItem | undefined);
      const next = await freezeNext(repository, result.cycle, previous, change.artifactDigest, nextLock.snapshotDigest);
      const action = await actionSource(repository, input.actionRequestId);
      const meetingSource = typeof approved.payload.delegationId === "string" ? {
        delegationId: approved.payload.delegationId, delegationReplyId: approved.payload.delegationReplyId as string | undefined,
      } : action;
      if (previous.assignedReviewerId) await assignReviewer(repository, next, p, previous.assignedReviewerId, now(), meetingSource);
      await saveRevision(repository, previous, next, change, p, result.receipt.receiptId, now(), undefined, input.actionRequestId);
      const note = result.comment;
      await repository.saveReviewComment(entity(note.commentId, { ...note }, note.status, now()));
      await repository.saveReviewCommentRevision(entity(note.commentId + ":r1", { ...note }, note.status, now()));
      const output = { comment: note, cycle: next };
      const { receiptDigest: expertReceiptDigest, ...expertReceipt } = result.receipt;
      const saved = await receipt("review.expert.revise", next, output, {
        ...expertReceipt, expertReceiptDigest, actionRequestId: input.actionRequestId,
        ...meetingSource, actionDelegationId: action.delegationId, targetDelegationId: next.delegationId,
      }, result.receipt.receiptId);
      await audit(repository, p, "review.expert.revise", projectId, meeting.id, saved.receiptId, { requestId, targetRevision, actionRequestId: input.actionRequestId }, now());
      return json(respond, { ...output, receipt: saved, receiptId: saved.receiptId }, 201);
    }
    if (reviewReceipt) {
      if (method !== "GET") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const row = await one(repository, "review_receipts", decodeURIComponent(reviewReceipt[1]!));
      if (!row) return fail(respond, "REVIEW_RECEIPT_NOT_FOUND", 404);
      const payload = row.payload as Record<string, unknown>;
      if (!scoped(principal, String(payload.projectId ?? ""))) return fail(respond, "FORBIDDEN_SCOPE", 403);
      return json(respond, { receipt: payload });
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
        const filtered = qRows.filter(row => { const value = row.payload as Record<string, unknown>; const projectId = String(value.projectId ?? ""); if (requestedProject && projectId !== requestedProject) return false; if (!requestedProject && principal.scoped && !scoped(principal, projectId)) return false; if (q.get("reviewCycleId") && value.reviewCycleId !== q.get("reviewCycleId")) return false; if (author && value.authorPrincipalId !== author) return false; if (status && value.status !== status) return false; if (from && String(value.createdAt ?? "") < from) return false; if (to && String(value.createdAt ?? "") > to) return false; return true; });
        const cursor = decodeReviewCursor(q.get("cursor"));
        if (q.get("cursor") && !cursor) return fail(respond, "REVIEW_CURSOR_INVALID", 400);
        const ordered = filtered.sort((left, right) => {
          const leftPayload = left.payload as Record<string, unknown>; const rightPayload = right.payload as Record<string, unknown>;
          const byTime = String(leftPayload.createdAt ?? left.createdAt).localeCompare(String(rightPayload.createdAt ?? right.createdAt));
          return byTime || String(leftPayload.commentId ?? left.id).localeCompare(String(rightPayload.commentId ?? right.id));
        });
        const offset = Math.max(0, Number(q.get("offset") ?? 0) || 0); const limit = Math.min(200, Math.max(1, Number(q.get("limit") ?? 50) || 50));
        const afterCursor = cursor ? ordered.findIndex(row => {
          const payload = row.payload as Record<string, unknown>; const createdAt = String(payload.createdAt ?? row.createdAt); const id = String(payload.commentId ?? row.id);
          return createdAt > cursor.createdAt || (createdAt === cursor.createdAt && id > cursor.id);
        }) : 0;
        const start = cursor ? (afterCursor < 0 ? ordered.length : afterCursor) : offset;
        const page = ordered.slice(start, start + limit);
        const last = page.at(-1); const lastPayload = last?.payload as Record<string, unknown> | undefined;
        const nextCursor = last && start + page.length < ordered.length ? encodeReviewCursor(String(lastPayload?.createdAt ?? last.createdAt), String(lastPayload?.commentId ?? last.id)) : undefined;
        return json(respond, { comments: page.map(row => row.payload), nextOffset: cursor ? undefined : (offset + limit < ordered.length ? offset + limit : undefined), nextCursor });
      }
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const parentId = reply ? decodeURIComponent(reply[1]!) : typeof input.parentCommentId === "string" ? input.parentCommentId : undefined;
      const parent = parentId ? (await one(repository, "review_comments", parentId))?.payload : undefined;
      if (parentId && !parent) return fail(respond, "REVIEW_PARENT_COMMENT_NOT_FOUND", 404);
      const projectId = String(input.projectId ?? parent?.projectId ?? "");
      if (!projectId || !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const replay = await prior(projectId); if (replay) return replay;
      const subject = { projectId, subjectType: (subjectType ?? input.subjectType ?? parent?.subjectType) as ReviewSubjectType,
        subjectId: String(subjectId ?? input.subjectId ?? parent?.subjectId ?? ""), subjectRevision: Number(input.subjectRevision ?? parent?.subjectRevision) };
      const reviewCycleId = typeof input.reviewCycleId === "string" ? input.reviewCycleId : parent?.reviewCycleId as string | undefined;
      const matches = (value?: Command) => value && value.projectId === projectId && value.subjectType === subject.subjectType &&
        value.subjectId === subject.subjectId && value.subjectRevision === subject.subjectRevision;
      if (reviewCycleId && !matches((await one(repository, "review_cycles", reviewCycleId))?.payload)) return fail(respond, "REVIEW_CYCLE_SCOPE_MISMATCH", 409);
      if (parent && (!matches(parent) || parent.reviewCycleId !== reviewCycleId)) return fail(respond, "REVIEW_PARENT_COMMENT_SCOPE_MISMATCH", 409);
      if (!reviewCycleId && !parent) await assertSubjectRevision(repository, subject);
      const commentId = await freshId(repository, "review_comments", input.commentId, "comment:" + uuid());
      const created = createReviewComment({ ...subject, commentId, author: p, reviewCycleId, parentCommentId: parentId, body: String(input.body ?? ""), createdAt: now() });
      await repository.saveReviewComment(entity(created.commentId, { ...created }, created.status, now()));
      await repository.saveReviewCommentRevision(entity(created.commentId + ":r1", { ...created }, created.status, now()));
      const { receiptId } = await receipt(parent ? "comment.reply" : "comment.create", created, { comment: created });
      await audit(repository, p, parent ? "review.comment.reply" : "review.comment.create", projectId, created.commentId, receiptId, { requestId, revision: created.revision }, now());
      return json(respond, { comment: created, receiptId }, 201);
    }
    if (comment) {
      const id = decodeURIComponent(comment[1]!); const current = await one(repository, "review_comments", id); if (!current) return fail(respond, "REVIEW_COMMENT_NOT_FOUND", 404);
      if (method === "GET") {
        const currentComment = current.payload as unknown as ReviewComment;
        if (!scoped(principal, currentComment.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
        return json(respond, { comment: current.payload, revisions: await rows(repository, "review_comment_revisions", "comment_id=?", [id]) });
      }
      if (method !== "PATCH") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const previous = current.payload as unknown as ReviewComment;
      if (!scoped(principal, previous.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const replay = await prior(previous.projectId); if (replay) return replay;
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== previous.revision) return fail(respond, "REVIEW_COMMENT_REVISION_CONFLICT", 409);
      if (previous.authorPrincipalId !== p.principalId && principal.role !== "admin" && principal.role !== "foreman") return fail(respond, "REVIEW_COMMENT_AUTHOR_REQUIRED", 403);
      const requestedStatus = input.status === "active" || input.status === "resolved" || input.status === "deleted" ? input.status : undefined;
      let next: ReviewComment;
      if (requestedStatus && input.body === undefined) next = setReviewCommentStatus(previous, requestedStatus, p, now());
      else {
        const edited = editReviewComment(previous, { body: String(input.body ?? previous.body), editor: p, updatedAt: now() });
        next = requestedStatus ? { ...edited, status: requestedStatus } : edited;
      }
      await repository.saveReviewCommentRevision(entity(`${id}:r${next.revision}`, next as unknown as Record<string, unknown>, next.status, now()));
      await repository.saveReviewComment(entity(id, next as unknown as Record<string, unknown>, next.status, now()));
      const { receiptId } = await receipt("comment.edit", next, { comment: next });
      await audit(repository, p, "review.comment.edit", previous.projectId, id, receiptId, { requestId, beforeRevision: previous.revision, afterRevision: next.revision }, now());
      return json(respond, { comment: next, receiptId });
    }
    if (cycle && !cycleAction) {
      if (method === "GET") {
        const id = cycle[1] ? decodeURIComponent(cycle[1]) : "";
        if (!id) {
          const projectId = new URL(request.url).searchParams.get("projectId") ?? "";
          if (projectId && !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
          const list = await rows(repository, "review_cycles", projectId ? "project_id=?" : "1=1", projectId ? [projectId] : []);
          return json(respond, { cycles: list.filter(item => scoped(principal, String(item.payload.projectId))).map(item => item.payload) });
        }
        const row = await one(repository, "review_cycles", id);
        if (!row) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404);
        const current = row.payload as unknown as ReviewCycle;
        if (!scoped(principal, current.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
        const { snapshotDigest } = await resolveStoredHumanLock(repository, current, now());
        return json(respond, { cycle: current, snapshotDigest });
      }
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      if (cycle[1]) return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const projectId = String(input.projectId ?? "");
      if (!projectId || !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const subject = { projectId, subjectType: input.subjectType as ReviewSubjectType, subjectId: String(input.subjectId ?? ""), subjectRevision: Number(input.subjectRevision) };
      const workItem = await assertSubjectRevision(repository, subject);
      const replay = await prior(projectId); if (replay) return replay;
      const previous = await latestCycle(repository, subject);
      if ((previous && !canStartNewReviewCycle(previous, subject.subjectRevision)) ||
          (input.previousCycleId !== undefined && previous?.reviewCycleId !== input.previousCycleId)) return fail(respond, "REVIEW_NEW_REVISION_REQUIRED", 409);
      if (previous && !workItem && previous.status === "human_review_required") return fail(respond, "HUMAN_REVIEW_REQUIRED", 409);
      const lock = await resolveStoredHumanLock(repository, subject, now());
      const reviewCycleId = await freshId(repository, "review_cycles", input.reviewCycleId, "review-cycle:" + uuid());
      const publisher = workItem?.payload.assigneeProfessorId ? { principalId: String(workItem.payload.assigneeProfessorId), principalKind: "agent" } : p;
      const fork = (id: string) => hostReviewerForkDigest(repository, id, projectId, subject.subjectType, subject.subjectId, subject.subjectRevision, lock.snapshotDigest);
      const publisherForkDigest = await fork(publisher.principalId);
      const runSnapshotDigest = digest({ publisher, publisherForkDigest, subject, reviewCycleId, snapshot: lock.snapshotDigest, workItem: workItem?.payload });
      const criteria = input.criteria ?? workItem?.payload.acceptanceCriteria ?? { kind: "default-review-contract" };
      const created: ReviewCycle = {
        ...createReviewCycle({ ...subject, reviewCycleId, publisher, publisherForkDigest, runSnapshotDigest,
          criteriaDigest: hostReviewCriteriaDigest({ ...subject, criteria }), reviewerForkDigest: await fork(p.principalId),
          previousCycleId: previous?.reviewCycleId, createdAt: now() }),
        revision: 1, reviewerPrincipalId: p.principalId, criteria, humanLockSnapshotDigest: lock.snapshotDigest,
        historyDigest: (await historyFor(repository, subject)).historyDigest,
      };
      const reviewerId = typeof input.reviewerPrincipalId === "string" ? input.reviewerPrincipalId.trim() : "";
      if (reviewerId && reviewerId !== p.principalId &&
          (principal.role !== "professor" || await one(repository, "professor_agents", reviewerId))) {
        await assignReviewer(repository, created, p, reviewerId, now());
      }
      await repository.saveReviewCycle(entity(created.reviewCycleId, { ...created }, created.status, now()));
      const { receiptId } = await receipt("review.cycle.create", created, { cycle: created }, { delegationId: created.delegationId });
      await audit(repository, p, "review.cycle.create", projectId, created.reviewCycleId, receiptId, { requestId, revision: 1 }, now());
      return json(respond, { cycle: created, receiptId }, 201);
    }
    if (cycleAction) {
      const cycleId = decodeURIComponent(cycleAction[1]!);
      const row = await one(repository, "review_cycles", cycleId);
      if (!row) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404);
      const current = row.payload as unknown as ReviewCycle;
      if (!scoped(principal, current.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const records = async (table: string) => (await rows(repository, table, "review_cycle_id=? AND project_id=?", [cycleId, current.projectId])).map(item => item.payload);
      if (cycleAction[2] === "history") return json(respond, { cycle: current, snapshotDigest: (await resolveStoredHumanLock(repository, current, now())).snapshotDigest, reviews: await records("review_records"), comments: await records("review_comments"), rework: await records("review_rework_tasks") });
      if (cycleAction[2] === "rework") return json(respond, { rework: await records("review_rework_tasks") });
      if (cycleAction[2] === "blocker") return json(respond, { blockers: await records("human_review_blockers") });
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      if (Number(input.subjectRevision ?? current.subjectRevision) !== current.subjectRevision ||
          Number(input.workItemRevision ?? current.subjectRevision) !== current.subjectRevision) return fail(respond, "REVIEW_CYCLE_REVISION_MISMATCH", 409);
      const { lock, workItem } = await currentReview(repository, current, now());
      if (input.snapshotDigest !== undefined && input.snapshotDigest !== lock.snapshotDigest) return fail(respond, "HUMAN_LOCK_SNAPSHOT_STALE", 409);
      if (input.snapshotDigest === undefined) assertFresh(current, lock.snapshotDigest);
      if (input.decision === "accepted" && (!lock.locked || lock.approved)) await assertQuestionsResolved(repository, current);
      const replay = await prior(current.projectId, lock.snapshotDigest); if (replay) return replay;
      const decision = String(input.decision ?? "in_review") as ReviewDecision;
      if (!isReviewSubmission(decision)) return fail(respond, "REVIEW_DECISION_INVALID");
      if (input.actionRequestId) await verifyAction(repository, principal, current, input, "qa_review_requested", now());
      const baseForkDigest = await hostReviewerForkDigest(repository, p.principalId, current.projectId, current.subjectType, current.subjectId, current.subjectRevision, lock.snapshotDigest);
      const reviewerForkDigest = input.actionRequestId || lock.approvalReceiptId ?
        digest({ baseForkDigest, actionRequestId: input.actionRequestId, humanDecisionReceiptId: lock.approvalReceiptId }) : baseForkDigest;
      const criteriaDigest = current.criteriaDigest;
      const duplicate = (await rows(repository, "review_records", "review_cycle_id=? AND subject_revision=? AND reviewer_fork_digest=? AND criteria_digest=?", [cycleId, current.subjectRevision, reviewerForkDigest, criteriaDigest]))[0];
      if (duplicate) {
        const saved = await one(repository, "review_receipts", String(duplicate.payload.reviewReceiptId));
        if (duplicate.payload.humanLockSnapshotDigest && duplicate.payload.humanLockSnapshotDigest !== lock.snapshotDigest) return fail(respond, "HUMAN_LOCK_SNAPSHOT_STALE", 409);
        return json(respond, { ...(saved?.payload.result as Command), review: duplicate.payload, receipt: saved?.payload, receiptId: duplicate.payload.reviewReceiptId, idempotent: true });
      }
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== Number(row.revision ?? 1)) return fail(respond, "REVIEW_CYCLE_REVISION_CONFLICT", 409);
      if (current.validFailureCount >= 3 && !input.actionRequestId && !(lock.approved && decision === "accepted")) return fail(respond, "HUMAN_REVIEW_REQUIRED", 409);
      if (current.status === "accepted" && current.humanLockSnapshotDigest === lock.snapshotDigest) return fail(respond, "REVIEW_ALREADY_ACCEPTED", 409);
      const operationalFailure = isOperationalReviewFailure(input.operationalFailureKind);
      if (input.operationalFailureKind !== undefined && !operationalFailure) return fail(respond, "REVIEW_OPERATIONAL_FAILURE_INVALID");
      const advisory = (lock.locked && (!lock.approved || decision !== "accepted")) || !!input.actionRequestId;
      if (!advisory && decision === "accepted" && current.assignedReviewerId && current.assignedReviewerId !== p.principalId)
        return fail(respond, "REVIEW_ASSIGNEE_REQUIRED", 403);
      if (!advisory && !lock.approved && decision === "accepted" &&
          (await records("review_rework_tasks")).some(task => ["assigned", "in_progress", "blocked"].includes(String(task.status))))
        return fail(respond, "REVIEW_REWORK_REQUIRED", 409);
      const history = await historyFor(repository, current);
      const reviewId = await freshId(repository, "review_records", input.reviewId, "review:" + uuid());
      const reviewReceiptId = await freshId(repository, "review_receipts", undefined, "review-receipt:" + uuid());
      const review = {
        ...createReviewRecord({
          reviewId, cycle: current, reviewer: p, reviewerForkDigest, criteriaDigest, workItemRevision: workItem?.revision,
          previousReviewId: history.reviews.at(-1)?.reviewId, decision,
          recommendationCommentIds: Array.isArray(input.recommendationCommentIds) ? input.recommendationCommentIds.filter((v): v is string => typeof v === "string") : [],
          reviewReceiptId, reviewReceiptDigest: digest({ reviewId, reviewReceiptId, cycleId, decision, subjectRevision: current.subjectRevision,
            reviewerForkDigest, criteriaDigest, operationalFailureKind: input.operationalFailureKind, advisory, humanLockSnapshotDigest: lock.snapshotDigest,
            historyDigest: history.historyDigest, recommendationCommentIds: input.recommendationCommentIds, actionRequestId: input.actionRequestId }),
          operationalFailure, advisory, advisoryKind: ["risk", "blocking_concern", "proposed_change", "evidence_request", "test_request"].includes(String(input.advisoryKind))
            ? String(input.advisoryKind) : "recommendation", humanLockSnapshotDigest: lock.snapshotDigest, createdAt: now(),
        }),
        historyDigest: history.historyDigest, actionRequestId: input.actionRequestId, actionGeneration: input.generation,
        humanDecisionReceiptId: lock.approvalReceiptId, operationalFailureKind: input.operationalFailureKind,
      };
      const recommendations = history.comments.filter(note => review.recommendationCommentIds.includes(note.commentId));
      if (input.actionRequestId && (!recommendations.length || recommendations.some(note =>
        note.authorPrincipalId !== p.principalId || note.reviewCycleId !== cycleId))) return fail(respond, "HUMAN_LOCK_ACTION_EVIDENCE_INVALID", 409);
      if (recommendations.length !== review.recommendationCommentIds.length) return fail(respond, "REVIEW_RECOMMENDATION_NOT_FOUND", 409);
      const outcome = applyReviewOutcome({ ...current, reviewerPrincipalId: p.principalId, reviewerForkDigest, humanLockSnapshotDigest: lock.snapshotDigest },
        review, history.reviews, history.comments, now());
      const advisoryAction = await actionSource(repository, input.actionRequestId);
      const assigned = current.assignedReviewerId === p.principalId && current.delegationId && !current.delegationReplyId && !input.actionRequestId;
      const source: Upstream = input.actionRequestId ? advisoryAction : assigned ? { delegationId: current.delegationId } : {};
      if (assigned && source.delegationId) {
        await assertFreshDelegation(repository, current.projectId, source.delegationId);
        const reply = await finishDelegation(repository, source.delegationId, {
          originalBody: JSON.stringify({ decision: review.decision, advisoryDecision: review.advisoryDecision, recommendations }),
          structuredResult: review, evidence: [{ reviewId, reviewReceiptId, reviewerForkDigest, criteriaDigest }],
        }, now());
        source.delegationReplyId = reply.replyId;
        outcome.cycle.delegationReplyId = reply.replyId;
      }
      Object.assign(review, source);
      if (lock.locked && advisory && ["human_approved", "human_rejected"].includes(current.status)) {
        outcome.cycle.status = current.status;
        outcome.reworkTask = undefined;
      }
      if (current.validFailureCount >= 3 && !lock.approved) {
        // Requested opinions may still be collected, but never restart a stopped cycle.
        outcome.cycle.status = "human_review_required";
        outcome.humanReviewBlocker = undefined;
        outcome.reworkTask = undefined;
      }
      await saveReviewHandoff(repository, outcome, recommendations, now(), source, history.reviews);
      await repository.saveReviewRecord(entity(review.reviewId, review, review.decision, now()));
      await repository.saveReviewCycle(entity(cycleId, { ...outcome.cycle }, outcome.cycle.status, now()));
      const output = { cycle: outcome.cycle, review, blocker: outcome.humanReviewBlocker, rework: outcome.reworkTask };
      const saved = await receipt("review.submit", current, output, {
        ...review, targetDelegationId: outcome.reworkTask?.delegationId ?? outcome.humanReviewBlocker?.delegationId,
      }, review.reviewReceiptId);
      await audit(repository, p, "review.submit", review.projectId, review.reviewId, review.reviewReceiptId,
        { requestId, subjectRevision: review.subjectRevision, decision: review.decision, validFailure: review.validFailure }, now());
      return json(respond, { ...output, receipt: saved, receiptId: review.reviewReceiptId }, 201);
    }
    if (subjectHistory) {
      const subjectType = decodeURIComponent(subjectHistory[1]!); const subjectId = decodeURIComponent(subjectHistory[2]!); const projectId = new URL(request.url).searchParams.get("projectId") ?? "";
      if (projectId && !scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const visible = <T extends { payload: unknown }>(items: T[]) => items.map(item => item.payload).filter((value: any) => (!projectId || value?.projectId === projectId) && scoped(principal, String(value?.projectId ?? "")));
      return json(respond, { comments: visible(await rows(repository, "review_comments", "subject_type=? AND subject_id=?", [subjectType, subjectId])), cycles: visible(await rows(repository, "review_cycles", "subject_type=? AND subject_id=?", [subjectType, subjectId])), reviews: visible(await rows(repository, "review_records", "subject_type=? AND subject_id=?", [subjectType, subjectId])), rework: visible(await rows(repository, "review_rework_tasks", "subject_type=? AND subject_id=?", [subjectType, subjectId])) });
    }
    if (reworkAction) {
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const taskRow = await one(repository, "review_rework_tasks", decodeURIComponent(reworkAction[1]!));
      if (!taskRow) return fail(respond, "REWORK_NOT_FOUND", 404);
      const task = taskRow.payload as unknown as ReworkTask & { actionRequestId?: string; humanLockReceiptId?: string };
      if (!scoped(principal, task.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const replay = await prior(task.projectId); if (replay) return replay;
      const cycleRow = await one(repository, "review_cycles", task.reviewCycleId);
      if (!cycleRow) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404);
      const previous = cycleRow.payload as unknown as ReviewCycle;
      if (previous.projectId !== task.projectId || previous.subjectType !== task.subjectType || previous.subjectId !== task.subjectId ||
          previous.subjectRevision !== task.subjectRevision) return fail(respond, "REWORK_SCOPE_MISMATCH", 409);
      const { workItem, lock } = await currentReview(repository, previous, now());
      if (task.assignedPrincipalId !== p.principalId && (lock.locked || !["foreman", "admin"].includes(principal.role ?? ""))) return fail(respond, "REWORK_ASSIGNEE_REQUIRED", 403);
      if (task.actionRequestId || task.humanLockReceiptId) {
        if (task.actionRequestId !== input.actionRequestId) return fail(respond, "HUMAN_LOCK_ACTION_REQUIRED", 409);
        await verifyAction(repository, principal, previous, input, "rework_requested", now(), task.reworkTaskId);
      } else {
        if (previous.validFailureCount >= 3) return fail(respond, "HUMAN_REVIEW_REQUIRED", 409);
        assertFresh(previous, lock.snapshotDigest);
      }
      if (!["assigned", "in_progress"].includes(task.status) || ["accepted", "human_approved"].includes(previous.status)) return fail(respond, "REWORK_TASK_NOT_RESUBMITTABLE", 409);
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== taskRow.revision) return fail(respond, "REWORK_REVISION_CONFLICT", 409);
      const subjectRevision = Number(input.subjectRevision);
      const change = revisionPatch(workItem, previous, subjectRevision, input, now());
      const submitted = createReviewCycle({
        subjectType: previous.subjectType, subjectId: previous.subjectId, projectId: previous.projectId, subjectRevision,
        publisher: { principalId: previous.publisherPrincipalId, principalKind: previous.publisherKind },
        publisherForkDigest: previous.publisherForkDigest, runSnapshotDigest: previous.runSnapshotDigest, criteriaDigest: previous.criteriaDigest,
        reviewerForkDigest: previous.reviewerForkDigest, previousCycleId: previous.reviewCycleId, createdAt: now(),
      });
      const nextLock = await resolveStoredHumanLock(repository, submitted, now(), change.nextItem?.payload as DevelopmentWorkItem | undefined);
      const next = await freezeNext(repository, submitted, previous, change.artifactDigest, nextLock.snapshotDigest);
      const source = task.actionRequestId ? await actionSource(repository, task.actionRequestId) : { delegationId: task.delegationId, delegationReplyId: task.delegationReplyId };
      if (task.delegationId && !task.actionRequestId && task.assignedPrincipalId !== p.principalId) {
        await cancelDelegation(repository, task.delegationId, task.projectId, now(), "Revised by " + p.principalId);
      } else if (task.delegationId && !task.actionRequestId) {
        await assertFreshDelegation(repository, task.projectId, task.delegationId);
        const reply = await finishDelegation(repository, task.delegationId, {
          originalBody: JSON.stringify(input.patch ?? { artifactDigest: change.artifactDigest }),
          structuredResult: { targetCycleId: next.reviewCycleId, subjectRevision, reworkTaskId: task.reworkTaskId },
          evidence: [{ patchDigest: change.patchDigest, artifactDigest: change.artifactDigest }],
        }, now());
        source.delegationReplyId = reply.replyId;
      }
      if (previous.assignedReviewerId) await assignReviewer(repository, next, p, previous.assignedReviewerId, now(), source);
      const updatedTask = { ...task, ...source, status: "revised", revision: Number(taskRow.revision ?? 1) + 1, targetCycleId: next.reviewCycleId, updatedAt: now() };
      const output = { rework: updatedTask, cycle: next };
      const { receiptId } = await receipt("review.rework.resubmit", next, output, {
        reworkTaskId: task.reworkTaskId, sourceCycleId: previous.reviewCycleId, targetCycleId: next.reviewCycleId,
        actionRequestId: task.actionRequestId, sourceRevision: previous.subjectRevision, targetRevision: subjectRevision,
        ...source, targetDelegationId: next.delegationId,
        patchDigest: change.patchDigest, artifactDigest: change.artifactDigest,
      });
      await saveRevision(repository, previous, next, change, p, receiptId, now(), task.reworkTaskId, task.actionRequestId);
      await repository.saveReviewReworkTask(entity(task.reworkTaskId, updatedTask, updatedTask.status, now()));
      await audit(repository, p, "review.rework.resubmit", task.projectId, task.reworkTaskId, receiptId, { requestId, subjectRevision, previousCycleId: previous.reviewCycleId }, now());
      return json(respond, { ...output, receiptId }, 201);
    }
    if (rework) {
      if (method !== "GET") return fail(respond, "REWORK_READ_ONLY", 405);
      const list = rework[1] ? [await one(repository, "review_rework_tasks", decodeURIComponent(rework[1]!))] : await rows(repository, "review_rework_tasks");
      return json(respond, { tasks: list.filter(item => item && scoped(principal, String(item.payload.projectId))).map(item => item!.payload) });
    }
    if (blocker) {
      const id = decodeURIComponent(blocker[1]!);
      const row = await one(repository, "human_review_blockers", id);
      if (!row) return fail(respond, "HUMAN_REVIEW_BLOCKER_NOT_FOUND", 404);
      const current = row.payload as unknown as HumanReviewBlocker;
      if (!scoped(principal, current.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      if (method === "GET") return json(respond, { blocker: current });
      if (method !== "POST" || !blocker[2]) return fail(respond, "METHOD_NOT_ALLOWED", 405);
      const source = (await one(repository, "review_cycles", current.reviewCycleId))?.payload as unknown as ReviewCycle;
      if (!source || source.projectId !== current.projectId || source.subjectId !== current.subjectId) return fail(respond, "REVIEW_CYCLE_NOT_FOUND", 404);
      const { lock } = await currentReview(repository, source, now());
      if (lock.locked && !isHumanPrincipal(p)) return fail(respond, "HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED", 403);
      if (!isHumanPrincipal(p) && principal.role !== "foreman" && principal.role !== "admin") return fail(respond, "FOREMAN_TAKEOVER_REQUIRED", 403);
      const replay = await prior(current.projectId); if (replay) return replay;
      if (input.expectedRevision !== undefined && Number(input.expectedRevision) !== Number(row.payload.revision ?? 1)) return fail(respond, "REVIEW_BLOCKER_REVISION_CONFLICT", 409);
      const change = blocker[2] === "takeover" ? takeOverHumanReview : resolveHumanReviewBlocker;
      const next = { ...change(current, p, now()), revision: Number(row.payload.revision ?? 1) + 1 };
      if (current.delegationId && !current.delegationReplyId) {
        if (principal.role === "foreman") {
          const reply = await finishDelegation(repository, current.delegationId, {
            originalBody: String(input.reason ?? blocker[2]), structuredResult: { blockerId: id, decision: blocker[2], ...p },
          }, now());
          next.delegationReplyId = reply.replyId;
        } else {
          await cancelDelegation(repository, current.delegationId, current.projectId, now(), "Taken over by " + p.principalId);
        }
      }
      await repository.saveHumanReviewBlocker(entity(id, next, next.state, now()));
      const operation = "review.blocker." + blocker[2];
      const { receiptId } = await receipt(operation, source, { blocker: next }, { reason: input.reason });
      await audit(repository, p, operation, current.projectId, id, receiptId, { requestId }, now());
      return json(respond, { blocker: next, receiptId });
    }
    return fail(respond, "METHOD_NOT_ALLOWED", 405);
  };
  try {
    return method === "GET" ? await execute(repository) : await withReviewTransaction(repository, execute);
  } catch (error) {
    const code = error instanceof Error ? error.message : "REVIEW_REQUEST_INVALID";
    const status = /FORBIDDEN|PRINCIPAL_REQUIRED/.test(code) ? 403 : /CONFLICT|STALE|MISMATCH|ACTION_REQUIRED|LEASE_INVALID|NEW_REVISION_REQUIRED|HUMAN_REVIEW_REQUIRED|UNRESOLVED/.test(code) ? 409 : 400;
    return fail(respond, /^[A-Z_]+$/.test(code) ? code : "REVIEW_REQUEST_INVALID", status);
  }
}




