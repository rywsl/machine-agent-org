import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import { assertDevelopmentWorkItemGraph, createDevelopmentWorkItem, developmentDomainTypes, type DevelopmentWorkItemType, type DevelopmentDomainType } from "./development-work-items";
import { ideaReceiptId, listIdeaRevisions, listIdeas, newIdea, saveIdea, type IdeaRecord } from "./idea-store";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { canonicalBytes, digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { professorSupportCommand } from "./professor-support-tools";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Prefix = "/api/v1" | "/api/async";
const allowed = new Set(["admin", "foreman", "professor", "user"]);
const scoped = (p: Principal, id: string) => !p.scoped || p.role === "admin" || !!p.projects?.has("*") || !!p.projects?.has(id);
const actorId = (p: Principal) => p.principalId ?? p.professorId ?? p.role ?? "unknown";
const bodyOf = async (request: Request) => { const value = await request.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const text = (value: unknown, field: string) => { if (typeof value !== "string" || !value.trim() || value.trim() !== value) throw new Error("IDEA_" + field.toUpperCase() + "_REQUIRED"); return value; };
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const idOf = (value: string | undefined) => value ? decodeURIComponent(value) : "";
const parseDomainType = (value: unknown, fallback: DevelopmentDomainType = "unknown"): DevelopmentDomainType => {
  const candidate = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (developmentDomainTypes as readonly string[]).includes(candidate) ? candidate as DevelopmentDomainType : fallback;
};
const sourceDomainType = (source: unknown): DevelopmentDomainType => {
  if (!source || typeof source !== "object" || Array.isArray(source)) return "unknown";
  return parseDomainType((source as Record<string, unknown>).domainType);
};

export async function handleIdeaHttp(request: Request, pathname: string, principal: Principal, repository: ProfessorDevelopmentRepository,
  respond: Respond, prefix: Prefix, options: { clock?: Clock; uuid?: () => string } = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(prefix + "/") || !principal.role || !allowed.has(principal.role)) return undefined;
  const relative = pathname.slice(prefix.length);
  const base = relative.startsWith("/learning/ideas") ? "/learning/ideas" : relative.startsWith("/ideas") ? "/ideas" : undefined;
  if (!base) return undefined;
  const suffix = relative.slice(base.length);
  const detail = /^\/([^/]+)$/.exec(suffix);
  const revisions = /^\/([^/]+)\/revisions$/.exec(suffix);
  const derive = /^\/([^/]+)\/derive$/.exec(suffix);
  const materialize = /^\/([^/]+)\/materialize$/.exec(suffix);
  const advisory = /^\/([^/]+)\/advisory(?:\/?)$/.exec(suffix);
  const advisories = /^\/([^/]+)\/advisories$/.exec(suffix);
  if (suffix && !detail && !revisions && !derive && !materialize && !advisory && !advisories) return undefined;
  const method = request.method.toUpperCase(); const clock = options.clock ?? new SystemClock(); const uuid = options.uuid ?? randomUuid; const now = () => clock.now().toISOString();
  try {
    const query = new URL(request.url).searchParams;
    if (advisory || advisories) {
      const ideaId = idOf((advisory ?? advisories)![1]);
      const current = await repository.get("ideas", ideaId);
      if (!current || String(current.payload.projectId) !== String(query.get("projectId") ?? current.payload.projectId) || !scoped(principal, String(current.payload.projectId))) return respond({ code: "IDEA_NOT_FOUND" }, 404);
      if (method === "GET") {
        const rows = await repository.list("creative_advisories", "project_id=? AND subject_id=?", [String(current.payload.projectId), ideaId]);
        return respond({ advisories: rows.map(row => row.payload) });
      }
      if (!advisory || method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const body = await bodyOf(request);
      const requestId = text(body.requestId ?? uuid(), "requestId");
      const actor = {
        role: principal.role, principalId: principal.role === "professor" ? principal.professorId ?? principal.principalId : actorId(principal),
        principalKind: principal.principalKind, professorId: principal.professorId, projectId: String(current.payload.projectId),
        projects: principal.projects ? [...principal.projects] : undefined, scoped: principal.scoped,
      } as Parameters<typeof professorSupportCommand>[1];
      const result = await professorSupportCommand(repository, actor, "creative_advisory", {
        projectId: String(current.payload.projectId), requestId, question: body.question, context: body.context, source: body.source,
        assumptions: body.assumptions, uncertainties: body.uncertainties, counterEvidence: body.counterEvidence,
        subjectId: ideaId, subjectType: "idea", ideaRevision: body.ideaRevision ?? body.expectedRevision, ideaDigest: body.ideaDigest,
      });
      return respond(result, result.replay ? 200 : 201);
    }
    if (method === "GET") {
      const projectId = text(query.get("projectId"), "projectId"); if (!scoped(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (detail || revisions) {
        const id = idOf((detail ?? revisions)![1]); const row = await repository.get("ideas", id);
        if (!row || String(row.payload.projectId) !== projectId) return respond({ code: "IDEA_NOT_FOUND" }, 404);
        if (revisions) return respond({ ideaId: id, revisions: await listIdeaRevisions(repository, id, projectId) });
        return respond({ ...row.payload, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt });
      }
      return respond(await listIdeas(repository, { projectId, subjectId: query.get("subjectId") ?? undefined, status: query.get("status") ?? undefined,
        limit: query.get("limit") ? Number(query.get("limit")) : undefined, cursor: query.get("cursor") ?? undefined, since: query.get("since") ?? undefined }));
    }
    if (!["POST", "PUT"].includes(method)) return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await bodyOf(request); const projectId = text(body.projectId, "projectId"); if (!scoped(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (materialize) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      if (principal.role === "professor" || (principal.role !== "user" && principal.role !== "admin")) return respond({ code: "IDEA_MATERIALIZE_HUMAN_REQUIRED" }, 403);
      const ideaId = idOf(materialize[1]); const current = await repository.get("ideas", ideaId);
      if (!current || String(current.payload.projectId) !== projectId) return respond({ code: "IDEA_NOT_FOUND" }, 404);
      const idea = current.payload as IdeaRecord;
      const requestId = text(body.requestId ?? uuid(), "requestId");
      const prior = (await repository.list("idea_receipts", "project_id=? AND request_id=?", [projectId, requestId]))[0];
      if (prior) return respond(prior.payload, 200);
      const domain = idea.domainType ?? parseDomainType(body.domainType, sourceDomainType(idea.source));
      if (domain === "technical") return respond({ code: "IDEA_MATERIALIZE_TECHNICAL_FORBIDDEN" }, 409);
      if (domain === "unknown") return respond({ code: "IDEA_MATERIALIZE_NEEDS_CLARIFICATION" }, 409);
      const lock = await resolveStoredHumanLock(repository, { projectId, subjectType: idea.subjectType, subjectId: idea.subjectId, subjectRevision: idea.revision }, now());
      if (lock.locked && !lock.approved) return respond({ code: "HUMAN_LOCK_FINAL_DECISION_REQUIRED", lockId: lock.lock?.lockId, snapshotDigest: lock.snapshotDigest }, 409);
      const rawItems = Array.isArray(body.items) ? body.items : [{ type: idea.subjectType, title: idea.title, description: idea.body }];
      if (!rawItems.length || rawItems.length > 64) return respond({ code: "IDEA_MATERIALIZE_ITEMS_INVALID" }, 400);
      const ids = rawItems.map((_, index) => `work-item:${idea.id}:${idea.revision}:${index + 1}`);
      const workItems = rawItems.map((raw, index) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("IDEA_MATERIALIZE_ITEM_INVALID");
        const value = raw as Record<string, unknown>; const type = String(value.type ?? value.itemType ?? (index === 0 ? idea.subjectType : "task")).toLowerCase().replaceAll("-", "_") as DevelopmentWorkItemType;
        if (!["epic", "feature", "user_story", "task", "sub_task"].includes(type)) throw new Error("IDEA_MATERIALIZE_ITEM_TYPE_INVALID");
        const parentIndex = value.parentIndex === undefined ? undefined : Number(value.parentIndex);
        const parentId = typeof value.parentId === "string" ? value.parentId : parentIndex !== undefined && Number.isInteger(parentIndex) && parentIndex >= 0 && parentIndex < ids.length ? ids[parentIndex] : undefined;
        return createDevelopmentWorkItem({ id: ids[index], projectId, ...(parentId ? { parentId } : {}), type, title: text(value.title ?? (index === 0 ? idea.title : `${idea.title} ${index + 1}`), "materialize_title"), description: typeof value.description === "string" ? value.description : idea.body,
          labels: Array.isArray(value.labels) ? value.labels.filter((item): item is string => typeof item === "string") : [], repositoryIds: Array.isArray(value.repositoryIds) ? value.repositoryIds.filter((item): item is string => typeof item === "string") : [], priority: Number(value.priority ?? 0), domainType: domain === "mixed" ? "business" : domain, createdBy: actorId(principal), at: now() });
      });
      assertDevelopmentWorkItemGraph(workItems);
      const result = await withReviewTransaction(repository, async tx => {
        const saved: PersistedEntity[] = [];
        for (const item of workItems) {
          const payload = { ...item, sourceIdeaId: idea.id, sourceIdeaRevision: idea.revision, sourceIdeaDigest: idea.digest, sourceRunId: idea.sourceRunId, sourceDelegationId: body.sourceDelegationId, materializedByPrincipalId: actorId(principal), materializedByPrincipalKind: principal.principalKind ?? "human", materializeRequestId: requestId };
          const record = { id: item.id, status: item.status, revision: item.revision, payload, createdAt: item.createdAt, updatedAt: item.updatedAt };
          await tx.saveWorkItem(record); saved.push(record);
          await tx.saveWorkItemEvent({ id: `${item.id}:materialized:${requestId}`, status: "completed", revision: 1, payload: { workItemId: item.id, eventType: "idea.materialized", sourceIdeaId: idea.id, sourceIdeaRevision: idea.revision, actorId: actorId(principal), actorKind: principal.principalKind ?? "human", requestId }, createdAt: now(), updatedAt: now() });
        }
        const next = { ...idea, status: "materialized", revision: idea.revision + 1, requestId: idea.requestId, updatedAt: now() };
        const savedIdea = await saveIdea(tx, next);
        const receipt = { receiptId: ideaReceiptId({ requestId, ideaId: idea.id, revision: savedIdea.revision, operation: "idea.materialize" }), operation: "idea.materialize", requestId, projectId, ideaId: idea.id, sourceIdeaRevision: idea.revision, sourceIdeaDigest: idea.digest, workItemIds: saved.map(item => item.id), actorId: actorId(principal), actorKind: principal.principalKind ?? "human", createdAt: now() };
        const receiptPayload = { ...receipt, receiptDigest: digest(receipt) };
        await tx.saveIdeaReceipt({ id: receipt.receiptId, status: "completed", revision: 1, payload: receiptPayload, createdAt: now(), updatedAt: now() });
        return { idea: savedIdea, workItems: saved, receipt: receiptPayload };
      });
      return respond(result, 201);
    }
    if (derive) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const requestId = text(body.requestId ?? uuid(), "requestId");
      const priorReceipt = (await repository.list("idea_receipts", "project_id=? AND request_id=?", [projectId, requestId]))[0];
      if (priorReceipt) {
        const priorIdea = await repository.get("ideas", String((priorReceipt.payload as Record<string, unknown>).ideaId ?? ""));
        if (priorIdea && String(priorIdea.payload.projectId) === projectId) return respond({ idea: priorIdea.payload, record: priorIdea.payload, receipt: priorReceipt.payload }, 200);
      }
      const sourceId = idOf(derive[1]); const source = await repository.get("ideas", sourceId);
      if (!source || String(source.payload.projectId) !== projectId) return respond({ code: "IDEA_NOT_FOUND" }, 404);
      const sourceIdea = source.payload as IdeaRecord; const expected = body.sourceRevision ?? body.expectedRevision;
      if (expected !== undefined && Number(expected) !== sourceIdea.revision) return respond({ code: "IDEA_REVISION_CONFLICT" }, 409);
      const id = typeof body.id === "string" && body.id ? body.id : `idea:${uuid()}`;
      const derived = newIdea({ id, projectId, requestId, title: text(body.title ?? sourceIdea.title, "title"), body: text(body.body ?? sourceIdea.body, "body"),
        subjectType: text(body.subjectType ?? sourceIdea.subjectType, "subjectType"), subjectId: text(body.subjectId ?? sourceIdea.subjectId, "subjectId"), kind: typeof body.kind === "string" ? body.kind : sourceIdea.kind, status: String(body.status ?? "draft"),
        domainType: parseDomainType(body.domainType, sourceIdea.domainType ?? sourceDomainType(sourceIdea.source)),
        sourceType: typeof body.sourceType === "string" ? body.sourceType : sourceIdea.sourceType, sourcePrincipalId: actorId(principal), sourcePrincipalKind: principal.principalKind ?? principal.role,
        source: body.source ?? sourceIdea.source, evidence: body.evidence ?? sourceIdea.evidence, assumptions: body.assumptions ?? sourceIdea.assumptions, assumption: body.assumption ?? sourceIdea.assumption, confidence: body.confidence !== undefined ? Number(body.confidence) : sourceIdea.confidence,
        evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs as string[] : sourceIdea.evidenceRefs, counterEvidenceRefs: Array.isArray(body.counterEvidenceRefs) ? body.counterEvidenceRefs as string[] : sourceIdea.counterEvidenceRefs,
        relatedIdeaIds: Array.isArray(body.relatedIdeaIds) ? body.relatedIdeaIds as string[] : sourceIdea.relatedIdeaIds, generatedByProfessor: principal.role === "professor" ? actorId(principal) : sourceIdea.generatedByProfessor, sourceRunId: typeof body.sourceRunId === "string" ? body.sourceRunId : sourceIdea.sourceRunId,
        parentIdeaId: typeof body.parentIdeaId === "string" ? body.parentIdeaId : sourceId, derivedFromIdeaId: sourceId, derivedFromRevision: sourceIdea.revision, now: now() });
      return await writeIdea(repository, derived, projectId, principal, respond, now, "idea.derive");
    }
    const id = idOf(detail?.[1]) || (typeof body.id === "string" && body.id ? body.id : `idea:${uuid()}`);
    const existing = await repository.get("ideas", id);
    if (existing && String(existing.payload.projectId) !== projectId) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const requestId = text(body.requestId ?? uuid(), "requestId");
    const priorReceipt = (await repository.list("idea_receipts", "project_id=? AND request_id=?", [projectId, requestId]))[0];
    if (priorReceipt) {
      const priorIdea = await repository.get("ideas", String((priorReceipt.payload as Record<string, unknown>).ideaId ?? id));
      if (priorIdea && String(priorIdea.payload.projectId) === projectId) return respond({ idea: priorIdea.payload, record: priorIdea.payload, receipt: priorReceipt.payload }, 200);
    }
    if (existing && method === "POST" && String(existing.payload.requestId) === requestId) {
      const current = existing.payload as IdeaRecord; return respond({ idea: current, receipt: { receiptId: ideaReceiptId({ requestId, ideaId: id, revision: current.revision, operation: "idea.write" }), requestId, ideaId: id, revision: current.revision, digest: current.digest, actorId: actorId(principal), idempotent: true } });
    }
    if (method === "PUT" && !existing) return respond({ code: "IDEA_NOT_FOUND" }, 404);
    const expected = body.expectedRevision ?? body.revision;
    if (existing && expected === undefined) return respond({ code: "IDEA_REVISION_REQUIRED" }, 409);
    if (existing && Number(expected) !== Number(existing.revision ?? existing.payload.revision)) return respond({ code: "IDEA_REVISION_CONFLICT" }, 409);
    const prior = existing?.payload as IdeaRecord | undefined;
    const title = text(body.title ?? prior?.title ?? "", "title"); const content = text(body.body ?? prior?.body ?? "", "body");
    const record: IdeaRecord = { id, projectId, subjectType: text(body.subjectType ?? prior?.subjectType ?? "project", "subjectType"), subjectId: text(body.subjectId ?? prior?.subjectId ?? projectId, "subjectId"), ...(typeof body.kind === "string" ? { kind: body.kind } : prior?.kind ? { kind: prior.kind } : {}), domainType: parseDomainType(body.domainType, prior?.domainType ?? sourceDomainType(body.source ?? prior?.source)), requestId,
      status: String(body.status ?? prior?.status ?? "draft"), revision: prior ? prior.revision + 1 : 1, generation: Number(body.generation ?? prior?.generation ?? 0), title,
      originalBody: prior?.originalBody ?? content, body: content, ...(body.source !== undefined ? { source: body.source } : prior?.source !== undefined ? { source: prior.source } : {}),
      ...(typeof body.sourceType === "string" ? { sourceType: body.sourceType } : prior?.sourceType ? { sourceType: prior.sourceType } : {}), ...(prior?.sourcePrincipalId ? { sourcePrincipalId: prior.sourcePrincipalId } : { sourcePrincipalId: actorId(principal) }),
      ...(prior?.sourcePrincipalKind ? { sourcePrincipalKind: prior.sourcePrincipalKind } : { sourcePrincipalKind: principal.principalKind ?? principal.role }),
      ...(body.evidence !== undefined ? { evidence: body.evidence } : prior?.evidence !== undefined ? { evidence: prior.evidence } : {}), ...(body.assumptions !== undefined ? { assumptions: body.assumptions } : prior?.assumptions !== undefined ? { assumptions: prior.assumptions } : {}), ...(body.assumption !== undefined ? { assumption: body.assumption } : prior?.assumption !== undefined ? { assumption: prior.assumption } : {}),
      ...(Array.isArray(body.evidenceRefs) ? { evidenceRefs: body.evidenceRefs as string[] } : prior?.evidenceRefs ? { evidenceRefs: prior.evidenceRefs } : {}), ...(Array.isArray(body.counterEvidenceRefs) ? { counterEvidenceRefs: body.counterEvidenceRefs as string[] } : prior?.counterEvidenceRefs ? { counterEvidenceRefs: prior.counterEvidenceRefs } : {}), ...(Array.isArray(body.relatedIdeaIds) ? { relatedIdeaIds: body.relatedIdeaIds as string[] } : prior?.relatedIdeaIds ? { relatedIdeaIds: prior.relatedIdeaIds } : {}),
      ...(body.confidence !== undefined ? { confidence: Number(body.confidence) } : prior?.confidence !== undefined ? { confidence: prior.confidence } : {}),
      ...(prior?.generatedByProfessor ? { generatedByProfessor: prior.generatedByProfessor } : principal.role === "professor" ? { generatedByProfessor: actorId(principal) } : {}), ...(typeof body.sourceRunId === "string" ? { sourceRunId: body.sourceRunId } : prior?.sourceRunId ? { sourceRunId: prior.sourceRunId } : {}),
      ...(prior?.parentIdeaId ? { parentIdeaId: prior.parentIdeaId } : {}), ...(prior?.derivedFromIdeaId ? { derivedFromIdeaId: prior.derivedFromIdeaId, derivedFromRevision: prior.derivedFromRevision } : {}),
      createdAt: prior?.createdAt ?? now(), updatedAt: now() };
    return await writeIdea(repository, record, projectId, principal, respond, now, "idea.write", existing ? 200 : 201);
  } catch (error) {
    const code = error instanceof Error ? error.message : "IDEA_REQUEST_INVALID";
    const status = code.includes("FORBIDDEN") ? 403 : code.includes("NOT_FOUND") ? 404 : code.includes("CONFLICT") || code.includes("REVISION_REQUIRED") ? 409 : 400;
    return respond({ code }, status);
  }
}

async function writeIdea(repository: ProfessorDevelopmentRepository, record: IdeaRecord, projectId: string, principal: Principal,
  respond: Respond, now: () => string, operation: string, status = 201): Promise<Response> {
  const result = await withReviewTransaction(repository, async tx => {
    const saved = await saveIdea(tx, record);
    const receiptInput = { requestId: record.requestId, ideaId: record.id, revision: saved.revision, operation };
    const receipt = { receiptId: ideaReceiptId(receiptInput), requestId: record.requestId, ideaId: record.id, operation, revision: saved.revision, digest: saved.digest!, actorId: actorId(principal), createdAt: now() };
    const receiptDigest = digest(receipt);
    await tx.saveIdeaReceipt({ id: receipt.receiptId, status: "completed", revision: 1, payload: { ...receipt, projectId, receiptDigest }, createdAt: now(), updatedAt: now() });
    await tx.saveProfessorAuditEvent({ id: "idea-audit:" + receipt.receiptId, status: "completed", revision: 1, payload: { ...receipt, projectId, action: operation, target: record.id, beforeRevision: record.revision - 1, afterRevision: record.revision, digest: receiptDigest }, createdAt: now(), updatedAt: now() });
    return { saved, receipt };
  });
  return respond({ idea: result.saved, record: result.saved, receipt: result.receipt }, status);
}
