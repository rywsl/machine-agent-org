import { canonicalBytes, digestBytes } from "./legacy/foundation";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";

export type PerformanceRecord = Record<string, unknown> & {
  id: string;
  projectId: string;
  kind: string;
  subjectId: string;
  requestId: string;
  status: string;
  revision: number;
  generation: number;
  createdAt: string;
  updatedAt: string;
  digest?: string;
};

function storedBody(record: Record<string, unknown>): Record<string, unknown> {
  const { digest: _ignored, ...body } = record;
  // Use exactly the JSON representation that survives a database round trip.
  // Non-finite measurements must not silently turn into null evidence.
  return JSON.parse(JSON.stringify(body, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("PERFORMANCE_NONFINITE_VALUE");
    return value;
  }));
}

export function performanceRecordDigest(record: Record<string, unknown>): string {
  return digestBytes(canonicalBytes(storedBody(record)));
}

function validate(record: PerformanceRecord) {
  for (const value of [record.id, record.projectId, record.kind, record.subjectId, record.requestId, record.status]) {
    if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > 1024 ||
        /[\x00-\x1f]|(?:vault|secret):\/\/|\bBearer\s+|-----BEGIN .*PRIVATE KEY-----/i.test(value)) {
      throw new Error("PERFORMANCE_RECORD_INVALID");
    }
  }
  if (!Number.isSafeInteger(record.revision) || record.revision < 1 ||
      !Number.isSafeInteger(record.generation) || record.generation < 0 ||
      ![record.createdAt, record.updatedAt].every(at => typeof at === "string" && Number.isFinite(Date.parse(at)))) {
    throw new Error("PERFORMANCE_RECORD_INVALID");
  }
}

/** Call inside the same withReviewTransaction as the operation's receipt and
 * audit event. A request can produce several different records. Its stable
 * record IDs, not a unique constraint on request_id, identify exact retries. */
export async function savePerformanceRecord(
  repo: ProfessorDevelopmentRepository,
  record: PerformanceRecord,
): Promise<PerformanceRecord & { digest: string }> {
  validate(record);
  const previous = await repo.get("performance_records", record.id);
  const prior = previous?.payload as PerformanceRecord | undefined;
  if (prior) {
    if (prior.projectId !== record.projectId || prior.kind !== record.kind || prior.subjectId !== record.subjectId) {
      throw new Error("PERFORMANCE_RECORD_SCOPE_CONFLICT");
    }
    if (prior.id !== record.id || previous?.revision !== prior.revision || previous.status !== prior.status ||
        prior.digest !== performanceRecordDigest(prior)) throw new Error("PERFORMANCE_RECORD_INTEGRITY");
    if (record.generation < prior.generation) throw new Error("PERFORMANCE_GENERATION_CONFLICT");
  }
  const body = storedBody({ ...record, createdAt: prior?.createdAt ?? record.createdAt }) as PerformanceRecord;
  const digest = digestBytes(canonicalBytes(body));
  const payload = { ...body, digest };
  if (prior?.digest === digest) return payload;
  if (prior && record.revision !== prior.revision + 1) throw new Error("PERFORMANCE_REVISION_CONFLICT");
  await repo.save("performance_records", {
    id: payload.id, status: payload.status, revision: payload.revision, createdAt: payload.createdAt, updatedAt: payload.updatedAt, payload,
  }, {
    project_id: payload.projectId, kind: payload.kind, subject_id: payload.subjectId, request_id: payload.requestId,
    generation: payload.generation, digest,
  });
  return payload;
}
