import { withReviewTransaction } from "./human-lock-context";
import { learningKinds, listLearningRecords, saveLearningRecord, type LearningKind, type LearningRecord } from "./learning-store";
import { meditate, reflect, ruminate } from "./learning-engine";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { canonicalBytes, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";

type Principal = { role?: string; principalId?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
type Prefix = "/api/v1" | "/api/async";
const allowed = new Set(["admin", "foreman", "professor", "user"]);
const scoped = (p: Principal, id: string) => !p.scoped || p.role === "admin" || !!p.projects?.has("*") || !!p.projects?.has(id);
const actorId = (p: Principal) => p.principalId ?? p.professorId ?? p.role ?? "unknown";
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const bodyOf = async (request: Request) => { const value = await request.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const text = (value: unknown, field: string) => { if (typeof value !== "string" || !value.trim() || value.trim() !== value) throw new Error("LEARNING_" + field.toUpperCase() + "_REQUIRED"); return value; };

export async function handleLearningHttp(request: Request, pathname: string, principal: Principal, repository: ProfessorDevelopmentRepository,
  respond: Respond, prefix: Prefix, options: { clock?: import("./legacy/foundation").Clock; uuid?: () => string } = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(prefix + "/learning/") || !principal.role || !allowed.has(principal.role)) return undefined;
  const relative = pathname.slice(prefix.length);
  const clock = options.clock ?? new SystemClock(); const uuid = options.uuid ?? randomUuid; const now = () => clock.now().toISOString();
  const match = /^\/learning\/records(?:\/([^/]+))?$/.exec(relative); const scan = /^\/learning\/scan$/.exec(relative);
  const action = /^\/learning\/(reflect|ruminate|meditate)$/.exec(relative);
  if (!match && !scan && !action) return undefined;
  const query = new URL(request.url).searchParams;
  try {
    if (request.method.toUpperCase() === "GET") {
      const projectId = text(query.get("projectId"), "projectId");
      if (!scoped(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (match?.[1]) { const row = await repository.get("learning_records", decodeURIComponent(match[1]));
        if (!row || String(row.payload.projectId) !== projectId) return respond({ code: "LEARNING_RECORD_NOT_FOUND" }, 404);
        return respond(row.payload); }
      return respond(await listLearningRecords(repository, { projectId, kind: query.get("kind") as LearningKind | undefined,
        subjectId: query.get("subjectId") ?? undefined, limit: query.get("limit") ? Number(query.get("limit")) : undefined,
        cursor: query.get("cursor") ?? undefined, since: query.get("since") ?? undefined }));
    }
    if (action && request.method.toUpperCase() !== "POST" || !action && !["POST", "PUT"].includes(request.method.toUpperCase())) return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await bodyOf(request); const projectId = text(body.projectId, "projectId");
    if (!scoped(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const kind = (action ? action[1] : text(body.kind, "kind")) as LearningKind; if (!learningKinds.includes(kind)) return respond({ code: "LEARNING_KIND_INVALID" }, 400);
    const subjectType = text(body.subjectType ?? "system", "subjectType"); const subjectId = text(body.subjectId ?? projectId, "subjectId");
    const requestId = text(body.requestId ?? uuid(), "requestId"); const id = match?.[1] ? decodeURIComponent(match[1]) : String(body.id ?? `learning:${uuid()}`);
    if (action) {
      const sourceIds = Array.isArray(body.sourceIds) ? body.sourceIds.map(value => text(value, "sourceId")) : undefined;
      const input = { id, projectId, subjectType, subjectId, requestId, sourceIds, content: body.content, createdAt: now(), generation: Number(body.generation ?? 0) };
      const result = await withReviewTransaction(repository, async tx => {
        const saved = await (action[1] === "reflect" ? reflect(tx, input) : action[1] === "ruminate" ? ruminate(tx, input) : meditate(tx, input));
        const receipt = { receiptId: "learning-write:" + digest({ requestId, id, revision: saved.revision }), requestId, id, revision: saved.revision, digest: saved.digest, actorId: actorId(principal), operation: action[1] };
        await tx.saveProfessorAuditEvent({ id: "learning-audit:" + receipt.receiptId, status: "completed", revision: 1, payload: { ...receipt, projectId, action: "learning." + action[1], target: id, digest: digest(receipt) }, createdAt: now(), updatedAt: now() });
        return { saved, receipt };
      });
      return respond({ record: result.saved, receipt: result.receipt }, 201);
    }
    const existing = await repository.get("learning_records", id); if (existing && String(existing.payload.projectId) !== projectId) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (existing && request.method.toUpperCase() === "POST" && existing.payload.requestId === requestId) {
      return respond({ record: existing.payload, receipt: { receiptId: "learning-write:" + digest({ requestId, id, revision: existing.payload.revision }), requestId, id, revision: existing.payload.revision, digest: existing.payload.digest, actorId: actorId(principal), idempotent: true } }, 200);
    }
    if (request.method.toUpperCase() === "PUT" && !existing) return respond({ code: "LEARNING_RECORD_NOT_FOUND" }, 404);
    const expected = body.expectedRevision ?? body.revision;
    if (existing && expected === undefined) return respond({ code: "LEARNING_REVISION_REQUIRED" }, 409);
    if (existing && Number(expected) !== Number(existing.revision ?? existing.payload.revision)) return respond({ code: "LEARNING_REVISION_CONFLICT" }, 409);
    const prior = existing?.payload as LearningRecord | undefined; const revision = prior ? prior.revision + 1 : 1;
    const receiptId = "learning-write:" + digest({ requestId, id, revision });
    const record: LearningRecord = { id, projectId, kind, subjectType, subjectId, requestId, receiptId, status: String(body.status ?? prior?.status ?? "active"),
      revision, generation: Number(body.generation ?? prior?.generation ?? 0), content: body.content ?? prior?.content ?? "",
      ...(body.sourceRefs !== undefined ? { sourceRefs: body.sourceRefs as string[] } : prior?.sourceRefs ? { sourceRefs: prior.sourceRefs } : {}),
      ...(body.parentId !== undefined ? { parentId: String(body.parentId) } : prior?.parentId ? { parentId: prior.parentId } : {}),
      ...(body.tags !== undefined ? { tags: body.tags as string[] } : prior?.tags ? { tags: prior.tags } : {}), createdAt: prior?.createdAt ?? now(), updatedAt: now() };
    const result = await withReviewTransaction(repository, async tx => {
      const saved = await saveLearningRecord(tx, record);
      const receipt = { receiptId, requestId, id, revision, digest: saved.digest, actorId: actorId(principal) };
      await tx.saveProfessorAuditEvent({ id: "learning-audit:" + receiptId, status: "completed", revision: 1,
        payload: { ...receipt, projectId, action: "learning.record.write", target: id, digest: digest(receipt) }, createdAt: now(), updatedAt: now() });
      return { saved, receipt };
    });
    return respond({ record: result.saved, receipt: result.receipt }, existing ? 200 : 201);
  } catch (error) { const code = error instanceof Error ? error.message : "LEARNING_REQUEST_INVALID"; return respond({ code }, code.endsWith("FORBIDDEN") ? 403 : code.endsWith("NOT_FOUND") ? 404 : code.endsWith("CONFLICT") ? 409 : 400); }
}
