import { canonicalBytes, digestBytes } from "./legacy/foundation";

export const qaAcceptanceStatuses = [
  "pending", "preparing", "needs_clarification", "testing", "failed", "blocked",
  "changes_requested", "ready_for_review", "accepted", "rejected", "stale", "needs_reconcile", "human_approval_pending",
] as const;
export type QaAcceptanceStatus = typeof qaAcceptanceStatuses[number];
export const qaQuestionTargetKinds = ["task_publisher", "code_author", "reviewer", "code_owner", "professor", "human_user"] as const;
export type QaQuestionTargetKind = typeof qaQuestionTargetKinds[number];
export const qaQuestionStatuses = ["open", "answered", "rejected", "expired", "cancelled"] as const;
export type QaQuestionStatus = typeof qaQuestionStatuses[number];

type StringRecord = Record<string, unknown>;
const statusSet = new Set<string>(qaAcceptanceStatuses);
const questionTargetSet = new Set<string>(qaQuestionTargetKinds);
const questionStatusSet = new Set<string>(qaQuestionStatuses);
const text = (value: unknown, field: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`QA_${field.toUpperCase()}_INVALID`);
  return value.trim();
};
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const optionalText = (value: unknown, field: string, max = 512) => value === undefined ? undefined : text(value, field, max);
const immutable = <T extends StringRecord>(value: T): Readonly<T> => Object.freeze({ ...value });

export type QaForkSnapshot = {
  forkId: string;
  forkDigest: string;
  actorId: string;
  actorKind: "professor" | "user";
  promptDigest: string;
  skillsDigest: string;
  permissionDigest: string;
  effort: string;
  subagentsEnabled: boolean;
  createdAt: string;
};

export function createQaForkSnapshot(input: Omit<QaForkSnapshot, "forkDigest"> & { forkDigest?: string }): Readonly<QaForkSnapshot> {
  const normalized = {
    forkId: text(input.forkId, "fork_id"), actorId: text(input.actorId, "actor_id"), actorKind: input.actorKind,
    promptDigest: text(input.promptDigest, "prompt_digest", 256), skillsDigest: text(input.skillsDigest, "skills_digest", 256),
    permissionDigest: text(input.permissionDigest, "permission_digest", 256), effort: text(input.effort, "effort", 128),
    subagentsEnabled: input.subagentsEnabled, createdAt: text(input.createdAt, "created_at", 64),
  } satisfies Omit<QaForkSnapshot, "forkDigest">;
  if (normalized.actorKind !== "professor" && normalized.actorKind !== "user") throw new Error("QA_FORK_ACTOR_KIND_INVALID");
  if (typeof normalized.subagentsEnabled !== "boolean") throw new Error("QA_SUBAGENTS_INVALID");
  const forkDigest = digest(["mao.qa-fork/1", normalized]);
  if (input.forkDigest !== undefined && text(input.forkDigest, "fork_digest", 256) !== forkDigest) throw new Error("QA_FORK_DIGEST_MISMATCH");
  return immutable({ ...normalized, forkDigest });
}

export type QaTaskPublication = {
  id: string;
  taskId: string;
  projectId: string;
  publisherId: string;
  publisherFork: QaForkSnapshot;
  workItemRevision: string;
  repositoryRevision?: string;
  environmentRevision?: string;
  descriptionDigest: string;
  acceptanceCriteriaDigest: string;
  attachmentsDigest?: string;
  createdAt: string;
};

export function createQaTaskPublication(input: Omit<QaTaskPublication, "id"> & { id?: string }): Readonly<QaTaskPublication> {
  const publisherFork = createQaForkSnapshot(input.publisherFork);
  if (publisherFork.actorId !== text(input.publisherId, "publisher_id")) throw new Error("QA_PUBLISHER_FORK_MISMATCH");
  const taskId = text(input.taskId, "task_id");
  const projectId = text(input.projectId, "project_id");
  const value = {
    id: text(input.id ?? `qa-publication:${taskId}`, "id"), taskId, projectId, publisherId: publisherFork.actorId,
    publisherFork, workItemRevision: text(input.workItemRevision, "work_item_revision", 256),
    ...(input.repositoryRevision === undefined ? {} : { repositoryRevision: text(input.repositoryRevision, "repository_revision", 256) }),
    ...(input.environmentRevision === undefined ? {} : { environmentRevision: text(input.environmentRevision, "environment_revision", 256) }),
    descriptionDigest: text(input.descriptionDigest, "description_digest", 256), acceptanceCriteriaDigest: text(input.acceptanceCriteriaDigest, "acceptance_criteria_digest", 256),
    ...(input.attachmentsDigest === undefined ? {} : { attachmentsDigest: text(input.attachmentsDigest, "attachments_digest", 256) }),
    createdAt: text(input.createdAt, "created_at", 64),
  } satisfies QaTaskPublication;
  return immutable(value);
}

export type QaReviewerSnapshot = {
  reviewerId: string;
  reviewerFork: QaForkSnapshot;
  taskId: string;
  projectId: string;
  repositoryId: string;
  prId: string;
  branch: string;
  headCommit: string;
  diffDigest: string;
  workItemRevision: string;
  testResultsDigest: string;
  artifactDigest?: string;
  createdAt: string;
};

export function createQaReviewerSnapshot(input: QaReviewerSnapshot): Readonly<QaReviewerSnapshot> {
  const reviewerFork = createQaForkSnapshot(input.reviewerFork);
  if (reviewerFork.actorId !== text(input.reviewerId, "reviewer_id")) throw new Error("QA_REVIEWER_FORK_MISMATCH");
  return immutable({
    reviewerId: reviewerFork.actorId, reviewerFork, taskId: text(input.taskId, "task_id"), projectId: text(input.projectId, "project_id"), repositoryId: text(input.repositoryId, "repository_id"),
    prId: text(input.prId, "pr_id"), branch: text(input.branch, "branch", 512), headCommit: text(input.headCommit, "head_commit", 256), diffDigest: text(input.diffDigest, "diff_digest", 256),
    workItemRevision: text(input.workItemRevision, "work_item_revision", 256), testResultsDigest: text(input.testResultsDigest, "test_results_digest", 256),
    ...(input.artifactDigest === undefined ? {} : { artifactDigest: text(input.artifactDigest, "artifact_digest", 256) }), createdAt: text(input.createdAt, "created_at", 64),
  });
}

export type QaQuestion = {
  questionId: string;
  delegationId?: string;
  replyId?: string;
  taskId: string;
  projectId: string;
  prId?: string;
  askedBy: string;
  targetKind: QaQuestionTargetKind;
  targetId: string;
  targetForkId?: string;
  targetForkDigest?: string;
  question: string;
  contextDigest: string;
  blocking: boolean;
  expectedBy?: string;
  status: QaQuestionStatus;
  answer?: string;
  answerReceiptId?: string;
  createdAt: string;
  answeredAt?: string;
};

export function createQaQuestion(input: Omit<QaQuestion, "status"> & { status?: QaQuestionStatus }): Readonly<QaQuestion> {
  const targetKind = input.targetKind;
  if (!questionTargetSet.has(targetKind)) throw new Error("QA_QUESTION_TARGET_INVALID");
  const status = input.status ?? "open";
  if (!questionStatusSet.has(status)) throw new Error("QA_QUESTION_STATUS_INVALID");
  if (status !== "open" && (!input.answer || !input.answerReceiptId || !input.answeredAt)) throw new Error("QA_QUESTION_ANSWER_REQUIRED");
  return immutable({
    questionId: text(input.questionId, "question_id"), taskId: text(input.taskId, "task_id"), projectId: text(input.projectId, "project_id"),
    ...(input.prId === undefined ? {} : { prId: text(input.prId, "pr_id") }), askedBy: text(input.askedBy, "asked_by"), targetKind, targetId: text(input.targetId, "target_id"),
    ...(input.targetForkId === undefined ? {} : { targetForkId: text(input.targetForkId, "target_fork_id") }), ...(input.targetForkDigest === undefined ? {} : { targetForkDigest: text(input.targetForkDigest, "target_fork_digest", 256) }),
    question: text(input.question, "question", 16_000), contextDigest: text(input.contextDigest, "context_digest", 256), blocking: input.blocking,
    ...(typeof input.expectedBy === "string" ? { expectedBy: text(input.expectedBy, "expected_by", 64) } : {}), status,
    ...(input.answer === undefined ? {} : { answer: text(input.answer, "answer", 16_000) }), ...(input.answerReceiptId === undefined ? {} : { answerReceiptId: text(input.answerReceiptId, "answer_receipt_id") }),
    createdAt: text(input.createdAt, "created_at", 64), ...(input.answeredAt === undefined ? {} : { answeredAt: text(input.answeredAt, "answered_at", 64) }),
  });
}

export function answerQaQuestion(question: QaQuestion, input: { answer: string; answerReceiptId: string; answeredAt: string; targetForkDigest?: string }): Readonly<QaQuestion> {
  if (question.status !== "open") throw new Error("QA_QUESTION_NOT_OPEN");
  if (question.targetForkDigest && input.targetForkDigest !== question.targetForkDigest) throw new Error("QA_QUESTION_FORK_MISMATCH");
  return immutable({ ...question, status: "answered", answer: text(input.answer, "answer", 16_000), answerReceiptId: text(input.answerReceiptId, "answer_receipt_id"), answeredAt: text(input.answeredAt, "answered_at", 64) });
}

export type QaAcceptanceInput = {
  id: string;
  taskId: string;
  projectId: string;
  qaProfessorId: string;
  codingProfessorId: string;
  publication: QaTaskPublication;
  reviewer: QaReviewerSnapshot;
  qaRunSnapshotDigest: string;
  qaRunId?: string;
  qaRunReceiptId?: string;
  delegationId?: string;
  replyId?: string;
  actionRequestId?: string;
  actionGeneration?: number;
  reviewerSnapshotId?: string;
  humanLockSnapshotDigest?: string;
  humanApprovalReceiptId?: string;
  humanApprovalPending?: boolean;
  evidenceDigest?: string;
  currentWorkItemRevision: string;
  currentHeadCommit: string;
  currentDiffDigest: string;
  currentAcceptanceCriteriaDigest: string;
  currentPublisherForkDigest?: string;
  currentReviewerForkDigest?: string;
  testRunReceiptId?: string;
  verificationReceiptId?: string;
  reviewReceiptId?: string;
  questions: readonly QaQuestion[];
  status?: QaAcceptanceStatus;
  reason?: string;
  createdAt: string;
};

export type QaAcceptance = Readonly<QaAcceptanceInput & { status: QaAcceptanceStatus; resultDigest: string }>;

const ensureStable = (input: QaAcceptanceInput) => {
  if (input.publication.taskId !== input.taskId || input.reviewer.taskId !== input.taskId) throw new Error("QA_TASK_MISMATCH");
  if (input.publication.projectId !== input.projectId || input.reviewer.projectId !== input.projectId) throw new Error("QA_PROJECT_MISMATCH");
  if (input.publication.publisherFork.actorId === input.qaProfessorId || input.reviewer.reviewerId === input.qaProfessorId || input.codingProfessorId === input.qaProfessorId) throw new Error("QA_SELF_ACCEPT_FORBIDDEN");
  if (input.currentWorkItemRevision !== input.publication.workItemRevision || input.currentWorkItemRevision !== input.reviewer.workItemRevision) throw new Error("QA_STALE_WORK_ITEM");
  if (input.currentHeadCommit !== input.reviewer.headCommit || input.currentDiffDigest !== input.reviewer.diffDigest) throw new Error("QA_STALE_PR");
  if (input.currentAcceptanceCriteriaDigest !== input.publication.acceptanceCriteriaDigest) throw new Error("QA_STALE_ACCEPTANCE_CRITERIA");
  if (input.currentPublisherForkDigest !== undefined && input.currentPublisherForkDigest !== input.publication.publisherFork.forkDigest) throw new Error("QA_STALE_PUBLISHER_FORK");
  if (input.currentReviewerForkDigest !== undefined && input.currentReviewerForkDigest !== input.reviewer.reviewerFork.forkDigest) throw new Error("QA_STALE_REVIEWER_FORK");
};

export function evaluateQaAcceptance(input: QaAcceptanceInput): QaAcceptance {
  if (input.status !== undefined && !statusSet.has(input.status)) throw new Error("QA_ACCEPTANCE_STATUS_INVALID");
  ensureStable(input);
  const openBlocking = input.questions.filter(question => question.blocking && question.status === "open");
  const unresolved = input.questions.some(question => question.blocking && (question.status !== "answered" || !question.answerReceiptId || !question.answer?.trim()));
  const status: QaAcceptanceStatus = openBlocking.length ? "needs_clarification" : unresolved ? "blocked" : !input.testRunReceiptId ? "testing" : !input.reviewReceiptId ? "ready_for_review" : !input.verificationReceiptId ? "testing" : input.humanApprovalPending ? "human_approval_pending" : "accepted";
  const evidence: StringRecord = {
    taskId: input.taskId, projectId: input.projectId, qaProfessorId: input.qaProfessorId,
    publisherForkDigest: input.publication.publisherFork.forkDigest,
    reviewerForkDigest: input.reviewer.reviewerFork.forkDigest,
    qaRunSnapshotDigest: text(input.qaRunSnapshotDigest, "qa_run_snapshot_digest", 256),
    headCommit: input.currentHeadCommit, diffDigest: input.currentDiffDigest,
    acceptanceCriteriaDigest: input.currentAcceptanceCriteriaDigest, status,
    workItemRevision: input.currentWorkItemRevision, questions: input.questions,
    ...(input.evidenceDigest ? { evidenceDigest: input.evidenceDigest } : {}),
    ...(input.humanLockSnapshotDigest ? { humanLockSnapshotDigest: input.humanLockSnapshotDigest } : {}),
    ...(input.humanApprovalReceiptId ? { humanApprovalReceiptId: input.humanApprovalReceiptId } : {}),
    ...(input.currentPublisherForkDigest ? { currentPublisherForkDigest: input.currentPublisherForkDigest } : {}),
    ...(input.currentReviewerForkDigest ? { currentReviewerForkDigest: input.currentReviewerForkDigest } : {}),
    ...(input.testRunReceiptId ? { testRunReceiptId: input.testRunReceiptId } : {}),
    ...(input.verificationReceiptId ? { verificationReceiptId: input.verificationReceiptId } : {}),
    ...(input.reviewReceiptId ? { reviewReceiptId: input.reviewReceiptId } : {}),
  };
  const resultDigest = digest(["mao.qa-acceptance/1", evidence]);
  return immutable({ ...input, status, resultDigest });
}

export function transitionQaAcceptance(current: QaAcceptanceStatus, next: QaAcceptanceStatus): QaAcceptanceStatus {
  if (!statusSet.has(current) || !statusSet.has(next)) throw new Error("QA_ACCEPTANCE_STATUS_INVALID");
  if (current === next) return current;
  const allowed: Record<QaAcceptanceStatus, readonly QaAcceptanceStatus[]> = {
    pending: ["preparing", "blocked", "needs_clarification"], preparing: ["testing", "needs_clarification", "blocked", "stale"],
    needs_clarification: ["preparing", "blocked", "stale"], testing: ["failed", "ready_for_review", "blocked", "needs_reconcile", "stale"],
    failed: ["testing", "changes_requested", "blocked", "stale"], blocked: ["preparing", "needs_clarification", "stale"],
    changes_requested: ["preparing", "rejected", "stale"], ready_for_review: ["accepted", "changes_requested", "blocked", "stale", "human_approval_pending"],
    human_approval_pending: ["accepted", "rejected", "blocked", "stale"],
    accepted: ["stale", "needs_reconcile"], rejected: ["preparing"], stale: ["preparing", "needs_reconcile"], needs_reconcile: ["preparing", "blocked"],
  };
  if (!allowed[current].includes(next)) throw new Error("QA_ACCEPTANCE_TRANSITION_INVALID");
  return next;
}

export function qaAcceptanceReceipt(input: QaAcceptance): StringRecord {
  return { id: input.verificationReceiptId ?? `qa-verification:${input.id}`, kind: "qa.verification", taskId: input.taskId, projectId: input.projectId, status: input.status,
    workItemRevision: input.currentWorkItemRevision,
    ...(input.qaRunReceiptId ? { qaRunReceiptId: input.qaRunReceiptId } : {}),
    ...(input.delegationId ? { delegationId: input.delegationId } : {}),
    ...(input.replyId ? { replyId: input.replyId } : {}),
    ...(input.actionRequestId ? { actionRequestId: input.actionRequestId, actionGeneration: input.actionGeneration } : {}),
    ...(input.humanLockSnapshotDigest ? { humanLockSnapshotDigest: input.humanLockSnapshotDigest } : {}),
    ...(input.humanApprovalReceiptId ? { humanApprovalReceiptId: input.humanApprovalReceiptId } : {}),
    publisherForkDigest: input.publication.publisherFork.forkDigest, reviewerForkDigest: input.reviewer.reviewerFork.forkDigest,
    qaRunSnapshotDigest: input.qaRunSnapshotDigest, headCommit: input.currentHeadCommit, diffDigest: input.currentDiffDigest,
    acceptanceCriteriaDigest: input.currentAcceptanceCriteriaDigest, resultDigest: input.resultDigest,
    ...(input.testRunReceiptId ? { testRunReceiptId: input.testRunReceiptId } : {}),
    ...(input.reviewReceiptId ? { reviewReceiptId: input.reviewReceiptId } : {}),
    ...(input.verificationReceiptId ? { verificationReceiptId: input.verificationReceiptId } : {}),
    createdAt: input.createdAt };
}

export const qaDefaultSkillIds = [
  "mao.skill.qa.acceptance-criteria", "mao.skill.qa.pr-diff-review", "mao.skill.qa.test-plan", "mao.skill.qa.unit-integration",
  "mao.skill.qa.playwright", "mao.skill.qa.failure-matrix", "mao.skill.qa.property", "mao.skill.qa.replay", "mao.skill.qa.production-readonly",
  "mao.skill.qa.receipts-lineage", "mao.skill.qa.formal-obligations", "mao.skill.qa.unknown-effect", "mao.skill.qa.clarification", "mao.skill.qa.acceptance-report",
] as const;

