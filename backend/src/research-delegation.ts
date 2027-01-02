import { assertFreshDelegation, createDelegation, finishDelegation } from "./delegation-service";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { createResearchDelegation, completeResearchDelegation, type ResearchTask, type ResearchReceipt, type ResearchReport,
  type ResearchSource, type ResearchDelegationReceipt } from "./research-professor";

/** Called inside the same transaction as research_tasks. Only a host-dispatched
 * project task creates a delegation. Direct work retains its own attribution. */
export async function assignResearch(repo: ProfessorDevelopmentRepository, task: ResearchTask, sender: string, requestId: string, at: string,
  parent: { parentDelegationId?: string; senderRunId?: string } = {}) {
  if (!task.projectId || task.delegationId || task.status === "completed") throw new Error("RESEARCH_ASSIGNMENT_INVALID");
  const self = !!parent.senderRunId;
  const { delegationId } = await createDelegation(repo, {
    projectId: task.projectId, ...parent, senderPrincipalId: sender, senderPrincipalKind: self ? "professor" : "foreman",
    recipientPrincipalId: task.researchProfessorId, recipientPrincipalKind: "professor", requestId,
    body: task.question, rootTaskId: task.id, status: "in_progress",
    context: [{ kind: "research_task", taskId: task.id, revision: task.revision, searchScope: task.searchScope }],
  }, at);
  const existing = await repo.get("research_delegations", delegationId);
  if (existing && existing.payload.taskId !== task.id) throw new Error("RESEARCH_DELEGATION_CONFLICT");
  const receipt = createResearchDelegation({ projectId: task.projectId, delegationId, taskId: task.id, foremanId: self ? "" : sender, senderPrincipalId: sender,
    professorId: task.researchProfessorId, status: "pending", createdAt: at });
  await repo.saveResearchDelegation({ id: receipt.id, status: receipt.status, payload: receipt, createdAt: at, updatedAt: at });
  return receipt;
}

export async function completeResearchReport(repo: ProfessorDevelopmentRepository, task: ResearchTask, report: ResearchReport,
  receipt: ResearchReceipt, sources: ResearchSource[], originalBody: string, at: string) {
  const { projectId, delegationId } = task;
  if (!projectId || !delegationId) throw new Error("RESEARCH_ASSIGNMENT_INVALID");
  const row = await repo.get("research_delegations", delegationId);
  if (!row || row.payload.taskId !== task.id || row.payload.projectId !== projectId || row.payload.professorId !== task.researchProfessorId) {
    throw new Error("RESEARCH_DELEGATION_CONFLICT");
  }
  const current = await assertFreshDelegation(repo, projectId, delegationId);
  if (current.recipientPrincipalId !== task.researchProfessorId || current.recipientPrincipalKind !== "professor"
    || current.latestReplyId !== row.payload.replyId) throw new Error("RESEARCH_DELEGATION_CONFLICT");
  const selected = sources.filter(source => report.sourceIds.includes(source.sourceId));
  const reply = await finishDelegation(repo, delegationId, {
    supersedesReplyId: current.latestReplyId, sourceReceiptId: receipt.id,
    ...(receipt.runSnapshotDigest !== "snapshot:missing" ? { runSnapshotDigest: receipt.runSnapshotDigest } : {}),
    originalBody: originalBody.trim() ? originalBody : JSON.stringify(report),
    structuredResult: { ...report, receiptDigest: receipt.receiptDigest }, artifactRefs: [report.id],
    evidence: [
      { kind: "research_report", reportId: report.id, digest: report.reportDigest, receiptId: receipt.id, taskId: task.id },
      ...selected.map(source => ({ kind: "research_source", sourceId: source.sourceId, url: source.url, digest: source.sourceDigest })),
      ...report.evidence.map(evidence => ({ kind: "research_evidence", evidenceId: evidence.evidenceId, sourceId: evidence.sourceId, digest: evidence.evidenceDigest })),
    ],
    context: [{ kind: "research_task", taskId: task.id, revision: task.revision }], status: "completed",
  }, at);
  const completed = completeResearchDelegation(row.payload as unknown as ResearchDelegationReceipt,
    { status: "completed", resultDigest: report.reportDigest, researchReceiptId: receipt.id }, at);
  const replyId = reply.replyId;
  if (!replyId) throw new Error("RESEARCH_REPLY_REQUIRED");
  await repo.saveResearchDelegation({ ...row, status: "completed", payload: { ...completed, replyId }, updatedAt: at });
  return { delegationId, replyId };
}
