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
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Options = { clock?: Clock; uuid?: () => string };
const actor = (p: Principal): HumanPrincipal => ({ principalId: p.principalId ?? p.professorId ?? p.role ?? "unknown", principalKind: p.role === "user" ? "human" : (p.principalKind ?? "agent") });
const isHuman = (p: Principal) => (p.role === "user" || p.role === "human") && String(p.principalKind ?? "human").toLowerCase() === "human";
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
        const context = JSON.parse(q.get("context") ?? "{}") as HumanLockSubjectContext;
        const all = (await rows(repository, "human_locks", "1=1")).map(value => value.payload as unknown as HumanLock);
        return json(respond, { resolution: resolveHumanLock(all, context, now()) });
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
      const receipt = createHumanLockDecisionReceipt({ lockId: id, principal: principalValue, subjectId, subjectRevision: Number(input.subjectRevision ?? 1), reviewCycleId: typeof input.reviewCycleId === "string" ? input.reviewCycleId : undefined, reviewerForkDigest: typeof input.reviewerForkDigest === "string" ? input.reviewerForkDigest : undefined, criteriaDigest: typeof input.criteriaDigest === "string" ? input.criteriaDigest : undefined, decision, reason: String(input.reason ?? ""), recommendationCommentIds: Array.isArray(input.recommendationCommentIds) ? input.recommendationCommentIds.filter((value): value is string => typeof value === "string") : [], previousRevision: input.previousRevision === undefined ? undefined : Number(input.previousRevision), nextRevision: input.nextRevision === undefined ? undefined : Number(input.nextRevision), createdAt: now() });
      assertHumanLockAllowsDecision({ locked: true, lock: current, matchedLocks: [current], inherited: false, specificity: 100, snapshotDigest: current.digest }, decision, principalValue);
      await save(repository, "saveHumanLockReceipt", entity(receipt.receiptId, { ...receipt, ...(typeof input.requestId === "string" ? { requestId: input.requestId } : {}) } as unknown as Record<string, unknown>, "completed", now()));
      if (receipt.reviewCycleId && (decision === "human_approved" || decision === "human_rejected")) {
        const cycleRow = await one(repository, "review_cycles", receipt.reviewCycleId);
        if (cycleRow) {
          const cycle = { ...(cycleRow.payload as Record<string, unknown>), status: decision, updatedAt: now() };
          await save(repository, "saveReviewCycle", entity(receipt.reviewCycleId, cycle, decision, now()));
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
      await audit(repository, principalValue, "human_lock." + decision, current, receipt.receiptId, current.projectId, now());
      return json(respond, { lock: current, receipt, decision }, 201);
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
