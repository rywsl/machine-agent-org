import {
  createHumanLock, createHumanLockDecisionReceipt, updateHumanLock,
  type HumanLock, type HumanLockDecision, type HumanLockSelector, type HumanLockSelectorType, type HumanLockSubjectType,
} from "./human-lock";
import { cancelHumanAction, handleHumanLockActions, projectHumanAction } from "./human-lock-actions";
import { cancelDelegation, recordActionDelegation } from "./delegation-service";
import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import { canonicalBytes, digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import type { PersistedEntity, ProfessorDevelopmentRepository as Repository } from "./professor-development-store";
import { createReviewComment, createReviewCycle, hostReviewCriteriaDigest, resolveHumanReviewBlocker, reviewSubjectTypes, type HumanReviewBlocker, type ReviewCycle } from "./unified-review";
import { cancelReviewRework, hostReviewerForkDigest } from "./unified-review-http";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Payload = Record<string, unknown>;
type Options = {
  clock?: Clock; uuid?: () => string;
  onApprovedTodo?: (eventId: string) => Promise<void>;
};
const clean = <T extends Payload>(data: T): T => Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) as T;
const digest = (data: unknown) => digestBytes(canonicalBytes(data));
const row = (id: string, payload: Payload, status: string, at: string): PersistedEntity => ({
  id, payload: clean(payload), status, createdAt: String(payload.createdAt ?? at), updatedAt: at, revision: Number(payload.revision ?? 1),
});
export const isHuman = (p: Principal) => ["user", "admin", "human"].includes(String(p.role)) &&
  p.principalKind === "human" && !!p.principalId?.trim() && !p.professorId;
export const canManagePlatformLocks = (p: Principal) => isHuman(p) && (p.role === "admin" || !p.scoped || !!p.projects?.has("*"));
const scoped = (p: Principal, projectId: string) => !p.scoped || p.role === "admin" || p.projects?.has("*") || p.projects?.has(projectId);
const decisions = new Set(["human_approved", "human_rejected", "qa_review_requested", "expert_review_requested", "expert_modify_requested", "rework_requested", "override"]);
const actionTarget = (decision: HumanLockDecision, cycle: ReviewCycle, input: Payload) => {
  if (decision === "qa_review_requested") return { action: decision, targetKind: "professor", targetId: "professor.qa_verification" };
  if (decision === "expert_review_requested" || decision === "expert_modify_requested") {
    const targetId = typeof input.expertGroupId === "string" && input.expertGroupId.trim() || "professor-group.expert_review";
    return { action: decision, targetKind: "expert_group", targetId };
  }
  if (decision === "rework_requested" || decision === "human_rejected")
    return { action: "rework_requested", targetKind: "publisher", targetId: cycle.publisherPrincipalId };
};
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const subjectType = (value: unknown) => reviewSubjectTypes.find(t => t === value) as HumanLockSubjectType | undefined;
const expires = (value: unknown) => {
  if (value === undefined) return;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error("HUMAN_LOCK_EXPIRES_AT_INVALID");
  return new Date(value).toISOString();
};

async function subject(repo: Repository, principal: Principal, current: HumanLock, input: Payload, at: string) {
  const subjectId = text(input.subjectId) ?? current.subjectId ?? current.selector.subjectId;
  if (!subjectId) throw new Error("HUMAN_LOCK_SUBJECT_CONTEXT_REQUIRED");
  const item = await repo.get("development_work_items", subjectId);
  const projectId = text(item?.payload.projectId) ?? current.projectId ?? text(input.projectId);
  if (!projectId || !scoped(principal, projectId) || (current.projectId && projectId !== current.projectId) ||
      (input.projectId !== undefined && input.projectId !== projectId)) throw new Error("FORBIDDEN_SCOPE");
  const type = subjectType(item?.payload.type ?? input.subjectType ?? current.subjectType ?? current.selector.subjectType ?? current.selector.itemType);
  if (!type || input.subjectType !== undefined && input.subjectType !== type) throw new Error("HUMAN_LOCK_SUBJECT_TYPE_REQUIRED");
  const cycles = (await repo.list("review_cycles", "project_id=? AND subject_id=? AND subject_type=?", [projectId, subjectId, type]))
    .map(r => r.payload as ReviewCycle).sort((a,b) => b.subjectRevision - a.subjectRevision);
  const revision = Number(item?.revision ?? cycles[0]?.subjectRevision ?? input.subjectRevision ?? 1);
  const target = { projectId, subjectType: type, subjectId, subjectRevision: revision };
  const resolution = await resolveStoredHumanLock(repo, target, at);
  return { item, target, resolution, latest: cycles[0] as ReviewCycle | undefined };
}

export async function handleHumanLockHttp(request: Request, pathname: string, principal: Principal, repository: Repository, respond: Respond,
  prefix: "/api/v1" | "/api/async", options: Options = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(prefix + "/") || !["admin", "foreman", "professor", "user", "human"].includes(String(principal.role))) return;
  const relative = pathname.slice(prefix.length);
  if (relative.startsWith("/human-lock-actions")) return handleHumanLockActions(request, relative, principal, repository, respond, options);
  const route = /^\/(?:review\/)?human-locks(?:\/([^/]+)(?:\/(unlock|decide|resolve))?)?$/.exec(relative);
  if (!route) return;
  const fail = (code: string, status = 400) => respond({ code }, status);
  const clock = options.clock ?? new SystemClock();
  const uuid = options.uuid ?? randomUuid;
  const method = request.method;
  try {
    const id = route[1] && decodeURIComponent(route[1]);
    const command = route[2];
    const query = new URL(request.url).searchParams;
    if (method === "GET" && !command) {
      if (!id) {
        const projectId = query.get("projectId");
        if (projectId && !scoped(principal, projectId)) return fail("FORBIDDEN_SCOPE", 403);
        const rows = await repository.list("human_locks", projectId ? "project_id=? OR project_id IS NULL" : "1=1", projectId ? [projectId] : []);
        return respond({ locks: rows.map(r => r.payload).filter(r => !r.projectId || scoped(principal, String(r.projectId))) });
      }
      const lock = (await repository.get("human_locks", id))?.payload as HumanLock | undefined;
      if (!lock) return fail("HUMAN_LOCK_NOT_FOUND", 404);
      if (lock.projectId && !scoped(principal, lock.projectId)) return fail("FORBIDDEN_SCOPE", 403);
      if (query.get("resolve") === "true") {
        const hints = JSON.parse(query.get("context") ?? "{}");
        const { resolution } = await subject(repository, principal, lock, hints, clock.now().toISOString());
        return respond({ resolution, context: resolution.context });
      }
      const receipts = (await repository.list("human_lock_receipts", "lock_id=?", [id])).map(r => r.payload)
        .filter(r => r.projectId ? scoped(principal, String(r.projectId)) : !!lock.projectId || canManagePlatformLocks(principal));
      return respond({ lock, receipts });
    }
    if (method !== (!id || command ? "POST" : "PATCH")) return fail("METHOD_NOT_ALLOWED", 405);
    if (!isHuman(principal)) return fail("HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED", 403);
    const actor = { principalId: principal.principalId!, principalKind: "human" };
    const input = await request.json() as Payload;
    if (!input || typeof input !== "object" || Array.isArray(input)) return fail("HUMAN_LOCK_REQUEST_INVALID");
    const requestId = text(input.requestId) ?? uuid();
    const commandDigest = digest({ method, relative, actor, input });
    const auditId = "human-lock-audit:" + digest([actor.principalId, requestId]);
    let dispatchEventId: string | undefined;
    const response = await withReviewTransaction(repository, async repo => {
      const at = clock.now().toISOString();
      const prior = (await repo.get("professor_audit_events", auditId))?.payload;
      if (prior) {
        if (prior.commandDigest !== commandDigest) return fail("HUMAN_LOCK_REQUEST_ID_CONFLICT", 409);
        if (prior.projectId ? !scoped(principal, String(prior.projectId)) : !canManagePlatformLocks(principal)) return fail("FORBIDDEN_SCOPE", 403);
        return respond({ ...(prior.result as Payload), idempotent: true });
      }
      const commit = async (action: string, lock: HumanLock, receiptId: string, result: Payload, status = 201, projectId = lock.projectId) => {
        const audit = clean({ ...actor, actorId: actor.principalId, actorKind: actor.principalKind, projectId, action: "human_lock." + action,
          target: lock.lockId, receiptId, createdAt: at, commandDigest, requestId, result });
        await repo.saveProfessorAuditEvent(row(auditId, { ...audit, digest: digest(audit) }, "completed", at));
        return respond(result, status);
      };
      if (!id) {
        const raw = (input.selector ?? {}) as Payload;
        const projectId = text(input.projectId) ?? text(raw.projectId);
        if (projectId ? !scoped(principal, projectId) || raw.projectId && raw.projectId !== projectId : !canManagePlatformLocks(principal))
          return fail("FORBIDDEN_SCOPE", 403);
        const selector: HumanLockSelector = clean({
          projectId, subjectId: text(raw.subjectId ?? input.subjectId), subjectType: subjectType(raw.subjectType ?? input.subjectType),
          itemType: text(raw.itemType ?? input.itemType), repositoryId: text(raw.repositoryId), parentId: text(raw.parentId),
          subscriptionId: text(raw.subscriptionId), label: text(raw.label), platform: text(raw.platform),
        });
        const lockId = text(input.lockId) ?? "human-lock:" + uuid();
        if (await repo.get("human_locks", lockId)) return fail("HUMAN_LOCK_ID_CONFLICT", 409);
        const lock = createHumanLock({ lockId, projectId, selector, selectorType: input.selectorType as HumanLockSelectorType,
          subjectType: selector.subjectType, subjectId: selector.subjectId, createdBy: actor, createdAt: at, reason: String(input.reason ?? ""),
          enabled: input.enabled !== false, expiresAt: expires(input.expiresAt), auditReceiptId: auditId });
        await repo.saveHumanLock(row(lockId, lock, lock.enabled ? "active" : "inactive", at));
        return commit("create", lock, auditId, { lock, receiptId: auditId });
      }
      const lock = (await repo.get("human_locks", id))?.payload as HumanLock | undefined;
      if (!lock) return fail("HUMAN_LOCK_NOT_FOUND", 404);
      if (lock.projectId ? !scoped(principal, lock.projectId) : (!command || command === "unlock") && !canManagePlatformLocks(principal))
        return fail("FORBIDDEN_SCOPE", 403);
      if (input.expectedRevision !== undefined && input.expectedRevision !== lock.revision) return fail("HUMAN_LOCK_REVISION_CONFLICT", 409);
      const reason = text(input.reason);
      if (!reason) return fail("HUMAN_LOCK_REASON_REQUIRED");
      if (!command || command === "unlock") {
        const unlock = command === "unlock" || input.enabled === false;
        const next = updateHumanLock({ ...lock, auditReceiptId: auditId }, {
          reason, enabled: unlock ? false : input.enabled === true ? true : lock.enabled, actor,
          expiresAt: expires(input.expiresAt), expectedRevision: lock.revision, updatedAt: at,
        });
        const receipt = clean({ receiptId: auditId, lockId: id, ...actor, requestId, reason, projectId: lock.projectId, createdAt: at,
          subjectId: lock.subjectId ?? id, subjectRevision: lock.revision, decision: unlock ? "unlocked" : "updated",
          previousRevision: lock.revision, nextRevision: next.revision, previousDigest: lock.digest, nextDigest: next.digest });
        const saved = { ...receipt, digest: digest(receipt) };
        for (const request of await repo.list("human_lock_action_requests", "lock_id=?", [id])) {
          await cancelHumanAction(repo, request.payload, auditId, reason, at);
        }
        await repo.saveHumanLock(row(id, next, next.enabled ? "active" : "inactive", at));
        await repo.saveHumanLockReceipt(row(auditId, saved, "completed", at));
        return commit(unlock ? "unlock" : "update", next, auditId, { lock: next, receipt: saved, receiptId: auditId }, 200);
      }
      const decision = String(input.decision ?? (command === "resolve" ? "human_approved" : "")) as Exclude<HumanLockDecision, "unlocked">;
      if (!decisions.has(decision)) return fail("HUMAN_LOCK_DECISION_INVALID");
      const { item, target, resolution, latest } = await subject(repo, principal, lock, input, at);
      const { subjectId, subjectRevision, subjectType: type, projectId } = target;
      if (!resolution.locked || resolution.lock?.lockId !== id) return fail("HUMAN_LOCK_NOT_ACTIVE_FOR_SUBJECT", 409);
      if (input.subjectRevision !== subjectRevision || resolution.currentRevision !== subjectRevision ||
          latest && latest.subjectRevision > subjectRevision) return fail("HUMAN_LOCK_SUBJECT_REVISION_CONFLICT", 409);
      if (input.snapshotDigest !== undefined && input.snapshotDigest !== resolution.snapshotDigest) return fail("HUMAN_LOCK_SNAPSHOT_STALE", 409);
      if (decision === "override" && !resolution.inherited) return fail("HUMAN_LOCK_OVERRIDE_ONLY_INHERITED", 409);
      const { snapshotDigest } = resolution;
      let cycle = latest?.subjectRevision === subjectRevision ? latest : undefined;
      if (input.reviewCycleId && input.reviewCycleId !== cycle?.reviewCycleId) return fail("HUMAN_LOCK_REVIEW_CYCLE_MISMATCH", 409);
      if (!cycle && decision !== "human_approved" && decision !== "override") {
        const publisherId = text(item?.payload.assigneeProfessorId ?? item?.payload.createdBy) ?? actor.principalId;
        const publisherForkDigest = await hostReviewerForkDigest(repo, publisherId, projectId, type, subjectId, subjectRevision, snapshotDigest);
        const criteria = item?.payload.acceptanceCriteria ?? { kind: "default-review-contract" };
        cycle = {
          ...createReviewCycle({ ...target, publisher: { principalId: publisherId, principalKind: publisherId.startsWith("professor.") ? "professor" : "publisher" },
            criteriaDigest: hostReviewCriteriaDigest({ ...target, criteria }), publisherForkDigest, previousCycleId: latest?.reviewCycleId,
            runSnapshotDigest: digest({ ...target, publisherForkDigest, snapshotDigest }), reviewerForkDigest: publisherForkDigest, createdAt: at }),
          revision: 1, criteria, humanLockSnapshotDigest: snapshotDigest,
        };
      }
      const targetAgent = cycle && actionTarget(decision, cycle, input);
      const identity = targetAgent && { lockId: id, subjectId, subjectRevision, action: targetAgent.action, reviewCycleId: cycle!.reviewCycleId };
      const actionId = identity && "human-lock-action:" + digest(identity).slice("sha256:".length);
      const existing = actionId && (await repo.get("human_lock_action_requests", actionId))?.payload;
      const archivedRework = existing && typeof existing.reworkTaskId === "string" &&
        (await repo.get("review_rework_tasks", existing.reworkTaskId))?.payload.archiveRestore;
      if (existing && existing.snapshotDigest === snapshotDigest && existing.decision === decision && existing.targetId === targetAgent?.targetId &&
          existing.status !== "cancelled" && !archivedRework) {
        const receipt = (await repo.get("human_lock_receipts", String(existing.receiptId)))?.payload;
        return respond({ lock, cycle, decision, receipt, actionRequest: projectHumanAction(existing), idempotent: true });
      }
      const commentIds = Array.isArray(input.recommendationCommentIds) ? [...new Set(input.recommendationCommentIds)] : [];
      for (const commentId of commentIds) {
        const comment = typeof commentId === "string" && (await repo.get("review_comments", commentId))?.payload;
        if (!comment || comment.projectId !== projectId || comment.subjectId !== subjectId || comment.subjectType !== type ||
            comment.subjectRevision !== subjectRevision || comment.status !== "active" ||
            comment.reviewCycleId && comment.reviewCycleId !== cycle?.reviewCycleId) return fail("HUMAN_LOCK_RECOMMENDATION_MISMATCH", 409);
      }
      const rework = targetAgent?.action === "rework_requested";
      if (cycle && rework && !commentIds.length) {
        const note = createReviewComment({ ...target, author: actor, body: reason, createdAt: at, reviewCycleId: cycle.reviewCycleId });
        await repo.saveReviewComment(row(note.commentId, note, note.status, at));
        await repo.saveReviewCommentRevision(row(note.commentId + ":r1", note, note.status, at));
        commentIds.push(note.commentId);
      }
      const priorReceipts = await repo.list("human_lock_receipts", "project_id=? AND subject_id=? AND subject_revision=?", [projectId, subjectId, subjectRevision]);
      const sequence = priorReceipts.reduce((max, r) => Math.max(max, Number(r.payload.sequence ?? 0)), 0) + 1;
      const { digest: originalDigest, ...base } = createHumanLockDecisionReceipt({ ...target, lockId: id, principal: actor,
        decision, reason, recommendationCommentIds: commentIds, createdAt: at, reviewCycleId: cycle?.reviewCycleId,
        reviewerForkDigest: await hostReviewerForkDigest(repo, actor.principalId, projectId, type, subjectId, subjectRevision, snapshotDigest),
        criteriaDigest: cycle?.criteriaDigest ?? hostReviewCriteriaDigest(target), previousRevision: subjectRevision, nextRevision: subjectRevision });
      const body = { ...base, projectId, subjectType: type, requestId, snapshotDigest, sequence };
      const receipt = { ...body, digest: digest(body) };
      const { receiptId } = receipt;
      if (cycle && ["human_approved", "human_rejected", "override"].includes(decision)) {
        for (const request of await repo.list("human_lock_action_requests", "review_cycle_id=?", [cycle.reviewCycleId])) {
          if (request.payload.projectId === projectId) await cancelHumanAction(repo, request.payload, receiptId, reason, at);
        }
      } else if (existing) {
        await cancelHumanAction(repo, existing, receiptId, reason, at);
      }
      const reworkTaskId = rework ? "human-rework:" + receiptId : undefined;
      let actionRequest: Payload | undefined;
      if (identity && actionId && targetAgent && cycle) {
        const prior = existing || {};
        const action = clean({ ...identity, ...target, ...targetAgent, actionRequestId: actionId, decision,
          requestedByPrincipalId: actor.principalId, requestedByPrincipalKind: actor.principalKind, reworkTaskId, snapshotDigest,
          revision: Number(prior.revision ?? 0) + 1, generation: Number(prior.generation ?? 0), receiptId, reason,
          status: "pending", createdAt: at, updatedAt: at });
        const { delegationId } = await recordActionDelegation(repo, action, at);
        const linked = { ...action, delegationId };
        actionRequest = { ...linked, digest: digest(linked) };
        await repo.saveHumanLockActionRequest(row(actionId, actionRequest, "pending", at));
        if (reworkTaskId) {
          const task = clean({ ...target, reworkTaskId, reviewId: receiptId, reviewCycleId: cycle.reviewCycleId,
            recommendationCommentIds: commentIds, publisherPrincipalId: cycle.publisherPrincipalId, publisherKind: cycle.publisherKind,
            assignedPrincipalId: cycle.publisherPrincipalId, publisherForkDigest: cycle.publisherForkDigest, runSnapshotDigest: cycle.runSnapshotDigest,
            status: "assigned", attempt: cycle.attempt, actionRequestId: actionId, humanLockReceiptId: receiptId, delegationId, createdAt: at, updatedAt: at });
          await repo.saveReviewReworkTask(row(reworkTaskId, task, "assigned", at));
        }
      }
      if (cycle && decision !== "override") {
        const status = cycle.validFailureCount >= 3 && !rework && decision !== "human_approved" ? "human_review_required" : decision;
        cycle = { ...cycle, status, updatedAt: at, revision: Number(cycle.revision ?? 1) + 1, humanLockSnapshotDigest: snapshotDigest };
        await repo.saveReviewCycle(row(cycle.reviewCycleId, cycle, status, at));
        if (decision === "human_approved") {
          if (cycle.delegationId && !cycle.delegationReplyId)
            await cancelDelegation(repo, cycle.delegationId, projectId, at, "Human decision " + receiptId);
          await cancelReviewRework(repo, cycle, receiptId, at);
          for (const blocker of await repo.list("human_review_blockers", "review_cycle_id=?", [cycle.reviewCycleId])) {
            if (blocker.payload.state !== "pending" || blocker.payload.projectId !== projectId ||
                blocker.payload.subjectId !== subjectId || blocker.payload.subjectType !== type) continue;
            const resolved = resolveHumanReviewBlocker(blocker.payload as HumanReviewBlocker, actor, at);
            if (typeof blocker.payload.delegationId === "string")
              await cancelDelegation(repo, blocker.payload.delegationId, projectId, at, "Human decision " + receiptId);
            await repo.saveHumanReviewBlocker(row(blocker.id, { ...resolved, userPrincipalId: actor.principalId,
              humanDecisionReceiptId: receiptId, revision: Number(blocker.payload.revision ?? 1) + 1 }, resolved.state, at));
          }
        }
      }
      await repo.saveHumanLockReceipt(row(receiptId, receipt, "completed", at));
      if (decision === "human_approved" && item?.status === "todo") {
        dispatchEventId = "human-approval:" + receiptId;
        await repo.saveProfessorDevelopmentOutbox(row(dispatchEventId, {
          ...target, aggregateId: subjectId, eventType: "work_item.human_approved", receiptId,
          snapshotDigest, status: "pending", createdAt: at,
        }, "pending", at));
      }
      return commit(decision, lock, receiptId, clean({ lock, receipt, decision, cycle, actionRequest }), 201, projectId);
    });
    if (dispatchEventId && response.ok && options.onApprovedTodo) {
      // The approval is already durable. A failed dispatch leaves the outbox
      // event pending for startup recovery, not a failed human decision.
      await options.onApprovedTodo(dispatchEventId).catch(() => undefined);
    }
    return response;
  } catch (error) {
    const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "HUMAN_LOCK_REQUEST_INVALID";
    return fail(code, code === "FORBIDDEN_SCOPE" ? 403 : code.endsWith("CONFLICT") ? 409 : 400);
  }
}
