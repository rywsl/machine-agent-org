import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { saveLearningRecord, type LearningKind, type LearningRecord } from "./learning-store";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";

const digest = (value: unknown) => digestBytes(canonicalBytes(value));
type Input = { projectId: string; subjectType: string; subjectId: string; requestId: string; sourceIds?: string[]; content?: unknown; createdAt: string; updatedAt?: string; id: string; generation?: number };
const getSources = async (repo: ProfessorDevelopmentRepository, projectId: string, ids: string[]) => {
  const rows = await Promise.all(ids.map(id => repo.get("learning_records", id)));
  if (rows.some(row => !row || row.payload.projectId !== projectId)) throw new Error("LEARNING_SOURCE_NOT_FOUND");
  return rows.map(row => row!.payload as LearningRecord);
};
const save = (repo: ProfessorDevelopmentRepository, input: Input, kind: LearningKind, content: unknown, sourceRefs: string[]) =>
  saveLearningRecord(repo, { id: input.id, projectId: input.projectId, kind, subjectType: input.subjectType, subjectId: input.subjectId,
    requestId: input.requestId, status: "completed", revision: 1, generation: input.generation ?? 0, content, sourceRefs,
    tags: [kind, "deterministic"], createdAt: input.createdAt, updatedAt: input.updatedAt ?? input.createdAt });
export async function reflect(repo: ProfessorDevelopmentRepository, input: Input) {
  if (input.content === undefined) throw new Error("LEARNING_CONTENT_REQUIRED");
  return save(repo, input, "reflect", { observation: input.content, observationDigest: digest(input.content) }, []);
}
export async function ruminate(repo: ProfessorDevelopmentRepository, input: Input) {
  const sourceIds = [...new Set(input.sourceIds ?? [])]; if (!sourceIds.length) throw new Error("LEARNING_SOURCE_REQUIRED");
  const sources = await getSources(repo, input.projectId, sourceIds);
  const summaries = sources.map(source => ({ id: source.id, kind: source.kind, revision: source.revision, digest: source.digest, contentDigest: digest(source.content) }));
  return save(repo, input, "ruminate", { sourceDigests: summaries, synthesisDigest: digest(summaries) }, sourceIds);
}
export async function meditate(repo: ProfessorDevelopmentRepository, input: Input) {
  const sourceIds = [...new Set(input.sourceIds ?? [])]; if (!sourceIds.length) throw new Error("LEARNING_SOURCE_REQUIRED");
  const sources = await getSources(repo, input.projectId, sourceIds);
  const facts = sources.flatMap(source => source.kind === "knowledge" && source.content && typeof source.content === "object" ? [source.content] : [{ sourceId: source.id, digest: digest(source.content) }]);
  return save(repo, input, "meditate", { facts, knowledgeDigest: digest(facts), sourceCount: sources.length }, sourceIds);
}
