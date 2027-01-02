import type { ProfessorDevelopmentRepository as Repo, PersistedEntity } from "./professor-development-store";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { withReviewTransaction } from "./human-lock-context";
import { assertClaimedHumanAction } from "./human-lock-actions";
import {
  answerQaQuestion, createQaQuestion, createQaReviewerSnapshot, createQaTaskPublication, qaAcceptanceReceipt,
  type QaAcceptance, type QaQuestion, type QaQuestionTargetKind, type QaTaskPublication,
} from "./qa-professor";
import {
  projectCurrentQaAcceptance, qaDigest, qaHostFork, qaRepositoryHead, qaTask, qaTestEvidence, resolveQaEvidence, verificationProfessor,
} from "./qa-professor-evidence";
import { qaAudit, qaComment, qaRow, recordQaReview } from "./qa-professor-review";

type Principal = { role?: string; principalId?: string; principalKind?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
type Respond = (body: unknown, status?: number) => Response;
export type QaProfessorHttpOptions = {
  clock?: Clock; uuid?: () => string;
  onReviewerSnapshot?: (id: string) => Promise<void>;
};
const tables = new Map([["publications", "qa_task_publications"], ["reviewers", "qa_reviewer_snapshots"],
  ["questions", "qa_questions"], ["acceptances", "qa_acceptances"], ["receipts", "qa_verification_receipts"]]);

function expected(input: Record<string, unknown>, fields: Record<string, string>, code: string) {
  for (const [key, value] of Object.entries(fields)) if (input[key] !== undefined && input[key] !== value) throw new Error(code);
}

export async function handleQaProfessorHttp(request: Request, pathname: string, principal: Principal, repository: Repo, respond: Respond,
    prefix: "/api/v1" | "/api/async", options: QaProfessorHttpOptions = {}): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/qa/`)) return undefined;
  const [resource, rawId, action, extra] = pathname.slice(`${prefix}/qa/`.length).split("/");
  const table = tables.get(resource);
  if (!table || extra) return undefined;
  const professor = principal.role === "professor" ? principal.professorId : undefined;
  const human = ["user", "human", "admin"].includes(String(principal.role)) && principal.principalKind === "human";
  const actor = { principalId: professor ?? principal.principalId ?? "", principalKind: human ? "human" : "professor" };
  const allowed = (projectId: string) => Boolean(projectId && (!principal.scoped || principal.projects?.has("*") || principal.projects?.has(projectId)));
  const check = (projectId: string) => { if (!allowed(projectId)) throw new Error("FORBIDDEN_SCOPE"); };
  const at = (options.clock ?? new SystemClock()).now().toISOString();
  const uuid = options.uuid ?? randomUuid;
  try {
    if (!["professor", "admin", "foreman", "user", "human"].includes(String(principal.role))) return respond({ code: "FORBIDDEN_ROLE" }, 403);
    const id = rawId ? decodeURIComponent(rawId) : "";
    if (request.method === "GET" && !action) {
      const project = async (row: PersistedEntity) => resource === "acceptances" ? projectCurrentQaAcceptance(repository, row) : row;
      if (id) {
        const row = await repository.get(table, id);
        if (!row) return respond({ code: "QA_NOT_FOUND" }, 404);
        check(String(row.payload.projectId));
        return respond(await project(row));
      }
      const rows = (await repository.list(table)).filter(row => allowed(String(row.payload.projectId)));
      return respond(await Promise.all(rows.map(project)));
    }
    if (request.method !== "POST" || resource === "receipts" ||
        (id && !(resource === "questions" && action === "answer") && !(resource === "acceptances" && action === "reevaluate"))) {
      return respond({ code: "QA_METHOD_INVALID" }, 405);
    }
    if (!actor.principalId || (!professor && !(human && action === "answer"))) return respond({ code: "FORBIDDEN_ROLE" }, 403);
    const input = await request.json() as Record<string, unknown>;
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("QA_REQUEST_INVALID");
    let committedReviewer: string | undefined;
    const response = await withReviewTransaction(repository, async repo => {
      const prior = id ? await repo.get(table, id) : undefined;
      if (id && !prior) return respond({ code: "QA_NOT_FOUND" }, 404);
      const projectId = String(prior?.payload.projectId ?? input.projectId ?? "");
      const taskId = String(prior?.payload.taskId ?? input.taskId ?? "");
      check(projectId);
      const task = await qaTask(repo, projectId, taskId);
      const { subject, workItemRevision, acceptanceCriteriaDigest, descriptionDigest, environmentRevision, repositoryRevision } = task;
      expected(input, { taskId, projectId, workItemRevision, currentWorkItemRevision: workItemRevision }, "QA_STALE_WORK_ITEM");
      if (resource === "questions" && prior) {
        const question = prior.payload as QaQuestion;
        if (question.targetKind === "human_user" ? !human : !professor) return respond({ code: "QA_QUESTION_TARGET_REQUIRED" }, 403);
        if (actor.principalId !== question.targetId) return respond({ code: "QA_QUESTION_TARGET_REQUIRED" }, 403);
        if (professor) await qaHostFork(repo, professor, task, at);
        if (input.requestId && prior.payload.answerRequestId === input.requestId) {
          if (prior.payload.answerCommandDigest !== qaDigest(input)) throw new Error("QA_REQUEST_CONFLICT");
          return respond(prior);
        }
        const answerReceiptId = `qa-answer:${id}`;
        const answered = answerQaQuestion(question, { answer: String(input.answer ?? ""), answerReceiptId, answeredAt: at,
          targetForkDigest: typeof input.targetForkDigest === "string" ? input.targetForkDigest : undefined });
        const { finishDelegation } = await import("./delegation-service");
        const reply = question.delegationId ? await finishDelegation(repo, question.delegationId, {
          originalBody: answered.answer!, structuredResult: { questionId: id, answerReceiptId, answeredBy: actor },
          evidence: [{ kind: "qa.answer", questionId: id, receiptId: answerReceiptId, ...subject }],
        }, at) : undefined;
        const record = { ...prior, revision: Number(prior.revision) + 1, payload: { ...answered, answeredBy: actor,
          ...(input.requestId ? { answerRequestId: input.requestId, answerCommandDigest: qaDigest(input) } : {}),
          ...(reply ? { replyId: reply.replyId } : {}) },
          status: answered.status, updatedAt: at };
        await repo.saveQaQuestion(record);
        await qaComment(repo, task, actor, answerReceiptId, answered.answer!, at, { parentCommentId: id, questionId: id, receiptId: answerReceiptId,
          ...(reply ? { delegationId: question.delegationId, replyId: reply.replyId } : {}) });
        await qaAudit(repo, task, actor, "qa.answer", id, at, answerReceiptId);
        if (human) {
          const blocker = await repo.get("human_action_blockers", `qa-question-blocker:${id}`);
          if (!blocker || blocker.payload.projectId !== projectId) throw new Error("QA_QUESTION_BLOCKER_REQUIRED");
          await repo.saveHumanActionBlocker({ ...blocker, status: "resolved", payload: { ...blocker.payload, state: "resolved",
            userReceipt: answerReceiptId, resolvedBy: actor.principalId }, updatedAt: at });
        }
        return respond(record);
      }
      if (!professor) return respond({ code: "FORBIDDEN_ROLE" }, 403);
      const fork = await qaHostFork(repo, professor, task, at, resource === "reviewers" ? String(input.repositoryId ?? "") : undefined);
      if (resource === "publications") {
        expected(input, { publisherId: professor }, "QA_ACTOR_FORBIDDEN");
        const publisher = String(task.task.payload.createdBy ?? "");
        if (publisher.startsWith("professor.") && publisher !== professor) throw new Error("QA_ACTOR_FORBIDDEN");
        expected(input, { acceptanceCriteriaDigest, descriptionDigest, environmentRevision, repositoryRevision }, "QA_STALE_WORK_ITEM");
        const previous = (await repo.list(table, "task_id=?", [taskId])).find(row => row.revision === subject.subjectRevision);
        if (previous) {
          if (previous.payload.publisherId !== professor) throw new Error("QA_ACTOR_FORBIDDEN");
          return respond(previous);
        }
        const publication = createQaTaskPublication({ id: `qa-publication:${qaDigest(subject)}`, taskId, projectId,
          publisherId: professor, publisherFork: fork, workItemRevision, repositoryRevision, environmentRevision,
          descriptionDigest, acceptanceCriteriaDigest, attachmentsDigest: qaDigest(task.task.payload.attachments ?? []), createdAt: at });
        const row = qaRow(publication.id, publication, at, subject.subjectRevision);
        await repo.saveQaTaskPublication(row);
        await qaAudit(repo, task, actor, "qa.publish", row.id, at);
        return respond(row, 201);
      }
      if (resource === "reviewers") {
        expected(input, { reviewerId: professor }, "QA_ACTOR_FORBIDDEN");
        const publication = (await repo.list("qa_task_publications", "task_id=?", [taskId]))
          .find(row => row.payload.workItemRevision === workItemRevision)?.payload as QaTaskPublication | undefined;
        if (!publication) throw new Error("QA_PUBLICATION_REQUIRED");
        if (publication.publisherId === professor || professor === verificationProfessor || task.task.payload.assigneeProfessorId === professor)
          throw new Error("QA_SELF_REVIEW_FORBIDDEN");
        const repositoryId = String(input.repositoryId ?? "");
        const headCommit = await qaRepositoryHead(repo, task, repositoryId);
        expected(input, { headCommit }, "QA_STALE_PR");
        const snapshot = createQaReviewerSnapshot({ reviewerId: professor, reviewerFork: fork, taskId, projectId, repositoryId,
          prId: String(input.prId ?? ""), branch: String(input.branch ?? ""), headCommit, diffDigest: String(input.diffDigest ?? ""),
          workItemRevision, testResultsDigest: String(input.testResultsDigest ?? ""),
          artifactDigest: typeof input.artifactDigest === "string" ? input.artifactDigest : undefined, createdAt: at });
        const testRunReceiptId = String(input.testRunReceiptId ?? "");
        const testDigest = await qaTestEvidence(repo, publication, snapshot, testRunReceiptId);
        const previous = await repo.list(table, "task_id=?", [taskId]);
        const revision = previous.reduce((max, row) => Math.max(max, Number(row.revision)), 0) + 1;
        const reviewerSnapshotId = `qa-reviewer:${qaDigest([snapshot, revision])}`;
        const qaRunInput = { reviewerSnapshotId, testRunReceiptId, publicationId: publication.id };
        const row = qaRow(reviewerSnapshotId, { ...snapshot, testRunReceiptId, testDigest, qaRunInput }, at, revision);
        await repo.saveQaReviewerSnapshot(row);
        await qaAudit(repo, task, actor, "qa.review", row.id, at);
        committedReviewer = row.id;
        return respond(row, 201);
      }
      if (professor !== verificationProfessor) throw new Error("QA_PROFESSOR_FORBIDDEN");
      expected(input, { qaProfessorId: professor }, "QA_ACTOR_FORBIDDEN");
      if (resource === "questions") {
        const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId : uuid();
        const questionId = `qa-question:${qaDigest([projectId, professor, requestId])}`;
        const existing = await repo.get("qa_questions", questionId);
        if (existing) {
          if (existing.payload.commandDigest !== qaDigest(input)) throw new Error("QA_REQUEST_CONFLICT");
          return respond(existing);
        }
        const question = createQaQuestion({ questionId, taskId, projectId, askedBy: professor,
          prId: typeof input.prId === "string" ? input.prId : undefined, targetKind: input.targetKind as QaQuestionTargetKind,
          targetId: String(input.targetId ?? ""), targetForkId: typeof input.targetForkId === "string" ? input.targetForkId : undefined,
          targetForkDigest: typeof input.targetForkDigest === "string" ? input.targetForkDigest : undefined,
          question: String(input.question ?? ""), contextDigest: String(input.contextDigest ?? ""),
          blocking: input.blocking !== false, expectedBy: typeof input.expectedBy === "string" ? input.expectedBy : undefined, createdAt: at });
        if (question.targetKind !== "human_user") await qaHostFork(repo, question.targetId, task, at);
        const { createDelegation } = await import("./delegation-service");
        const delegation = await createDelegation(repo, { projectId, workItemId: taskId, requestId: questionId, status: "in_progress",
          senderPrincipalId: professor, senderPrincipalKind: "professor", recipientPrincipalId: question.targetId,
          recipientPrincipalKind: question.targetKind === "human_user" ? "human" : "professor", body: question.question,
          context: [{ kind: "qa.question", questionId, ...subject, contextDigest: question.contextDigest, blocking: question.blocking }],
        }, at);
        const row = qaRow(questionId, { ...question, workItemRevision, requestId, commandDigest: qaDigest(input), delegationId: delegation.delegationId }, at);
        await repo.saveQaQuestion(row);
        await qaComment(repo, task, actor, questionId, question.question, at, { questionId, receiptId: questionId, delegationId: delegation.delegationId });
        await qaAudit(repo, task, actor, "qa.question", questionId, at);
        if (question.targetKind === "human_user") {
          const blockerId = `qa-question-blocker:${questionId}`;
          await repo.saveHumanActionBlocker(qaRow(blockerId, { id: blockerId, projectId, taskId, resourceKind: "qa_question",
            messageDigest: question.contextDigest, state: "pending", questionId, summary: question.question, targetId: question.targetId,
            createdBy: question.askedBy }, at));
        }
        return respond(row, 201);
      }
      const saved = prior?.payload as QaAcceptance | undefined;
      const claim = input.actionRequestId ? await assertClaimedHumanAction(repo, input, professor, subject, ["qa_review_requested"], at) : undefined;
      const acceptance = await resolveQaEvidence(repo, task, {
        publicationId: String(saved?.publication.id ?? input.publicationId ?? ""),
        reviewerSnapshotId: String(saved?.reviewerSnapshotId ?? input.reviewerSnapshotId ?? input.reviewerId ?? ""),
        qaRunId: String(input.qaRunId ?? saved?.qaRunId ?? ""), testRunReceiptId: String(saved?.testRunReceiptId ?? input.testRunReceiptId ?? ""),
        ...(claim ? { actionRequestId: claim.actionRequestId, actionGeneration: claim.generation } : {}),
      }, at);
      expected(input, { qaRunSnapshotDigest: acceptance.qaRunSnapshotDigest, currentHeadCommit: acceptance.currentHeadCommit,
        currentDiffDigest: acceptance.currentDiffDigest, currentAcceptanceCriteriaDigest: acceptanceCriteriaDigest,
        reviewReceiptId: acceptance.reviewReceiptId!, verificationReceiptId: acceptance.verificationReceiptId! }, "QA_EVIDENCE_MISMATCH");
      const existing = await repo.get("qa_acceptances", acceptance.id);
      if (existing) {
        if (acceptance.status === "accepted" && (await projectCurrentQaAcceptance(repo, existing)).status === "stale")
          throw new Error("QA_STALE_ACCEPTANCE");
        const receipt = await repo.get("qa_verification_receipts", acceptance.verificationReceiptId!);
        if (!receipt || receipt.payload.receiptDigest !== acceptance.resultDigest) throw new Error("QA_VERIFICATION_RECEIPT_INVALID");
        return respond({ acceptance: existing, receipt: receipt.payload });
      }
      const links = await recordQaReview(repo, task, actor, acceptance, at);
      const row = qaRow(acceptance.id, { ...acceptance, ...links }, at);
      const receipt = { ...qaAcceptanceReceipt(acceptance), ...links, acceptanceId: acceptance.id, receiptDigest: acceptance.resultDigest };
      await repo.saveQaAcceptance(row);
      await repo.saveQaVerificationReceipt(qaRow(acceptance.verificationReceiptId!, receipt, at));
      return respond({ acceptance: row, receipt }, 201);
    });
    if (response.ok && committedReviewer && options.onReviewerSnapshot) {
      // A post-commit observation cannot retroactively invalidate QA evidence.
      try { await options.onReviewerSnapshot(committedReviewer); }
      catch { console.error("Performance review patrol failed"); }
    }
    return response;
  } catch (error) {
    const code = error instanceof Error ? error.message : "QA_REQUEST_INVALID";
    return respond({ code }, code.includes("FORBIDDEN") || code.includes("SCOPE_REQUIRED") ? 403 :
      code.includes("STALE") || code.endsWith("_BLOCKED") || code.endsWith("_CONFLICT") || code === "QA_PERFORMANCE_REVIEW_REQUIRED" ? 409 : 400);
  }
}
