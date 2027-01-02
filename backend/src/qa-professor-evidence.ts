import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { createProfessorRunSnapshot, resolveProfessorPrompt, professorCan, type ProfessorGrant } from "./professor-domain";
import { professorSkillPackRevision, professorSkillDigests } from "./professor-catalog";
import type { ProfessorSkill, ProfessorSkillBinding } from "./professor-skills";
import { resolveProfessorPromptLayers, type ProfessorRun } from "./professor-runtime";
import { developmentWorkItemTypes, type DevelopmentWorkItemType } from "./development-work-items";
import { resolveStoredHumanLock } from "./human-lock-context";
import { assertNoBlockingPerformanceReview } from "./performance-review";
import type { PersistedEntity, ProfessorDevelopmentRepository as Repo } from "./professor-development-store";
import {
  createQaForkSnapshot, createQaReviewerSnapshot, createQaTaskPublication, evaluateQaAcceptance,
  type QaAcceptance, type QaQuestion, type QaReviewerSnapshot, type QaTaskPublication,
} from "./qa-professor";

export const qaDigest = (value: unknown) => digestBytes(canonicalBytes(value));
export const verificationProfessor = "professor.qa_verification";

export async function qaTask(repo: Repo, projectId: string, taskId: string) {
  const task = await repo.get("development_work_items", taskId);
  if (!projectId || !task || task.payload.projectId !== projectId) throw new Error("QA_TASK_SCOPE_REQUIRED");
  const subjectRevision = Number(task.revision);
  const subjectType = task.payload.type as DevelopmentWorkItemType;
  if (!developmentWorkItemTypes.includes(subjectType) || !Number.isSafeInteger(subjectRevision) || subjectRevision < 1 ||
      Number(task.payload.revision ?? subjectRevision) !== subjectRevision ||
      task.status === "cancelled") throw new Error("QA_STALE_WORK_ITEM");
  const descriptionDigest = qaDigest(task.payload.description ?? "");
  const criteria = task.payload.acceptanceCriteria ?? task.payload.description;
  if (!criteria || !String(criteria).trim()) throw new Error("QA_ACCEPTANCE_CRITERIA_REQUIRED");
  const acceptanceCriteriaDigest = qaDigest(criteria);
  const repositoryIds = Array.isArray(task.payload.repositoryIds) ? task.payload.repositoryIds.map(String) : [];
  const revisions = (rows: PersistedEntity[]) => rows.map(row => [row.id, row.revision ?? 1, row.payload.currentRevision ?? null]).sort(([a], [b]) => String(a).localeCompare(String(b)));
  const repositoryRevision = qaDigest(revisions((await repo.list("project_repositories", "project_id=?", [projectId]))
    .filter(row => repositoryIds.includes(row.id))));
  const environmentRevision = qaDigest(revisions(await repo.list("project_environments", "project_id=?", [projectId])));
  return { projectId, taskId, task, subject: { subjectId: taskId, subjectType, subjectRevision, projectId },
    workItemRevision: String(subjectRevision), descriptionDigest, acceptanceCriteriaDigest, repositoryIds, repositoryRevision, environmentRevision };
}
export type QaTask = Awaited<ReturnType<typeof qaTask>>;

export async function qaHostFork(repo: Repo, actorId: string, task: QaTask, at: string, repositoryId?: string) {
  const { projectId, taskId } = task;
  const professor = await repo.get("professor_agents", actorId);
  if (!professor || professor.status !== "active" || professor.payload.status !== "active" ||
      (professor.payload.scope === "project" && professor.payload.projectId !== projectId)) throw new Error("QA_PROFESSOR_FORBIDDEN");
  const grants = (await repo.list("professor_grants", "professor_id=?", [actorId]))
    .map(row => ({ id: row.id, revision: row.revision ?? 1, payload: row.payload })).sort((a,b) => a.id.localeCompare(b.id));
  const capability = actorId === verificationProfessor ? "test.execute" : "project.read";
  const grant = [...grants].sort((a, b) => b.revision - a.revision)[0]?.payload;
  if (!grant || grant.professorId !== actorId || grant.enabled === false || grant.revokedAt ||
      (grant.expiresAt !== undefined && !(Date.parse(String(grant.expiresAt)) > Date.parse(at))) ||
      !professorCan(grant as ProfessorGrant, capability, { projectId })) throw new Error("QA_PROFESSOR_FORBIDDEN");
  const prompt = resolveProfessorPrompt(await resolveProfessorPromptLayers(repo, { professorId: actorId, projectId, taskId, repositoryId }), at);
  const skills = (await repo.list("professor_skills")).filter(row => row.status === "active").map(row => row.payload as ProfessorSkill);
  const bindings = (await repo.list("professor_skill_bindings", "professor_id=?", [actorId]))
    .filter(row => row.status !== "disabled" && row.payload.professorId === actorId).map(row => row.payload as ProfessorSkillBinding);
  const fork = createQaForkSnapshot({ forkId: `qa-fork:${qaDigest([actorId, projectId, taskId, task.workItemRevision, at])}`,
    actorId, actorKind: "professor", promptDigest: prompt.digest, skillsDigest: professorSkillPackRevision(skills, bindings),
    permissionDigest: qaDigest({ professorId: actorId, grants }), effort: String(professor.payload.effort ?? "high"),
    subagentsEnabled: professor.payload.subagentsEnabled === true, createdAt: at });
  return { ...fork, activeSkills: professorSkillDigests(skills, bindings) };
}

export async function qaRepositoryHead(repo: Repo, task: QaTask, repositoryId: string) {
  const row = await repo.get("project_repositories", repositoryId);
  if (!row || row.payload.projectId !== task.projectId || !task.repositoryIds.includes(repositoryId)) throw new Error("QA_REPOSITORY_SCOPE_REQUIRED");
  if (typeof row.payload.currentRevision !== "string" || !row.payload.currentRevision.trim()) throw new Error("QA_REPOSITORY_REVISION_REQUIRED");
  return row.payload.currentRevision;
}

type Pr = Pick<QaReviewerSnapshot, "repositoryId" | "prId" | "branch" | "headCommit" | "diffDigest">;
function qaTestInput(publication: QaTaskPublication, { repositoryId, prId, branch, headCommit, diffDigest }: Pr) {
  return { kind: "qa.pr-test", projectId: publication.projectId, taskId: publication.taskId, publicationId: publication.id,
    publisherForkDigest: publication.publisherFork.forkDigest, workItemRevision: publication.workItemRevision,
    criteriaDigest: publication.acceptanceCriteriaDigest, repositoryId, prId, branch, headCommit, diffDigest };
}

/** Build the Action input from the published task and the host's checked-out repository revision. */
export async function qaActionBinding(repo: Repo, projectId: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("QA_ACTION_INPUT_REQUIRED");
  const request = value as Record<string, unknown>;
  const publication = (await repo.get("qa_task_publications", String(request.publicationId ?? "")))?.payload as QaTaskPublication | undefined;
  if (!publication || publication.projectId !== projectId) throw new Error("QA_PUBLICATION_REQUIRED");
  const task = await qaTask(repo, projectId, publication.taskId);
  if (publication.workItemRevision !== task.workItemRevision || publication.repositoryRevision !== task.repositoryRevision ||
      publication.environmentRevision !== task.environmentRevision) throw new Error("QA_STALE_WORK_ITEM");
  const repositoryId = String(request.repositoryId ?? "");
  const headCommit = await qaRepositoryHead(repo, task, repositoryId);
  if (request.headCommit !== undefined && request.headCommit !== headCommit) throw new Error("QA_STALE_PR");
  const field = (key: string) => {
    const v = request[key];
    if (typeof v !== "string" || !v.trim() || v.length > 512) throw new Error("QA_ACTION_INPUT_REQUIRED");
    return v.trim();
  };
  const input = qaTestInput(publication, { repositoryId, headCommit, prId: field("prId"), branch: field("branch"), diffDigest: field("diffDigest") });
  return { input, repositoryRevisions: { [repositoryId]: headCommit } };
}

export async function qaTestEvidence(repo: Repo, publication: QaTaskPublication, reviewer: QaReviewerSnapshot, receiptId: string) {
  const runs = (await repo.list("mao_action_runs", "project_id=?", [reviewer.projectId])).filter(row => row.payload.receiptId === receiptId);
  const run = runs[0];
  if (!receiptId || runs.length !== 1 || !run || run.status !== "succeeded" || run.payload.status !== "succeeded" ||
      !["development", "test"].includes(String(run.payload.environment)) ||
      run.payload.outputDigest !== reviewer.testResultsDigest || run.payload.inputDigest !== qaDigest(qaTestInput(publication, reviewer)) ||
      (run.payload.repositoryRevisions as Record<string, string>)?.[reviewer.repositoryId] !== reviewer.headCommit) throw new Error("QA_TEST_RECEIPT_INVALID");
  const steps = await repo.list("mao_action_receipts", "run_id=?", [run.id]);
  if (!steps.length || steps.some(({payload}) => payload.projectId !== reviewer.projectId || payload.effectState !== "succeeded" ||
      !payload.outputDigest || payload.exitCode !== 0)) throw new Error("QA_TEST_STEP_INVALID");
  return qaDigest([run.payload, steps.map(row => [row.id, row.payload])]);
}

type Evidence = { publicationId: string; reviewerSnapshotId: string; qaRunId: string; testRunReceiptId: string;
  actionRequestId?: string; actionGeneration?: number };
export async function resolveQaEvidence(repo: Repo, task: QaTask, ids: Evidence, at: string) {
  const { projectId, taskId, subject, workItemRevision } = task;
  const publicationRow = await repo.get("qa_task_publications", ids.publicationId);
  const reviewerRow = await repo.get("qa_reviewer_snapshots", ids.reviewerSnapshotId);
  if (!publicationRow || !reviewerRow) throw new Error("QA_EVIDENCE_FORK_REQUIRED");
  const publication = createQaTaskPublication(publicationRow.payload as QaTaskPublication);
  const reviewer = createQaReviewerSnapshot(reviewerRow.payload as QaReviewerSnapshot);
  if (publication.projectId !== projectId || reviewer.projectId !== projectId || publication.taskId !== taskId || reviewer.taskId !== taskId) throw new Error("QA_TASK_SCOPE_REQUIRED");
  if (publication.workItemRevision !== workItemRevision || reviewer.workItemRevision !== workItemRevision ||
      publication.descriptionDigest !== task.descriptionDigest || publication.acceptanceCriteriaDigest !== task.acceptanceCriteriaDigest) throw new Error("QA_STALE_WORK_ITEM");
  const head = await qaRepositoryHead(repo, task, reviewer.repositoryId);
  await assertNoBlockingPerformanceReview(repo, projectId, reviewer.prId, head, taskId);
  const latest = (await repo.list("qa_reviewer_snapshots", "task_id=?", [taskId]))
    .filter(row => row.payload.repositoryId === reviewer.repositoryId && row.payload.prId === reviewer.prId)
    .sort((a,b) => Number(b.revision) - Number(a.revision))[0];
  if (latest?.id !== reviewerRow.id || head !== reviewer.headCommit || publication.repositoryRevision !== task.repositoryRevision ||
      publication.environmentRevision !== task.environmentRevision) throw new Error("QA_STALE_PR");
  const publisherFork = await qaHostFork(repo, publication.publisherId, task, publication.publisherFork.createdAt);
  const reviewerFork = await qaHostFork(repo, reviewer.reviewerId, task, reviewer.reviewerFork.createdAt, reviewer.repositoryId);
  const testDigest = await qaTestEvidence(repo, publication, reviewer, ids.testRunReceiptId);
  if (reviewerRow.payload.testRunReceiptId !== ids.testRunReceiptId || reviewerRow.payload.testDigest !== testDigest) throw new Error("QA_TEST_RECEIPT_INVALID");
  const run = (await repo.get("professor_runs", ids.qaRunId))?.payload as ProfessorRun | undefined;
  const snapshot = run?.snapshot;
  const output = run?.output as Record<string, unknown> | undefined;
  if (!run || !snapshot || run.professorId !== verificationProfessor || snapshot.professorId !== verificationProfessor ||
      run.status !== "completed" || !run.receiptId || run.projectId !== projectId || run.taskId !== taskId ||
      snapshot.taskId !== taskId || snapshot.workItemRevision !== workItemRevision ||
      createProfessorRunSnapshot(snapshot).snapshotDigest !== snapshot.snapshotDigest ||
      output?.decision !== "accepted" || output.reviewerSnapshotId !== reviewerRow.id || output.testRunReceiptId !== ids.testRunReceiptId ||
      output.publicationId !== publication.id) throw new Error("QA_RUN_EVIDENCE_REQUIRED");
  const claim = (await repo.get("professor_run_claims", `${ids.qaRunId}:${run.generation}`))?.payload;
  if (claim?.status !== "completed" || claim.terminalReceipt !== run.receiptId || claim.generation !== run.generation ||
      claim.runId !== ids.qaRunId) throw new Error("QA_RUN_RECEIPT_INVALID");
  if (!run.delegationId) throw new Error("QA_RUN_DELEGATION_REQUIRED");
  const { assertFreshDelegation } = await import("./delegation-service");
  const delegation = await assertFreshDelegation(repo, projectId, run.delegationId);
  if (delegation.status !== "completed" || !delegation.latestReplyId || delegation.recipientPrincipalId !== verificationProfessor ||
      delegation.workItemId !== taskId || delegation.recipientRunId !== ids.qaRunId) throw new Error("QA_STALE_DELEGATION");
  const reply = (await repo.get("delegation_replies", delegation.latestReplyId))?.payload;
  const receipt = (await repo.get("delegation_receipts", String(reply?.receiptId ?? "")))?.payload;
  if (reply?.projectId !== projectId || reply.status !== "completed" || reply.delegationId !== run.delegationId ||
      reply.runSnapshotDigest !== snapshot.snapshotDigest || reply.runId !== ids.qaRunId ||
      receipt?.delegationId !== run.delegationId || receipt.replyId !== delegation.latestReplyId ||
      receipt.sourceReceiptId !== run.receiptId || receipt.generation !== run.generation) throw new Error("QA_STALE_REPLY");
  const qaFork = await qaHostFork(repo, verificationProfessor, task, snapshot.createdAt, reviewer.repositoryId);
  if (snapshot.promptDigest !== qaFork.promptDigest || snapshot.permissionDigest !== qaFork.permissionDigest ||
      qaDigest([...snapshot.skillDigests].sort()) !== qaDigest(qaFork.activeSkills)) throw new Error("QA_STALE_RUN");
  const questions = (await repo.list("qa_questions", "task_id=?", [taskId])).map(row => row.payload as QaQuestion);
  if (questions.some(question => question.projectId !== projectId)) throw new Error("QA_TASK_SCOPE_REQUIRED");
  for (const question of questions) {
    if (!question.blocking || !question.delegationId || question.status !== "answered") continue;
    const answer = await assertFreshDelegation(repo, projectId, question.delegationId);
    if (!question.replyId || answer.latestReplyId !== question.replyId || answer.status !== "completed" ||
        answer.workItemId !== taskId || answer.recipientPrincipalId !== question.targetId) throw new Error("QA_STALE_ANSWER");
  }
  const lock = await resolveStoredHumanLock(repo, subject, at);
  if (lock.snapshotDigest !== snapshot.humanLockSnapshotDigest) throw new Error("QA_STALE_HUMAN_LOCK");
  const blockers = await repo.list("human_review_blockers", "subject_id=?", [taskId]);
  if (blockers.some(row => row.payload.projectId === projectId && !["resolved", "closed"].includes(String(row.payload.state)))) throw new Error("QA_HUMAN_REVIEW_REQUIRED");
  const evidenceDigest = qaDigest([ids, publication, reviewer, qaFork.forkDigest, snapshot.snapshotDigest, run.receiptId,
    run.delegationId, delegation.latestReplyId,
    testDigest, questions, lock.snapshotDigest, lock.approvalReceiptId ?? null]);
  const id = `qa-acceptance:${evidenceDigest}`;
  return evaluateQaAcceptance({
    id, taskId, projectId, qaProfessorId: verificationProfessor, codingProfessorId: String(task.task.payload.assigneeProfessorId ?? publication.publisherId),
    publication, reviewer, evidenceDigest, qaRunId: ids.qaRunId, reviewerSnapshotId: ids.reviewerSnapshotId,
    delegationId: run.delegationId, replyId: delegation.latestReplyId,
    ...(ids.actionRequestId ? { actionRequestId: ids.actionRequestId, actionGeneration: ids.actionGeneration } : {}),
    qaRunReceiptId: run.receiptId, qaRunSnapshotDigest: snapshot.snapshotDigest, currentWorkItemRevision: workItemRevision,
    currentHeadCommit: head, currentDiffDigest: reviewer.diffDigest, currentAcceptanceCriteriaDigest: task.acceptanceCriteriaDigest,
    currentPublisherForkDigest: publisherFork.forkDigest, currentReviewerForkDigest: reviewerFork.forkDigest,
    testRunReceiptId: ids.testRunReceiptId, reviewReceiptId: `qa-review-receipt:${evidenceDigest}`,
    verificationReceiptId: `qa-verification:${evidenceDigest}`, humanLockSnapshotDigest: lock.snapshotDigest,
    humanApprovalPending: lock.locked && !lock.approved, ...(lock.approvalReceiptId ? { humanApprovalReceiptId: lock.approvalReceiptId } : {}),
    questions, createdAt: at,
  });
}

/** Verify the current host state again, including at the publication boundary. Never mutate historical receipts. */
export async function assertQaAcceptanceCurrent(repo: Repo, acceptanceId: string): Promise<QaAcceptance> {
  const saved = (await repo.get("qa_acceptances", acceptanceId))?.payload as QaAcceptance | undefined;
  if (saved?.status !== "accepted" || !saved.qaRunId || !saved.reviewerSnapshotId || !saved.testRunReceiptId || !saved.reviewReceiptId ||
      !saved.verificationReceiptId || !saved.evidenceDigest) throw new Error("QA_ACCEPTANCE_REQUIRED");
  const current = await resolveQaEvidence(repo, await qaTask(repo, saved.projectId, saved.taskId), {
    publicationId: saved.publication.id, reviewerSnapshotId: saved.reviewerSnapshotId,
    qaRunId: saved.qaRunId, testRunReceiptId: saved.testRunReceiptId,
  }, repo.now().toISOString());
  const receipt = (await repo.get("qa_verification_receipts", saved.verificationReceiptId))?.payload;
  const review = (await repo.get("review_receipts", saved.reviewReceiptId))?.payload;
  const record = (await repo.get("review_records", String(review?.reviewId ?? "")))?.payload;
  const cycle = (await repo.get("review_cycles", String(review?.reviewCycleId ?? "")))?.payload;
  if (current.status !== "accepted" || current.id !== acceptanceId || current.resultDigest !== saved.resultDigest ||
      receipt?.status !== "accepted" || receipt.acceptanceId !== acceptanceId || receipt.receiptDigest !== current.resultDigest ||
      review?.status !== "accepted" || review.receiptDigest !== current.resultDigest ||
      record?.decision !== "accepted" || record.reviewReceiptDigest !== current.resultDigest ||
      record.reviewReceiptId !== saved.reviewReceiptId || record.reviewerPrincipalId !== verificationProfessor ||
      cycle?.status !== "accepted" || cycle.criteriaDigest !== record.criteriaDigest || cycle.subjectId !== saved.taskId ||
      cycle.subjectRevision !== Number(saved.currentWorkItemRevision)) throw new Error("QA_STALE_ACCEPTANCE");
  return { ...current, createdAt: saved.createdAt };
}

export async function projectCurrentQaAcceptance(repo: Repo, row: PersistedEntity) {
  const payload = row.payload as QaAcceptance & { publicationId?: string; reviewerId?: string };
  if (payload.status === "accepted") {
    try { await assertQaAcceptanceCurrent(repo, row.id); }
    catch { return { ...row, status: "stale", payload: { ...payload, status: "stale" } }; }
  }
  return { ...row, payload };
}
