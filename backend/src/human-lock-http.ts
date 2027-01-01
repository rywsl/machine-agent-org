import {
  assertHumanLockAllowsDecision,
  createHumanLock,
  createHumanLockDecisionReceipt,
  resolveHumanLock,
  updateHumanLock,
  type HumanLock,
  type HumanLockDecision,
  type HumanLockSubjectContext,
  type HumanPrincipal,
} from "./human-lock";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { canonicalBytes, digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Options = { clock?: Clock; uuid?: () => string };
const principalRole = (p: Principal) => String(p.role ?? "").toLowerCase();
const principalKind = (p: Principal) => String(p.principalKind ?? ((principalRole(p) === "user" || principalRole(p) === "human" || principalRole(p) === "admin") ? "human" : "agent")).toLowerCase();
// Admin is allowed here only when the authenticated host marks it as a human
// Principal. Foreman and Professor roles remain agent authorities even if a
// caller tries to attach a human-looking principal kind.
const isHuman = (p: Principal) => ["user", "human", "admin"].includes(principalRole(p)) && principalKind(p) === "human";
const actor = (p: Principal): HumanPrincipal => ({ principalId: p.principalId ?? p.professorId ?? p.role ?? "unknown", principalKind: isHuman(p) ? "human" : principalKind(p) });
const scoped = (p: Principal, projectId?: string) => !p.scoped || p.role === "admin" || !projectId || Boolean(p.projects?.has("*") || p.projects?.has(projectId));
const bodyOf = async (r: Request) => { const value = await r.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const entity = (id: string, payload: Record<string, unknown>, status: string, at: string): PersistedEntity => ({ id, payload, status, revision: Number(payload.revision ?? 1), createdAt: String(payload.createdAt ?? at), updatedAt: at });
const save = async (repo: ProfessorDevelopmentRepository, method: string, value: PersistedEntity) => {
  const fn = (repo as unknown as Record<string, unknown>)[method];
  if (typeof fn === "function") return (fn as (v: PersistedEntity) => Promise<unknown>).call(repo, value);
  throw new Error("HUMAN_LOCK_PERSISTENCE_UNAVAILABLE");
};
const rows = (repo: ProfessorDevelopmentRepository, table: string, where = "1=1", params: unknown[] = []) => repo.list(table, where, params);
const one = (repo: ProfessorDevelopmentRepository, table: string, id: string) => repo.get(table, id);
const json = (respond: Respond, body: unknown, status = 200) => respond(body, status);
const fail = (respond: Respond, code: string, status = 400) => respond({ code }, status);
const subjectTypes = new Set<HumanLockSubjectContext["subjectType"]>(["epic", "feature", "user_story", "task", "sub_task", "other"]);
const subjectType = (value: unknown): HumanLockSubjectContext["subjectType"] => {
  const normalized = String(value ?? "other").trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  return subjectTypes.has(normalized as HumanLockSubjectContext["subjectType"])
    ? normalized as HumanLockSubjectContext["subjectType"] : "other";
};
const payloadText = (payload: Record<string, unknown>, ...keys: string[]): string | undefined => {
  for (const key of keys) if (typeof payload[key] === "string" && String(payload[key]).trim()) return String(payload[key]).trim();
  return undefined;
};
const payloadLabel = (payload: Record<string, unknown>): string | undefined => {
  const value = payload.labels ?? payload.label;
  if (Array.isArray(value)) {
    const labels = value.filter((item): item is string => typeof item === "string" && item.trim()).map(item => item.trim());
    return labels.length ? labels.join(",") : undefined;
  }
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

const actionTarget = (decision: HumanLockDecision, cycle: Record<string, unknown> | undefined, input: Record<string, unknown>) => {
  if (decision === "qa_review_requested") return { targetKind: "professor", targetId: "professor.qa_verification" };
  if (decision === "expert_review_requested" || decision === "expert_modify_requested") {
    const targetId = typeof input.expertGroupId === "string" && input.expertGroupId.trim() ? input.expertGroupId.trim() : "professor-group.expert_review";
    return { targetKind: "expert_group", targetId };
  }
  if (decision === "rework_requested") {
    const targetId = typeof cycle?.publisherPrincipalId === "string" && cycle.publisherPrincipalId.trim() ? cycle.publisherPrincipalId : "publisher:unknown";
    return { targetKind: "publisher", targetId };
  }
  return undefined;
};

/** Build a subject context from host-owned work-item rows. Query/body ancestor
 * contexts are deliberately ignored so a caller cannot smuggle in or remove
 * a parent Human Lock. */
const subjectContext = async (
  repository: ProfessorDevelopmentRepository,
  hints: Partial<HumanLockSubjectContext> | undefined,
): Promise<HumanLockSubjectContext | undefined> => {
  const requestedId = typeof hints?.subjectId === "string" && hints.subjectId.trim() ? hints.subjectId.trim() : undefined;
  const chain: PersistedEntity[] = [];
  const seen = new Set<string>();
  let row = requestedId ? await one(repository, "development_work_items", requestedId) : undefined;
  while (row && !seen.has(row.id) && chain.length < 64) {
    seen.add(row.id);
    chain.push(row);
    const payload = row.payload ?? {};
    const parentId = payloadText(payload, "parentId", "parent_id") ?? payloadText(row as unknown as Record<string, unknown>, "parentId", "parent_id");
    row = parentId ? await one(repository, "development_work_items", parentId) : undefined;
  }
  if (!chain.length) {
    if (!hints?.projectId || !hints.subjectId) return undefined;
    return {
      projectId: hints.projectId,
      subjectType: subjectType(hints.subjectType),
      subjectId: hints.subjectId,
      ...(hints.itemType ? { itemType: hints.itemType } : {}),
      ...(hints.label ? { label: hints.label } : {}),
      ...(hints.repositoryId ? { repositoryId: hints.repositoryId } : {}),
      ...(hints.subscriptionId ? { subscriptionId: hints.subscriptionId } : {}),
      ...(hints.platform ? { platform: hints.platform } : {}),
    };
  }
  const contexts = chain.map(item => {
    const payload = item.payload ?? {};
    const id = payloadText(payload, "id") ?? item.id;
    const type = subjectType(payloadText(payload, "type", "itemType", "item_type") ?? payloadText(item as unknown as Record<string, unknown>, "itemType", "item_type") ?? item.status);
    const projectId = payloadText(payload, "projectId", "project_id") ?? payloadText(item as unknown as Record<string, unknown>, "projectId", "project_id") ?? "";
    const parentId = payloadText(payload, "parentId", "parent_id") ?? payloadText(item as unknown as Record<string, unknown>, "parentId", "parent_id");
    return {
      projectId,
      subjectType: type,
      subjectId: id,
      ...(parentId ? { parentId } : {}),
      itemType: type,
      ...(payloadLabel(payload) ? { label: payloadLabel(payload) } : {}),
      ...(payloadText(payload, "repositoryId", "repository_id") ? { repositoryId: payloadText(payload, "repositoryId", "repository_id") } : {}),
      ...(payloadText(payload, "subscriptionId", "subscription_id") ? { subscriptionId: payloadText(payload, "subscriptionId", "subscription_id") } : {}),
      ...(payloadText(payload, "platform") ? { platform: payloadText(payload, "platform") } : {}),
    } satisfies HumanLockSubjectContext;
  });
  const current = contexts[0]!;
  const ancestors = contexts.slice(1);
  return {
    ...current,
    ...(ancestors.length ? { ancestorIds: ancestors.map(item => item.subjectId), ancestorContexts: ancestors } : {}),
  };
};
const priorRequest = async (repo: ProfessorDevelopmentRepository, requestId: unknown) => {
  if (typeof requestId !== "string" || !requestId.trim()) return undefined;
  const [locks, receipts] = await Promise.all([rows(repo, "human_locks"), rows(repo, "human_lock_receipts")]);
  return [...locks, ...receipts].find(row => String((row.payload as Record<string, unknown>).requestId ?? "") === requestId);
};
const audit = async (repo: ProfessorDevelopmentRepository, principal: HumanPrincipal, action: string, lock: HumanLock | undefined, receiptId: string | undefined, projectId: string | undefined, at: string) => {
  await save(repo, "saveProfessorAuditEvent", entity("human-lock-audit:" + randomUuid(), { projectId, actorId: principal.principalId, actorKind: principal.principalKind, action, target: lock?.lockId ?? "human-lock", receiptId, digest: lock?.digest ?? "", createdAt: at }, "completed", at));
};

export async function handleHumanLockHttp(request: Request, pathname: string, principal: Principal, repository: ProfessorDevelopmentRepository, respond: Respond, prefix: "/api/v1" | "/api/async", options: Options = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(prefix + "/") || !["admin", "foreman", "professor", "user", "human"].includes(String(principal.role))) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? new SystemClock();
  const now = () => clock.now().toISOString();
  const uuid = options.uuid ?? randomUuid;
  const collection = /^\/human-locks$/.exec(relative) || /^\/review\/human-locks$/.exec(relative);
  const item = /^\/human-locks\/([^/]+)$/.exec(relative) || /^\/review\/human-locks\/([^/]+)$/.exec(relative);
  const action = /^\/human-locks\/([^/]+)\/(unlock|decide|resolve)$/.exec(relative) || /^\/review\/human-locks\/([^/]+)\/(unlock|decide|resolve)$/.exec(relative);
  if (!collection && !item && !action) return undefined;
  try {
    if (collection && method === "GET") {
      const q = new URL(request.url).searchParams;
      const projectId = q.get("projectId") ?? undefined;
      if (!scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const values = await rows(repository, "human_locks", projectId ? "project_id=?" : "1=1", projectId ? [projectId] : []);
      return json(respond, { locks: values.map(row => row.payload).filter((value: any) => scoped(principal, value.projectId)) });
    }
    if (collection) {
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      if (!isHuman(principal)) return fail(respond, "HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED", 403);
      const input = await bodyOf(request);
      const prior = await priorRequest(repository, input.requestId);
      if (prior) return json(respond, { lock: prior.payload, idempotent: true }, 200);
      const projectId = typeof input.projectId === "string" ? input.projectId : undefined;
      if (!scoped(principal, projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
      const created = createHumanLock({ ...(input as any), createdBy: actor(principal), createdAt: now(), lockId: typeof input.lockId === "string" ? input.lockId : "human-lock:" + uuid() });
      const createdPayload = { ...created, ...(typeof input.requestId === "string" ? { requestId: input.requestId } : {}) };
      await save(repository, "saveHumanLock", entity(created.lockId, createdPayload as unknown as Record<string, unknown>, "active", now()));
      await audit(repository, actor(principal), "human_lock.create", created, created.auditReceiptId, created.projectId, now());
      return json(respond, { lock: created, receiptId: created.auditReceiptId }, 201);
    }
    const id = decodeURIComponent((item?.[1] ?? action?.[1])!);
    const row = await one(repository, "human_locks", id);
    if (!row) return fail(respond, "HUMAN_LOCK_NOT_FOUND", 404);
    const current = row.payload as unknown as HumanLock;
    if (!scoped(principal, current.projectId)) return fail(respond, "FORBIDDEN_SCOPE", 403);
    if (item && method === "GET") {
      const q = new URL(request.url).searchParams;
      if (q.get("resolve") === "true") {
        const all = (await rows(repository, "human_locks", "1=1")).map(value => value.payload as unknown as HumanLock);
        // The context query is only a hint for the subject identity. Any
        // ancestorIds/ancestorContexts supplied by a caller are discarded and
        // rebuilt from the durable development_work_items parent chain.
        let hints: Partial<HumanLockSubjectContext> = {};
        try {
          const parsed = JSON.parse(q.get("context") ?? "{}") as Record<string, unknown>;
          hints = {
            projectId: typeof parsed.projectId === "string" ? parsed.projectId : current.projectId,
            subjectId: typeof parsed.subjectId === "string" ? parsed.subjectId : current.subjectId ?? current.selector.subjectId,
            subjectType: subjectType(parsed.subjectType ?? current.subjectType ?? current.selector.subjectType ?? current.selector.itemType),
            parentId: typeof parsed.parentId === "string" ? parsed.parentId : current.selector.parentId,
            itemType: typeof parsed.itemType === "string" ? parsed.itemType : undefined,
            label: typeof parsed.label === "string" ? parsed.label : undefined,
            repositoryId: typeof parsed.repositoryId === "string" ? parsed.repositoryId : undefined,
            subscriptionId: typeof parsed.subscriptionId === "string" ? parsed.subscriptionId : undefined,
            platform: typeof parsed.platform === "string" ? parsed.platform : undefined,
          };
        } catch {
          hints = { projectId: current.projectId, subjectId: current.subjectId ?? current.selector.subjectId, subjectType: subjectType(current.subjectType ?? current.selector.subjectType ?? current.selector.itemType), itemType: current.selector.itemType };
        }
        const context = await subjectContext(repository, hints);
        if (!context) return fail(respond, "HUMAN_LOCK_SUBJECT_CONTEXT_REQUIRED", 400);
        return json(respond, { resolution: resolveHumanLock(all, context, now()), context });
      }
      return json(respond, { lock: current, receipts: (await rows(repository, "human_lock_receipts", "lock_id=?", [id])).map(value => value.payload) });
    }
    if (action) {
      if (method !== "POST") return fail(respond, "METHOD_NOT_ALLOWED", 405);
      if (!isHuman(principal)) return fail(respond, "HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED", 403);
      const input = await bodyOf(request);
      const prior = await priorRequest(repository, input.requestId);
      if (prior) return json(respond, { lock: prior.payload, idempotent: true }, 200);
      const principalValue = actor(principal);
      if (action[2] === "unlock") {
        const next = updateHumanLock(current, { enabled: false, reason: String(input.reason ?? ""), actor: principalValue, expectedRevision: input.expectedRevision === undefined ? undefined : Number(input.expectedRevision), updatedAt: now() });
        await save(repository, "saveHumanLock", entity(id, next as unknown as Record<string, unknown>, "inactive", now()));
        const receipt = createHumanLockDecisionReceipt({ lockId: id, principal: principalValue, subjectId: String(input.subjectId ?? current.subjectId ?? current.selector.subjectId ?? id), subjectRevision: Number(input.subjectRevision ?? 1), reviewCycleId: typeof input.reviewCycleId === "string" ? input.reviewCycleId : undefined, decision: "unlocked", reason: String(input.reason ?? "unlock"), recommendationCommentIds: [], createdAt: now() });
        const receiptPayload = { ...receipt, ...(typeof input.requestId === "string" ? { requestId: input.requestId } : {}) };
        await save(repository, "saveHumanLockReceipt", entity(receipt.receiptId, receiptPayload as unknown as Record<string, unknown>, "completed", now()));
        await audit(repository, principalValue, "human_lock.unlock", next, receipt.receiptId, next.projectId, now());
        return json(respond, { lock: next, receipt }, 200);
      }
      const decision = String(input.decision ?? (action[2] === "resolve" ? "human_approved" : "")) as HumanLockDecision;
      const subjectId = String(input.subjectId ?? current.subjectId ?? current.selector.subjectId ?? "");
      const context = await subjectContext(repository, {
        projectId: typeof input.projectId === "string" ? input.projectId : current.projectId,
        subjectId,
        subjectType: subjectType(input.subjectType ?? current.subjectType ?? current.selector.subjectType ?? current.selector.itemType),
        itemType: typeof input.itemType === "string" ? input.itemType : current.selector.itemType,
        parentId: typeof input.parentId === "string" ? input.parentId : current.selector.parentId,
        label: typeof input.label === "string" ? input.label : undefined,
        repositoryId: typeof input.repositoryId === "string" ? input.repositoryId : undefined,
        subscriptionId: typeof input.subscriptionId === "string" ? input.subscriptionId : undefined,
        platform: typeof input.platform === "string" ? input.platform : undefined,
      });
      if (!context) return fail(respond, "HUMAN_LOCK_SUBJECT_CONTEXT_REQUIRED", 400);
      const allLocks = (await rows(repository, "human_locks", "1=1")).map(value => value.payload as unknown as HumanLock);
      const resolution = resolveHumanLock(allLocks, context, now());
      if (!resolution.locked) return fail(respond, "HUMAN_LOCK_NOT_ACTIVE_FOR_SUBJECT", 409);
      if (!resolution.matchedLocks.some(lock => lock.lockId === id)) return fail(respond, "HUMAN_LOCK_NOT_ACTIVE_FOR_SUBJECT", 409);
      const cycleRow = typeof input.reviewCycleId === "string" ? await one(repository, "review_cycles", input.reviewCycleId) : undefined;
      const cycle = cycleRow?.payload as Record<string, unknown> | undefined;
      const target = actionTarget(decision, cycle, input);
      const actionIdentity = target ? {
        lockId: resolution.lock!.lockId,
        subjectId: context.subjectId,
        subjectRevision: Number(input.subjectRevision ?? 1),
        reviewCycleId: typeof input.reviewCycleId === "string" ? input.reviewCycleId : "",
        action: decision,
      } : undefined;
      const actionDigest = actionIdentity ? digestBytes(canonicalBytes(actionIdentity)) : undefined;
      const actionId = actionDigest ? `human-lock-action:${actionDigest.slice("sha256:".length)}` : undefined;
      if (actionId) {
        const existingAction = await one(repository, "human_lock_action_requests", actionId);
        if (existingAction) return json(respond, { lock: current, actionRequest: existingAction.payload, idempotent: true }, 200);
      }
      const receipt = createHumanLockDecisionReceipt({ lockId: resolution.lock!.lockId, principal: principalValue, subjectId: context.subjectId, subjectRevision: Number(input.subjectRevision ?? 1), reviewCycleId: typeof input.reviewCycleId === "string" ? input.reviewCycleId : undefined, reviewerForkDigest: typeof input.reviewerForkDigest === "string" ? input.reviewerForkDigest : undefined, criteriaDigest: typeof input.criteriaDigest === "string" ? input.criteriaDigest : undefined, decision, reason: String(input.reason ?? ""), recommendationCommentIds: Array.isArray(input.recommendationCommentIds) ? input.recommendationCommentIds.filter((value): value is string => typeof value === "string") : [], previousRevision: input.previousRevision === undefined ? undefined : Number(input.previousRevision), nextRevision: input.nextRevision === undefined ? undefined : Number(input.nextRevision), createdAt: now() });
      assertHumanLockAllowsDecision(resolution, decision, principalValue);
      await save(repository, "saveHumanLockReceipt", entity(receipt.receiptId, { ...receipt, ...(typeof input.requestId === "string" ? { requestId: input.requestId } : {}) } as unknown as Record<string, unknown>, "completed", now()));
      if (receipt.reviewCycleId && (decision === "human_approved" || decision === "human_rejected")) {
        const currentCycleRow = await one(repository, "review_cycles", receipt.reviewCycleId);
        if (currentCycleRow) {
          const nextCycle = { ...(currentCycleRow.payload as Record<string, unknown>), status: decision, updatedAt: now() };
          await save(repository, "saveReviewCycle", entity(receipt.reviewCycleId, nextCycle, decision, now()));
        }
      }
      if (receipt.reviewCycleId && decision === "rework_requested") {
        const cycleRow = await one(repository, "review_cycles", receipt.reviewCycleId);
        const cycle = cycleRow?.payload as Record<string, unknown> | undefined;
        if (cycle) {
          const taskId = "human-rework:" + receipt.receiptId;
          await save(repository, "saveReviewReworkTask", entity(taskId, { reworkTaskId: taskId, projectId: cycle.projectId, subjectType: cycle.subjectType, subjectId: cycle.subjectId, subjectRevision: receipt.subjectRevision, reviewCycleId: receipt.reviewCycleId, reviewId: receipt.receiptId, recommendationCommentIds: receipt.recommendationCommentIds, publisherPrincipalId: cycle.publisherPrincipalId, publisherKind: cycle.publisherKind, assignedPrincipalId: cycle.publisherPrincipalId, status: "assigned", attempt: Number(cycle.attempt ?? 0) + 1, humanLockReceiptId: receipt.receiptId, createdAt: now(), updatedAt: now() }, "assigned", now()));
        }
      }
      let actionRequest: Record<string, unknown> | undefined;
      if (actionId && actionIdentity && target && actionDigest) {
        actionRequest = {
          actionRequestId: actionId,
          lockId: resolution.lock!.lockId,
          projectId: current.projectId,
          subjectType: context.subjectType,
          subjectId: context.subjectId,
          subjectRevision: actionIdentity.subjectRevision,
          reviewCycleId: actionIdentity.reviewCycleId,
          action: decision,
          requestedByPrincipalId: principalValue.principalId,
          requestedByPrincipalKind: principalValue.principalKind,
          targetKind: target.targetKind,
          targetId: target.targetId,
          status: "pending",
          receiptId: receipt.receiptId,
          reason: receipt.reason,
          digest: actionDigest,
          createdAt: now(),
          updatedAt: now(),
        };
        await save(repository, "saveHumanLockActionRequest", entity(actionId, actionRequest, "pending", now()));
        if (receipt.reviewCycleId && ["rework_requested", "qa_review_requested", "expert_review_requested", "expert_modify_requested"].includes(decision)) {
          const currentCycleRow = await one(repository, "review_cycles", receipt.reviewCycleId);
          if (currentCycleRow) {
            const nextCycle = { ...(currentCycleRow.payload as Record<string, unknown>), status: decision, updatedAt: now() };
            await save(repository, "saveReviewCycle", entity(receipt.reviewCycleId, nextCycle, decision, now()));
          }
        }
      }
      await audit(repository, principalValue, "human_lock." + decision, current, receipt.receiptId, current.projectId, now());
      return json(respond, { lock: current, receipt, decision, ...(actionRequest ? { actionRequest } : {}) }, 201);
    }
    if (item && method === "PATCH") {
      if (!isHuman(principal)) return fail(respond, "HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED", 403);
      const input = await bodyOf(request);
      const prior = await priorRequest(repository, input.requestId);
      if (prior) return json(respond, { lock: prior.payload, idempotent: true }, 200);
      const next = updateHumanLock(current, { enabled: input.enabled === undefined ? undefined : Boolean(input.enabled), reason: input.reason === undefined ? undefined : String(input.reason), expiresAt: typeof input.expiresAt === "string" ? input.expiresAt : undefined, actor: actor(principal), expectedRevision: input.expectedRevision === undefined ? undefined : Number(input.expectedRevision), updatedAt: now() });
      await save(repository, "saveHumanLock", entity(id, { ...next, ...(typeof input.requestId === "string" ? { requestId: input.requestId } : {}) } as unknown as Record<string, unknown>, next.enabled ? "active" : "inactive", now()));
      await audit(repository, actor(principal), "human_lock.update", next, next.auditReceiptId, next.projectId, now());
      return json(respond, { lock: next });
    }
    return fail(respond, "METHOD_NOT_ALLOWED", 405);
  } catch (error) {
    return fail(respond, error instanceof Error ? error.message : "HUMAN_LOCK_REQUEST_INVALID", 400);
  }
}
