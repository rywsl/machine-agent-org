import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { authorizeDelegation, createDelegation, finishDelegation, sanitizeDelegationBody } from "./delegation-service";
import { canonicalBytes, digestBytes } from "./legacy/foundation";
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
  "creative_advisory": "question,requestId,context?,source?,assumptions?,uncertainties?,counterEvidence?,subjectId?,subjectType?,ideaRevision?,ideaDigest?",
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
  const delegationId = await authorizeDelegation(repo, actor, projectId, op);
  if (op === "creative_advisory") {
    const allowed = new Set(["question", "requestId", "context", "source", "assumptions", "uncertainties", "counterEvidence", "subjectId", "subjectType", "ideaRevision", "ideaDigest", "projectId"]);
    if (Object.keys(args).some(key => !allowed.has(key))) throw new Error("CREATIVE_ADVISORY_INPUT_INVALID");
    const question = typeof args.question === "string" ? args.question.trim() : "";
    const requestId = typeof args.requestId === "string" ? args.requestId.trim() : "";
    if (!question || question.length > 4000 || !requestId || requestId.length > 512) throw new Error("CREATIVE_ADVISORY_INPUT_INVALID");
    const subjectId = args.subjectId === undefined ? undefined : typeof args.subjectId === "string" ? args.subjectId.trim() : "";
    if (args.subjectId !== undefined && (!subjectId || subjectId.length > 512)) throw new Error("CREATIVE_ADVISORY_INPUT_INVALID");
    const subjectType = args.subjectType === undefined ? undefined : String(args.subjectType);
    if (subjectType !== undefined && subjectType !== "idea") throw new Error("CREATIVE_ADVISORY_SUBJECT_INVALID");
    let ideaRevision: number | undefined;
    let ideaDigest: string | undefined;
    let ideaTitle: string | undefined;
    if (subjectType === "idea") {
      if (!subjectId) throw new Error("CREATIVE_ADVISORY_IDEA_REQUIRED");
      const idea = await repo.get("ideas", subjectId);
      if (!idea || String(idea.payload.projectId) !== projectId) throw new Error("CREATIVE_ADVISORY_IDEA_NOT_FOUND");
      ideaRevision = Number(idea.revision ?? idea.payload.revision ?? 0);
      ideaDigest = String(idea.payload.digest ?? "");
      ideaTitle = typeof idea.payload.title === "string" ? idea.payload.title : undefined;
      if (args.ideaRevision !== undefined && Number(args.ideaRevision) !== ideaRevision) throw new Error("CREATIVE_ADVISORY_IDEA_REVISION_CONFLICT");
      if (args.ideaDigest !== undefined && String(args.ideaDigest) !== ideaDigest) throw new Error("CREATIVE_ADVISORY_IDEA_DIGEST_CONFLICT");
    }
    const contextValue = args.context === undefined ? undefined : args.context;
    const serializedContext = contextValue === undefined ? undefined : JSON.stringify(contextValue);
    if (contextValue !== undefined && (typeof serializedContext !== "string" || serializedContext.length > 16_384)) throw new Error("CREATIVE_ADVISORY_INPUT_INVALID");
    const evidenceField = (name: string) => {
      const value = args[name];
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.length > 64) throw new Error("CREATIVE_ADVISORY_EPISTEMIC_INVALID");
      const serialized = JSON.stringify(value);
      if (typeof serialized !== "string" || serialized.length > 32_768 || /vault:\/\/|secret:\/\/|Bearer\s+|PRIVATE KEY/i.test(serialized)) throw new Error("CREATIVE_ADVISORY_EPISTEMIC_INVALID");
      for (const item of value) {
        if (typeof item === "string") {
          if (!item.trim() || item.length > 2048) throw new Error("CREATIVE_ADVISORY_EPISTEMIC_INVALID");
          continue;
        }
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("CREATIVE_ADVISORY_EPISTEMIC_INVALID");
        const record = item as Record<string, unknown>;
        const text = record.statement ?? record.text ?? record.description ?? (name === "source" ? record.title : undefined);
        if (typeof text !== "string" || !text.trim() || text.length > 2048) throw new Error("CREATIVE_ADVISORY_EPISTEMIC_INVALID");
        if (name === "source") {
          const navigable = [record.digest, record.url, record.ref, record.sourceId].some(value => typeof value === "string" && value.trim());
          if (!navigable) throw new Error("CREATIVE_ADVISORY_SOURCE_INVALID");
        }
      }
      return value;
    };
    const source = evidenceField("source");
    const assumptions = evidenceField("assumptions");
    const uncertainties = evidenceField("uncertainties");
    const counterEvidence = evidenceField("counterEvidence");
    const safeQuestion = sanitizeDelegationBody(question);
    const safeContext = serializedContext === undefined ? undefined : sanitizeDelegationBody(serializedContext);
    const requestDigest = digestBytes(canonicalBytes({ projectId, callerId: actor.principalId, requestId, question: safeQuestion,
      ...(safeContext === undefined ? {} : { context: safeContext }), ...(source ? { source } : {}), ...(assumptions ? { assumptions } : {}),
      ...(uncertainties ? { uncertainties } : {}), ...(counterEvidence ? { counterEvidence } : {}), ...(subjectId ? { subjectId } : {}), ...(subjectType ? { subjectType } : {}),
      ...(ideaRevision !== undefined ? { ideaRevision } : {}), ...(ideaDigest ? { ideaDigest } : {}) }));
    const requestKeyDigest = digestBytes(canonicalBytes({ projectId, callerId: actor.principalId, requestId }));
    const advisoryId = `creative-advisory:${requestKeyDigest}`;
    const existing = await repo.get("creative_advisories", advisoryId);
    if (existing) {
      if (existing.payload.requestDigest !== requestDigest || existing.payload.projectId !== projectId || existing.payload.callerId !== actor.principalId)
        throw new Error("CREATIVE_ADVISORY_REQUEST_CONFLICT");
      return { ...(existing.payload.result as Record<string, unknown>), advisoryResult: existing.payload.result,
        originalBody: existing.payload.originalBody, replay: true, advisoryId, receiptId: existing.payload.receiptId,
        digest: existing.payload.digest, consultationDelegationId: existing.payload.delegationId,
        consultationReplyId: existing.payload.consultationReplyId, consultationReceiptId: existing.payload.consultationReceiptId };
    }
    const at = repo.now().toISOString();
    const receiptId = `creative-receipt:${requestDigest}`;
    const auditId = `audit:creative-advisory:${requestDigest}`;
    const originalBody = ["Creative advisory request", ...(subjectType === "idea" ? [`Idea: ${subjectId}${ideaTitle ? ` · ${ideaTitle}` : ""}`, `Idea revision: ${ideaRevision}`, `Idea digest: ${ideaDigest}`] : []), `Question: ${safeQuestion}`,
      source ? `Sources: ${JSON.stringify(source)}` : undefined, assumptions ? `Assumptions: ${JSON.stringify(assumptions)}` : undefined,
      uncertainties ? `Uncertainties: ${JSON.stringify(uncertainties)}` : undefined, counterEvidence ? `Counter-evidence: ${JSON.stringify(counterEvidence)}` : undefined,
      safeContext === undefined ? undefined : `Context: ${safeContext}`,
      "Advisory: This is a creative perspective for consideration. It is not an execution command or an implementation approval.",
    ].filter(Boolean).join("\n\n");
    const originalBodyDigest = digestBytes(new TextEncoder().encode(originalBody));
    const result = {
      advisoryOnly: true,
      creativePerspective: true,
      executionAllowed: false,
      verificationRequired: true,
      epistemicStatus: "unverified_hypothesis" as const,
      question: safeQuestion,
      ...(source ? { source } : {}), ...(assumptions ? { assumptions } : {}), ...(uncertainties ? { uncertainties } : {}), ...(counterEvidence ? { counterEvidence } : {}),
      validation: { status: "unverified", sourceCount: source?.length ?? 0, assumptionCount: assumptions?.length ?? 0, uncertaintyCount: uncertainties?.length ?? 0, counterEvidenceCount: counterEvidence?.length ?? 0 },
      ...(subjectId ? { subjectId } : {}), ...(subjectType ? { subjectType } : {}),
      ...(ideaRevision !== undefined ? { ideaRevision } : {}), ...(ideaDigest ? { ideaDigest } : {}),
      ...(safeContext === undefined ? {} : { context: JSON.parse(safeContext) }),
      perspective: "Explore alternatives, constraints, and user-visible possibilities before implementation.",
      originalBody,
      originalBodyDigest,
      caller: { principalId: actor.principalId, principalKind: actor.principalKind ?? actor.role },
      ...(actor.runId ? { runId: actor.runId } : {}), ...(delegationId ? { delegationId } : {}),
    };
    const payloadBase = { projectId, callerId: actor.principalId, callerKind: actor.principalKind ?? actor.role,
      requestId, requestDigest, question: safeQuestion, ...(safeContext === undefined ? {} : { context: safeContext }), ...(source ? { source } : {}),
      ...(assumptions ? { assumptions } : {}), ...(uncertainties ? { uncertainties } : {}), ...(counterEvidence ? { counterEvidence } : {}),
      ...(subjectId ? { subjectId } : {}), ...(subjectType ? { subjectType } : {}), ...(ideaRevision !== undefined ? { ideaRevision } : {}),
      ...(ideaDigest ? { ideaDigest } : {}), ...(actor.runId ? { runId: actor.runId } : {}), ...(delegationId ? { delegationId } : {}),
      originalBody, originalBodyDigest, result, receiptId, auditId };
    let persistedDigest = "";
    let consultationDelegationId: string | undefined;
    let consultationReplyId: string | undefined;
    let consultationReceiptId: string | undefined;
    await withReviewTransaction(repo, async tx => {
      const prior = await tx.get("creative_advisories", advisoryId);
      if (prior) return;
      const consultation = await createDelegation(tx, {
        projectId,
        senderPrincipalId: actor.principalId,
        senderPrincipalKind: actor.principalKind ?? actor.role,
        recipientPrincipalId: "professor.creative_vision",
        recipientPrincipalKind: "professor",
        requestId: `creative:${requestId}`,
        body: originalBody,
        rootTaskId: subjectId,
        parentDelegationId: delegationId,
        status: "in_progress",
      }, at);
      const consultationReply = await finishDelegation(tx, consultation.delegationId, {
        originalBody,
        structuredResult: result,
        status: "completed",
        runId: actor.runId,
        sourceReceiptId: receiptId,
      }, at);
      consultationDelegationId = consultation.delegationId;
      consultationReplyId = consultationReply.replyId;
      consultationReceiptId = consultationReply.receiptId;
      (result as Record<string, unknown>).delegationId = consultation.delegationId;
      const payload = { ...payloadBase, delegationId: consultation.delegationId, consultationReplyId: consultationReply.replyId,
        consultationReceiptId: consultationReply.receiptId, result };
      persistedDigest = digestBytes(canonicalBytes(payload));
      await tx.save("creative_advisories", { id: advisoryId, status: "completed", revision: 1, payload: { ...payload, digest: persistedDigest }, createdAt: at, updatedAt: at }, {
        project_id: projectId, caller_id: actor.principalId, request_id: requestId, subject_id: subjectId ?? null,
        run_id: actor.runId ?? null, delegation_id: consultation.delegationId, receipt_id: receiptId, digest: persistedDigest,
      });
      await tx.saveProfessorAuditEvent({ id: auditId, status: "completed", revision: 1, payload: {
        projectId, actorId: actor.principalId, actorKind: actor.principalKind ?? actor.role, action: "creative.advisory",
        target: advisoryId, receiptId, requestId, runId: actor.runId, delegationId: consultation.delegationId, digest: persistedDigest,
        originalBodyDigest, resultDigest: digestBytes(canonicalBytes(result)), createdAt: at,
      }, createdAt: at, updatedAt: at });
    });
    return { ...result, advisoryResult: result, advisoryId, receiptId, digest: persistedDigest, replay: false,
      ...(consultationDelegationId ? { consultationDelegationId } : {}), ...(consultationReplyId ? { consultationReplyId } : {}),
      ...(consultationReceiptId ? { consultationReceiptId } : {}) };
  }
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
    const createdAt = typeof args.createdAt === "string" ? args.createdAt : repo.now().toISOString();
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
