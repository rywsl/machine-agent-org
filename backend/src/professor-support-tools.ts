import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { authorizeDelegation } from "./delegation-service";
import { listLearningRecords, type LearningKind } from "./learning-store";
import { skillSchedulingMetadataDigest, normalizeSkillSchedulingMetadata } from "./skill-scheduling-metadata";
import { professorLearningToolIds } from "./professor-catalog";
import { reflect, ruminate, meditate } from "./learning-engine";
import { withReviewTransaction } from "./human-lock-context";

export const professorSupportToolIds = professorLearningToolIds;
export type ProfessorSupportToolId = typeof professorLearningToolIds[number];
export const professorSupportToolInputs: Record<ProfessorSupportToolId, string> = {
  "learning.reflect": "requestId,content,subjectType?,subjectId?,id?",
  "learning.ruminate": "requestId,sourceIds,subjectType?,subjectId?,id?",
  "learning.meditate": "requestId,sourceIds,subjectType?,subjectId?,id?",
  "knowledge.query": "subjectId?,limit?,cursor?,q?",
  "learning.list": "kind?,subjectId?,limit?,cursor?,since?", "skill.evaluate.get": "evaluationId",
  "skill.schedule.get": "skillId?", "adversarial.query": "subjectId?,limit?,cursor?",
};

type Actor = Parameters<typeof authorizeDelegation>[1];
const project = (args: Record<string, unknown>, actor: Actor) => {
  const projectId = typeof args.projectId === "string" ? args.projectId : actor.projectId;
  if (!projectId) throw new Error("LEARNING_PROJECT_REQUIRED");
  if (actor.projectId && actor.projectId !== projectId) throw new Error("LEARNING_SCOPE_FORBIDDEN");
  return projectId;
};
const limit = (value: unknown) => value === undefined ? undefined : Number(value);

export async function professorSupportCommand(repo: ProfessorDevelopmentRepository, actor: Actor,
  op: ProfessorSupportToolId, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectId = project(args, actor);
  await authorizeDelegation(repo, actor, projectId, op);
  if (op === "skill.evaluate.get") {
    const id = String(args.evaluationId ?? "");
    if (!id || id.length > 512) throw new Error("SKILL_EVALUATION_ID_REQUIRED");
    const row = await repo.get("performance_records", id);
    if (!row || row.payload.projectId !== projectId || row.payload.kind !== "skill_evaluation") throw new Error("SKILL_EVALUATION_NOT_FOUND");
    return { evaluation: row.payload.payload ?? row.payload, receipt: { recordId: id, revision: row.revision, digest: row.payload.digest ?? row.payload.evaluationDigest } };
  }
  if (op === "skill.schedule.get") {
    const rows = await repo.list("professor_subscriptions", "project_id=? OR project_id IS NULL", [projectId]);
    const schedules = rows.flatMap(row => {
      const payload = row.payload as Record<string, unknown>;
      const metadata = payload.scheduling ?? (payload.skillId ? payload : undefined);
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return [];
      if (args.skillId !== undefined && (metadata as Record<string, unknown>).skillId !== args.skillId) return [];
      try { const normalized = normalizeSkillSchedulingMetadata(metadata as any); return [{ ...normalized, digest: skillSchedulingMetadataDigest(normalized), subscriptionId: row.id }]; }
      catch { return []; }
    });
    return { schedules };
  }
  const mutatingLearningRequest = op === "learning.reflect" && args.content !== undefined
    || (op === "learning.ruminate" || op === "learning.meditate") && Array.isArray(args.sourceIds) && args.sourceIds.length > 0;
  if (mutatingLearningRequest) {
    const requestId = typeof args.requestId === "string" && args.requestId.trim() ? args.requestId : undefined;
    if (!requestId) throw new Error("LEARNING_REQUEST_ID_REQUIRED");
    const createdAt = typeof args.createdAt === "string" ? args.createdAt : new Date().toISOString();
    const input = {
      id: typeof args.id === "string" && args.id.trim() ? args.id : `${op}:${requestId}`,
      projectId,
      subjectType: typeof args.subjectType === "string" ? args.subjectType : "professor_run",
      subjectId: typeof args.subjectId === "string" && args.subjectId.trim() ? args.subjectId : actor.runId ?? actor.principalId,
      requestId,
      createdAt,
      updatedAt: createdAt,
      generation: typeof args.generation === "number" ? args.generation : actor.generation,
      content: args.content,
      sourceIds: Array.isArray(args.sourceIds) ? args.sourceIds.map(String) : [],
    };
    const result = await withReviewTransaction(repo, tx =>
      op === "learning.reflect" ? reflect(tx, input) : op === "learning.ruminate" ? ruminate(tx, input) : meditate(tx, input));
    return { record: result, receipt: { receiptId: `learning-tool:${result.id}:${result.revision}`, requestId, digest: result.digest } };
  }
  const kind = op === "learning.reflect" ? "reflect" : op === "learning.ruminate" ? "ruminate" : op === "learning.meditate" ? "meditate" : op === "adversarial.query" ? "knowledge" : args.kind;
  if (op === "adversarial.query") {
    const page = await listLearningRecords(repo, { projectId, kind: "knowledge", subjectId: args.subjectId as string | undefined, limit: limit(args.limit), cursor: args.cursor as string | undefined });
    return { records: page.records.filter(record => record.tags?.some(tag => /adversarial|threat|red.?team/i.test(tag)) || /adversarial|threat|red.?team/i.test(JSON.stringify(record.content))), nextCursor: page.nextCursor };
  }
  if (op === "knowledge.query" && args.q !== undefined) {
    const page = await listLearningRecords(repo, { projectId, kind: "knowledge", subjectId: args.subjectId as string | undefined, limit: limit(args.limit), cursor: args.cursor as string | undefined });
    const q = String(args.q).toLowerCase();
    return { records: page.records.filter(record => JSON.stringify(record.content).toLowerCase().includes(q) || record.tags?.some(tag => tag.toLowerCase().includes(q))), nextCursor: page.nextCursor };
  }
  return listLearningRecords(repo, { projectId, kind: kind as LearningKind | undefined, subjectId: args.subjectId as string | undefined,
    limit: limit(args.limit), cursor: args.cursor as string | undefined, since: args.since as string | undefined });
}
