import { canonicalBytes, digestBytes, randomUuid } from "./legacy/foundation";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";

export const learningKinds = ["reflect", "ruminate", "meditate", "knowledge"] as const;
export type LearningKind = typeof learningKinds[number];
export type LearningRecord = {
  id: string;
  projectId: string;
  kind: LearningKind;
  subjectType: string;
  subjectId: string;
  requestId: string;
  status: string;
  revision: number;
  generation: number;
  content: unknown;
  sourceRefs?: string[];
  parentId?: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
  digest?: string;
  receiptId?: string;
};

const digestBody = (record: LearningRecord): string => {
  const { digest: _digest, ...body } = record;
  return digestBytes(canonicalBytes(body));
};
const text = (value: unknown, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value || value.length > max) throw new Error("LEARNING_FIELD_INVALID");
  if (/vault:\/\/|secret:\/\/|\bBearer\s+|-----BEGIN .*PRIVATE KEY-----/i.test(value)) throw new Error("LEARNING_SECRET_FORBIDDEN");
  return value;
};
const list = (value: unknown, max = 128): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max || value.some(item => typeof item !== "string" || !item.trim() || item.length > 512)) throw new Error("LEARNING_LIST_INVALID");
  return [...new Set(value.map(String))];
};
export function validateLearningRecord(record: LearningRecord) {
  text(record.id); text(record.projectId); text(record.subjectType); text(record.subjectId); text(record.requestId); text(record.status);
  if (!learningKinds.includes(record.kind)) throw new Error("LEARNING_KIND_INVALID");
  if (!Number.isSafeInteger(record.revision) || record.revision < 1 || !Number.isSafeInteger(record.generation) || record.generation < 0) throw new Error("LEARNING_REVISION_INVALID");
  if (!record.createdAt || !Number.isFinite(Date.parse(record.createdAt)) || !record.updatedAt || !Number.isFinite(Date.parse(record.updatedAt))) throw new Error("LEARNING_TIMESTAMP_INVALID");
  list(record.sourceRefs); list(record.tags);
  if (record.parentId !== undefined) text(record.parentId);
}
export function learningRecordDigest(record: LearningRecord): string { return digestBody(record); }

export async function saveLearningRecord(repo: ProfessorDevelopmentRepository, record: LearningRecord): Promise<LearningRecord & { digest: string }> {
  validateLearningRecord(record);
  const previous = await repo.get("learning_records", record.id);
  const prior = previous?.payload as LearningRecord | undefined;
  // Learning lineage is project-scoped. External evidence references such as
  // receipt IDs remain valid when no learning row exists, while a reference to
  // an existing learning record must stay inside the current project.
  const references = [...new Set([...(record.sourceRefs ?? []), ...(record.parentId ? [record.parentId] : [])])];
  for (const reference of references) {
    const linked = await repo.get("learning_records", reference);
    if (linked && String(linked.payload.projectId) !== record.projectId) throw new Error("LEARNING_SCOPE_CONFLICT");
  }
  if (prior) {
    if (prior.projectId !== record.projectId || prior.kind !== record.kind || prior.subjectType !== record.subjectType || prior.subjectId !== record.subjectId)
      throw new Error("LEARNING_SCOPE_CONFLICT");
    if (prior.digest !== learningRecordDigest(prior)) throw new Error("LEARNING_RECORD_INTEGRITY");
    if (record.generation < prior.generation) throw new Error("LEARNING_GENERATION_CONFLICT");
  }
  const payload = { ...record, createdAt: prior?.createdAt ?? record.createdAt };
  const digest = learningRecordDigest(payload);
  if (prior?.digest === digest) return { ...payload, digest };
  if (prior && record.revision !== prior.revision + 1) throw new Error("LEARNING_REVISION_CONFLICT");
  await repo.save("learning_records", {
    id: payload.id, status: payload.status, revision: payload.revision,
    createdAt: payload.createdAt, updatedAt: payload.updatedAt, payload: { ...payload, digest },
  }, { project_id: payload.projectId, kind: payload.kind, subject_type: payload.subjectType,
    subject_id: payload.subjectId, request_id: payload.requestId, generation: payload.generation, digest });
  return { ...payload, digest };
}

export function encodeLearningCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id }), "utf8").toString("base64url");
}
export function decodeLearningCursor(cursor: string): { updatedAt: string; id: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!value || typeof value.updatedAt !== "string" || typeof value.id !== "string") throw new Error();
    return value;
  } catch { throw new Error("LEARNING_CURSOR_INVALID"); }
}
export async function listLearningRecords(repo: ProfessorDevelopmentRepository, input: {
  projectId: string; kind?: LearningKind; subjectId?: string; limit?: number; cursor?: string; since?: string;
}) {
  const limit = Math.min(200, Math.max(1, Number.isSafeInteger(input.limit) ? Number(input.limit) : 50));
  const where = ["project_id=?"]; const params: unknown[] = [input.projectId];
  if (input.kind) { if (!learningKinds.includes(input.kind)) throw new Error("LEARNING_KIND_INVALID"); where.push("kind=?"); params.push(input.kind); }
  if (input.subjectId) { text(input.subjectId); where.push("subject_id=?"); params.push(input.subjectId); }
  if (input.since) { if (!Number.isFinite(Date.parse(input.since))) throw new Error("LEARNING_SINCE_INVALID"); where.push("updated_at>=?"); params.push(input.since); }
  if (input.cursor) { const c = decodeLearningCursor(input.cursor); where.push("(updated_at<? OR (updated_at=? AND id<?))"); params.push(c.updatedAt, c.updatedAt, c.id); }
  const rows = await repo.list("learning_records", where.join(" AND "), params);
  const records = rows.map(row => row.payload as LearningRecord).slice(0, limit);
  const last = records.at(-1);
  return { records, nextCursor: rows.length > limit && last ? encodeLearningCursor(last.updatedAt, last.id) : undefined };
}
