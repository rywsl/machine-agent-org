import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import {
  answerQaQuestion, createQaQuestion, createQaReviewerSnapshot, createQaTaskPublication, evaluateQaAcceptance, qaAcceptanceReceipt,
  type QaAcceptance, type QaForkSnapshot, type QaQuestion, type QaReviewerSnapshot, type QaTaskPublication,
} from "./qa-professor";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";

type Principal = { role?: string; principalId?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
export type QaProfessorHttpOptions = { clock?: Clock; uuid?: () => string; resolveFork?: (actorId: string, projectId: string, taskId: string) => Promise<QaForkSnapshot | undefined>; resolveRunSnapshot?: (qaProfessorId: string, taskId: string) => Promise<string | undefined>; allowCallerFork?: boolean };
const id = (value: string | undefined) => value ? decodeURIComponent(value) : "";
const canWrite = (principal: Principal) => principal.role === "admin" || principal.role === "foreman" || principal.role === "professor";
const allowed = (principal: Principal, projectId: string) => !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId));
const body = async (request: Request) => { const value = await request.json().catch(() => ({})); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; };
const payload = <T>(row: PersistedEntity): T => row.payload as T;
const entity = (value: Record<string, unknown>, at: string, idValue: string): PersistedEntity => ({ id: idValue, status: typeof value.status === "string" ? value.status : "active", revision: 1, payload: value, createdAt: at, updatedAt: at });

export async function handleQaProfessorHttp(request: Request, pathname: string, principal: Principal, repository: ProfessorDevelopmentRepository, respond: Respond, prefix: "/api/v1" | "/api/async", options: QaProfessorHttpOptions = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/qa/`)) return undefined;
  const relative = pathname.slice(`${prefix}/qa/`.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? new SystemClock();
  const now = () => clock.now().toISOString();
  const uuid = options.uuid ?? randomUuid;
  const parts = relative.split("/");
  const resource = parts[0];
  const resourceId = id(parts[1]);
  const action = parts[2];
  const projectAllowed = (projectId: string) => allowed(principal, projectId);
  const write = () => canWrite(principal) ? undefined : respond({ code: "FORBIDDEN_ROLE" }, 403);
  const list = async (table: string, where?: string, params?: unknown[]) => repository.list(table, where, params);
  const visibleList = async (table: string) => {
    const rows = await list(table);
    if (!principal.scoped || principal.role === "admin") return rows;
    return rows.filter(row => projectAllowed(String(row.payload.projectId ?? row.payload.project_id ?? "")));
  };
  const visibleOne = async (table: string, rowId: string) => {
    const row = await repository.get(table, rowId);
    if (!row) return undefined;
    if (!projectAllowed(String(row.payload.projectId ?? row.payload.project_id ?? ""))) throw new Error("FORBIDDEN_SCOPE");
    return row;
  };
  try {
    if (resource === "publications") {
      if (method === "GET") return respond(resourceId ? await visibleOne("qa_task_publications", resourceId) : await visibleList("qa_task_publications"));
      const denied = write(); if (denied) return denied;
      const input = await body(request); const projectId = String(input.projectId ?? ""); const taskId = String(input.taskId ?? "");
      if (!projectAllowed(projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const publisherId = String(input.publisherId ?? principal.professorId ?? principal.principalId ?? "");
      const fork = options.resolveFork ? await options.resolveFork(publisherId, projectId, taskId) : options.allowCallerFork ? input.publisherFork as QaForkSnapshot : undefined;
      if (!fork) return respond({ code: "QA_PUBLISHER_FORK_REQUIRED" }, 400);
      const publication = createQaTaskPublication({ id: resourceId || `qa-publication:${taskId}`, taskId, projectId, publisherId, publisherFork: fork, workItemRevision: String(input.workItemRevision ?? ""), repositoryRevision: typeof input.repositoryRevision === "string" ? input.repositoryRevision : undefined, environmentRevision: typeof input.environmentRevision === "string" ? input.environmentRevision : undefined, descriptionDigest: String(input.descriptionDigest ?? ""), acceptanceCriteriaDigest: String(input.acceptanceCriteriaDigest ?? ""), attachmentsDigest: typeof input.attachmentsDigest === "string" ? input.attachmentsDigest : undefined, createdAt: now() });
      const record = entity(publication as unknown as Record<string, unknown>, now(), publication.id); await repository.saveQaTaskPublication(record); return respond(record, 201);
    }
    if (resource === "reviewers") {
      if (method === "GET") return respond(resourceId ? await visibleOne("qa_reviewer_snapshots", resourceId) : await visibleList("qa_reviewer_snapshots"));
      const denied = write(); if (denied) return denied;
      const input = await body(request); const projectId = String(input.projectId ?? ""); if (!projectAllowed(projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const reviewerId = String(input.reviewerId ?? principal.professorId ?? principal.principalId ?? ""); const taskId = String(input.taskId ?? "");
      const fork = options.resolveFork ? await options.resolveFork(reviewerId, projectId, taskId) : options.allowCallerFork ? input.reviewerFork as QaForkSnapshot : undefined; if (!fork) return respond({ code: "QA_REVIEWER_FORK_REQUIRED" }, 400);
      const snapshot = createQaReviewerSnapshot({ reviewerId, reviewerFork: fork, taskId, projectId, repositoryId: String(input.repositoryId ?? ""), prId: String(input.prId ?? ""), branch: String(input.branch ?? ""), headCommit: String(input.headCommit ?? ""), diffDigest: String(input.diffDigest ?? ""), workItemRevision: String(input.workItemRevision ?? ""), testResultsDigest: String(input.testResultsDigest ?? ""), artifactDigest: typeof input.artifactDigest === "string" ? input.artifactDigest : undefined, createdAt: now() });
      const record = entity(snapshot as unknown as Record<string, unknown>, now(), resourceId || `qa-reviewer:${snapshot.prId}:${snapshot.reviewerId}`); await repository.saveQaReviewerSnapshot(record); return respond(record, 201);
    }
    if (resource === "questions") {
      if (method === "GET") return respond(resourceId ? await visibleOne("qa_questions", resourceId) : await visibleList("qa_questions"));
      const denied = write(); if (denied) return denied;
      if (action === "answer" && resourceId) {
        const current = await repository.get("qa_questions", resourceId); if (!current) return respond({ code: "QA_QUESTION_NOT_FOUND" }, 404);
        const question = payload<QaQuestion>(current);
        if (!projectAllowed(question.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
        if (question.targetKind === "human_user") {
          if (principal.role !== "admin" && principal.role !== "foreman") return respond({ code: "QA_HUMAN_ACTION_REQUIRED" }, 403);
        } else if (question.targetKind !== "professor" || principal.role === "professor") {
          const actor = principal.professorId ?? principal.principalId;
          if (!actor || actor !== question.targetId) return respond({ code: "QA_QUESTION_TARGET_REQUIRED" }, 403);
        }
        const input = await body(request); const answered = answerQaQuestion(question, { answer: String(input.answer ?? ""), answerReceiptId: String(input.answerReceiptId ?? `qa-answer:${resourceId}`), answeredAt: now(), targetForkDigest: typeof input.targetForkDigest === "string" ? input.targetForkDigest : undefined });
        const record = { ...current, revision: Number(current.revision ?? 1) + 1, payload: answered, status: answered.status, updatedAt: now() }; await repository.saveQaQuestion(record); return respond(record, 200);
      }
      const input = await body(request); const projectId = String(input.projectId ?? ""); if (!projectAllowed(projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const question = createQaQuestion({ questionId: resourceId || `qa-question:${uuid()}`, taskId: String(input.taskId ?? ""), projectId, prId: typeof input.prId === "string" ? input.prId : undefined, askedBy: String(principal.principalId ?? principal.professorId ?? ""), targetKind: input.targetKind as never, targetId: String(input.targetId ?? ""), targetForkId: typeof input.targetForkId === "string" ? input.targetForkId : undefined, targetForkDigest: typeof input.targetForkDigest === "string" ? input.targetForkDigest : undefined, question: String(input.question ?? ""), contextDigest: String(input.contextDigest ?? ""), blocking: input.blocking !== false, expectedBy: typeof input.expectedBy === "string" ? input.expectedBy : undefined, createdAt: now() });
      const record = entity(question as unknown as Record<string, unknown>, now(), question.questionId); await repository.saveQaQuestion(record);
      if (question.targetKind === "human_user") {
        await repository.save("human_action_blockers", entity({
          id: `qa-question-blocker:${question.questionId}`, projectId, taskId: question.taskId, runId: undefined,
          resourceKind: "qa_question", messageDigest: question.contextDigest, state: "pending", questionId: question.questionId,
          summary: question.question, targetId: question.targetId, createdBy: question.askedBy,
        }, now(), `qa-question-blocker:${question.questionId}`));
      }
      return respond(record, 201);
    }
    if (resource === "acceptances") {
      if (method === "GET") return respond(resourceId ? await visibleOne("qa_acceptances", resourceId) : await visibleList("qa_acceptances"));
      const denied = write(); if (denied) return denied;
      if (action === "reevaluate" && resourceId) { /* fall through to the same durable evaluation using stored inputs */ }
      const input = await body(request); const projectId = String(input.projectId ?? ""); if (!projectAllowed(projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const publicationRow = await repository.get("qa_task_publications", String(input.publicationId ?? "")); const reviewerRow = await repository.get("qa_reviewer_snapshots", String(input.reviewerId ?? ""));
      if (!publicationRow || !reviewerRow) return respond({ code: "QA_EVIDENCE_FORK_REQUIRED" }, 400);
      const publication = payload<QaTaskPublication>(publicationRow); const reviewer = payload<QaReviewerSnapshot>(reviewerRow);
      const qaProfessorId = String(input.qaProfessorId ?? principal.professorId ?? principal.principalId ?? "");
      if (principal.role === "professor" && principal.professorId !== qaProfessorId) return respond({ code: "QA_PROFESSOR_REQUIRED" }, 403);
      const questions = (await list("qa_questions", "task_id=?", [String(input.taskId ?? publication.taskId)])).map(payload<QaQuestion>);
      const qaRunSnapshotDigest = options.resolveRunSnapshot ? await options.resolveRunSnapshot(qaProfessorId, publication.taskId) : String(input.qaRunSnapshotDigest ?? ""); if (!qaRunSnapshotDigest) return respond({ code: "QA_RUN_SNAPSHOT_REQUIRED" }, 400);
      const acceptance = evaluateQaAcceptance({ id: resourceId || `qa-acceptance:${publication.taskId}`, taskId: publication.taskId, projectId, qaProfessorId, codingProfessorId: publication.publisherId, publication, reviewer, qaRunSnapshotDigest, currentWorkItemRevision: String(input.currentWorkItemRevision ?? ""), currentHeadCommit: String(input.currentHeadCommit ?? ""), currentDiffDigest: String(input.currentDiffDigest ?? ""), currentAcceptanceCriteriaDigest: String(input.currentAcceptanceCriteriaDigest ?? ""), testRunReceiptId: typeof input.testRunReceiptId === "string" ? input.testRunReceiptId : undefined, reviewReceiptId: typeof input.reviewReceiptId === "string" ? input.reviewReceiptId : undefined, verificationReceiptId: typeof input.verificationReceiptId === "string" ? input.verificationReceiptId : undefined, questions, createdAt: now() });
      const record = entity(acceptance as unknown as Record<string, unknown>, now(), acceptance.id); await repository.saveQaAcceptance(record); const receipt = qaAcceptanceReceipt(acceptance); await repository.saveQaVerificationReceipt(entity({ ...receipt, acceptanceId: acceptance.id, receiptDigest: String(acceptance.resultDigest) }, now(), String(receipt.id))); return respond({ acceptance: record, receipt }, 201);
    }
    return undefined;
  } catch (error) { return respond({ code: error instanceof Error ? error.message : "QA_REQUEST_INVALID" }, 400); }
}
