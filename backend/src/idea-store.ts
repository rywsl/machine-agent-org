import { canonicalBytes, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { developmentDomainTypes, type DevelopmentDomainType } from "./development-work-items";

export const ideaStatuses = ["captured", "classified", "linked", "developing", "draft", "proposed", "needs_clarification", "needs_principal_review", "active", "accepted", "rejected", "misconception", "materialized", "archived"] as const;
export type IdeaStatus = typeof ideaStatuses[number];
export type IdeaRecord = {
  id: string;
  projectId: string;
  subjectType: string;
  subjectId: string;
  kind?: string;
  /** Host-classified business domain. New records always persist this field. */
  domainType?: DevelopmentDomainType;
  requestId: string;
  status: IdeaStatus | string;
  revision: number;
  generation: number;
  title: string;
  originalBody: string;
  body: string;
  source?: unknown;
  sourceType?: string;
  sourcePrincipalId?: string;
  sourcePrincipalKind?: string;
  evidence?: unknown;
  evidenceRefs?: string[];
  counterEvidenceRefs?: string[];
  relatedIdeaIds?: string[];
  assumptions?: unknown;
  assumption?: unknown;
  confidence?: number;
  generatedByProfessor?: string;
  sourceRunId?: string;
  parentIdeaId?: string;
  derivedFromIdeaId?: string;
  derivedFromRevision?: number;
  sourceDigest?: string;
  createdAt: string;
  updatedAt: string;
  digest?: string;
  receiptId?: string;
};

const invalidSecret = /(vault:\/\/|secret:\/\/|\bBearer\s+|-----BEGIN .*PRIVATE KEY-----)/i;
function assertText(value: unknown, code: string, max = 100_000): string {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value || value.length > max) throw new Error(code);
  if (invalidSecret.test(value)) throw new Error("IDEA_SECRET_FORBIDDEN");
  return value;
}
function assertOptionalJson(value: unknown, code: string): unknown {
  if (value === undefined) return undefined;
  try { canonicalBytes(value); } catch { throw new Error(code); }
  const serialized = JSON.stringify(value);
  if (serialized && invalidSecret.test(serialized)) throw new Error("IDEA_SECRET_FORBIDDEN");
  return value;
}
function assertStringList(value: unknown, code: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256 || value.some(item => typeof item !== "string" || !item.trim() || item.trim() !== item || item.length > 2_000 || invalidSecret.test(item))) throw new Error(code);
  return [...new Set(value)];
}
export function validateIdeaRecord(record: IdeaRecord): void {
  assertText(record.id, "IDEA_ID_REQUIRED", 512); assertText(record.projectId, "IDEA_PROJECT_REQUIRED", 512);
  assertText(record.subjectType, "IDEA_SUBJECT_TYPE_REQUIRED", 256); assertText(record.subjectId, "IDEA_SUBJECT_ID_REQUIRED", 512);
  assertText(record.requestId, "IDEA_REQUEST_ID_REQUIRED", 512); assertText(record.status, "IDEA_STATUS_REQUIRED", 128);
  assertText(record.title, "IDEA_TITLE_REQUIRED", 4_000); assertText(record.body, "IDEA_BODY_REQUIRED"); assertText(record.originalBody, "IDEA_ORIGINAL_BODY_REQUIRED");
  if (record.kind !== undefined) assertText(record.kind, "IDEA_KIND_INVALID", 256);
  if (record.domainType !== undefined && !developmentDomainTypes.includes(record.domainType)) throw new Error("IDEA_DOMAIN_TYPE_INVALID");
  if (record.sourceType !== undefined) assertText(record.sourceType, "IDEA_SOURCE_TYPE_INVALID", 256);
  if (record.sourcePrincipalId !== undefined) assertText(record.sourcePrincipalId, "IDEA_SOURCE_PRINCIPAL_INVALID", 512);
  if (record.sourcePrincipalKind !== undefined) assertText(record.sourcePrincipalKind, "IDEA_SOURCE_PRINCIPAL_KIND_INVALID", 128);
  if (record.generatedByProfessor !== undefined) assertText(record.generatedByProfessor, "IDEA_GENERATOR_INVALID", 512);
  if (record.sourceRunId !== undefined) assertText(record.sourceRunId, "IDEA_SOURCE_RUN_INVALID", 512);
  if (!Number.isSafeInteger(record.revision) || record.revision < 1 || !Number.isSafeInteger(record.generation) || record.generation < 0) throw new Error("IDEA_REVISION_INVALID");
  if (!record.createdAt || !Number.isFinite(Date.parse(record.createdAt)) || !record.updatedAt || !Number.isFinite(Date.parse(record.updatedAt))) throw new Error("IDEA_TIMESTAMP_INVALID");
  if (record.confidence !== undefined && (!Number.isFinite(record.confidence) || record.confidence < 0 || record.confidence > 1)) throw new Error("IDEA_CONFIDENCE_INVALID");
  assertOptionalJson(record.source, "IDEA_SOURCE_INVALID"); assertOptionalJson(record.evidence, "IDEA_EVIDENCE_INVALID"); assertOptionalJson(record.assumptions, "IDEA_ASSUMPTIONS_INVALID"); assertOptionalJson(record.assumption, "IDEA_ASSUMPTION_INVALID");
  assertStringList(record.evidenceRefs, "IDEA_EVIDENCE_REFS_INVALID"); assertStringList(record.counterEvidenceRefs, "IDEA_COUNTER_EVIDENCE_REFS_INVALID"); assertStringList(record.relatedIdeaIds, "IDEA_RELATED_IDS_INVALID");
  if (record.parentIdeaId !== undefined) assertText(record.parentIdeaId, "IDEA_PARENT_INVALID", 512);
  if (record.derivedFromIdeaId !== undefined) assertText(record.derivedFromIdeaId, "IDEA_DERIVED_FROM_INVALID", 512);
  if (record.derivedFromRevision !== undefined && (!Number.isSafeInteger(record.derivedFromRevision) || record.derivedFromRevision < 1)) throw new Error("IDEA_DERIVED_REVISION_INVALID");
}
export function ideaRecordDigest(record: IdeaRecord): string {
  const { digest: _digest, ...body } = record;
  return digestBytes(canonicalBytes(body));
}
export function ideaRevisionId(ideaId: string, revision: number): string { return `idea-revision:${ideaId}:${revision}`; }

/** Save the current projection and append an immutable revision snapshot. */
export async function saveIdea(repo: ProfessorDevelopmentRepository, record: IdeaRecord): Promise<IdeaRecord & { digest: string }> {
  validateIdeaRecord(record);
  const previous = await repo.get("ideas", record.id);
  const prior = previous?.payload as IdeaRecord | undefined;
  if (prior) {
    if (prior.projectId !== record.projectId || prior.subjectType !== record.subjectType || prior.subjectId !== record.subjectId) throw new Error("IDEA_SCOPE_CONFLICT");
    if (prior.digest !== ideaRecordDigest(prior)) throw new Error("IDEA_RECORD_INTEGRITY");
    if (record.revision < prior.revision) throw new Error("IDEA_REVISION_CONFLICT");
    if (record.revision === prior.revision) {
      const same = ideaRecordDigest(record) === prior.digest;
      if (same) return { ...prior, digest: prior.digest };
      throw new Error("IDEA_REVISION_CONFLICT");
    }
    if (record.revision !== prior.revision + 1) throw new Error("IDEA_REVISION_CONFLICT");
    if (record.originalBody !== prior.originalBody) throw new Error("IDEA_ORIGINAL_IMMUTABLE");
  }
  const payload = { ...record, originalBody: prior?.originalBody ?? record.originalBody, createdAt: prior?.createdAt ?? record.createdAt };
  const digest = ideaRecordDigest(payload);
  const revisionPayload = { ...payload, digest };
  await repo.save("ideas", { id: payload.id, status: payload.status, revision: payload.revision, createdAt: payload.createdAt, updatedAt: payload.updatedAt, payload: revisionPayload }, {
    project_id: payload.projectId, subject_type: payload.subjectType, subject_id: payload.subjectId, request_id: payload.requestId,
    generation: payload.generation, digest,
  });
  await repo.save("idea_revisions", { id: ideaRevisionId(payload.id, payload.revision), status: payload.status, revision: payload.revision, createdAt: payload.createdAt, updatedAt: payload.updatedAt, payload: revisionPayload }, {
    idea_id: payload.id, project_id: payload.projectId, idea_revision: payload.revision, subject_type: payload.subjectType, subject_id: payload.subjectId, digest,
  });
  return { ...payload, digest };
}

export async function listIdeas(repo: ProfessorDevelopmentRepository, input: { projectId: string; subjectId?: string; status?: string; limit?: number; cursor?: string; since?: string }) {
  const limit = Math.min(200, Math.max(1, Number.isSafeInteger(input.limit) ? Number(input.limit) : 50));
  const where = ["project_id=?"]; const params: unknown[] = [input.projectId];
  if (input.subjectId) { assertText(input.subjectId, "IDEA_SUBJECT_ID_REQUIRED", 512); where.push("subject_id=?"); params.push(input.subjectId); }
  if (input.status) { assertText(input.status, "IDEA_STATUS_REQUIRED", 128); where.push("status=?"); params.push(input.status); }
  if (input.since) { if (!Number.isFinite(Date.parse(input.since))) throw new Error("IDEA_SINCE_INVALID"); where.push("updated_at>=?"); params.push(input.since); }
  if (input.cursor) {
    let cursor: { updatedAt: string; id: string };
    try { cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")); } catch { throw new Error("IDEA_CURSOR_INVALID"); }
    if (!cursor || typeof cursor.updatedAt !== "string" || typeof cursor.id !== "string") throw new Error("IDEA_CURSOR_INVALID");
    where.push("(updated_at<? OR (updated_at=? AND id<?))"); params.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }
  const rows = await repo.list("ideas", where.join(" AND "), params); const ideas = rows.map(row => row.payload as IdeaRecord).slice(0, limit);
  const last = ideas.at(-1); const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({ updatedAt: last.updatedAt, id: last.id }), "utf8").toString("base64url") : undefined;
  return { ideas, nextCursor };
}

export async function listIdeaRevisions(repo: ProfessorDevelopmentRepository, ideaId: string, projectId: string) {
  const rows = await repo.list("idea_revisions", "idea_id=? AND project_id=?", [ideaId, projectId]);
  return rows.map(row => row.payload as IdeaRecord).sort((a, b) => a.revision - b.revision);
}

export function newIdea(input: Partial<IdeaRecord> & { id?: string; projectId: string; requestId: string; title: string; body: string; now?: string }): IdeaRecord {
  const at = input.now ?? new SystemClock().now().toISOString(); const body = assertText(input.body, "IDEA_BODY_REQUIRED");
  return { id: input.id ?? `idea:${randomUuid()}`, projectId: input.projectId, subjectType: input.subjectType ?? "project", subjectId: input.subjectId ?? input.projectId,
    ...(input.kind ? { kind: input.kind } : {}), domainType: input.domainType ?? "unknown", requestId: input.requestId, status: input.status ?? "draft", revision: 1, generation: input.generation ?? 0, title: assertText(input.title, "IDEA_TITLE_REQUIRED", 4_000), originalBody: body, body,
    ...(input.sourceType ? { sourceType: input.sourceType } : {}), ...(input.sourcePrincipalId ? { sourcePrincipalId: input.sourcePrincipalId } : {}), ...(input.sourcePrincipalKind ? { sourcePrincipalKind: input.sourcePrincipalKind } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}), ...(input.evidence !== undefined ? { evidence: input.evidence } : {}), ...(input.assumptions !== undefined ? { assumptions: input.assumptions } : {}),
    ...(input.assumption !== undefined ? { assumption: input.assumption } : {}),
    ...(input.evidenceRefs ? { evidenceRefs: input.evidenceRefs } : {}), ...(input.counterEvidenceRefs ? { counterEvidenceRefs: input.counterEvidenceRefs } : {}), ...(input.relatedIdeaIds ? { relatedIdeaIds: input.relatedIdeaIds } : {}),
    ...(input.confidence !== undefined ? { confidence: input.confidence } : {}), ...(input.parentIdeaId ? { parentIdeaId: input.parentIdeaId } : {}),
    ...(input.generatedByProfessor ? { generatedByProfessor: input.generatedByProfessor } : {}), ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.derivedFromIdeaId ? { derivedFromIdeaId: input.derivedFromIdeaId } : {}), ...(input.derivedFromRevision !== undefined ? { derivedFromRevision: input.derivedFromRevision } : {}),
    createdAt: at, updatedAt: at };
}

export type IdeaReceipt = { receiptId: string; requestId: string; ideaId: string; operation: string; revision: number; digest: string; actorId: string; createdAt: string };
export function ideaReceiptId(input: { requestId: string; ideaId: string; revision: number; operation: string }): string { return `idea-receipt:${digestBytes(canonicalBytes(input))}`; }
