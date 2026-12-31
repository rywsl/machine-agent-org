import { createHash } from "node:crypto";

export type ExpertMeetingStatus =
  | "draft"
  | "active"
  | "deliberating"
  | "decision_pending"
  | "approved"
  | "rejected"
  | "archived";

export type ProfessorForkInput = {
  professorId: string;
  taskId?: string;
  promptDigest: string;
  skillDigests: readonly string[];
  blockedSkillIds?: readonly string[];
  memoryDigest?: string;
  effort: string;
  permissionDigest: string;
  repositoryRevisions: Readonly<Record<string, string>>;
  /** Frozen host-observed runtime details. These fields are optional for compatibility with v1 forks. */
  grantDigest?: string;
  subagentConfig?: Readonly<Record<string, unknown>>;
  workItemRevision?: string;
  environmentRevision?: string;
  artifactRefs?: readonly string[];
  createdAt: string;
};

export type ProfessorStateFork = ProfessorForkInput & {
  id: string;
  immutableDigest: string;
};

export type ExpertMeetingBudget = Readonly<Record<string, number>>;

export type ExpertMeetingParticipant = {
  professorId: string;
  role?: string;
  fork: ProfessorStateFork;
  joinedAt: string;
};

export type ExpertMeetingMessage = {
  id: string;
  meetingId: string;
  authorProfessorId: string;
  forkId: string;
  sequence: number;
  body: string;
  evidenceRefs: readonly string[];
  createdAt: string;
};

export type ExpertMeetingDecision = {
  outcome: "approve" | "reject";
  decidedBy: string;
  rationale: string;
  evidenceRefs: readonly string[];
  approvedWorkItemId?: string;
  createdAt: string;
};

export type ExpertMeeting = {
  id: string;
  projectId?: string;
  workItemId?: string;
  topic: string;
  status: ExpertMeetingStatus;
  proposerProfessorId: string;
  proposerFork: ProfessorStateFork;
  participants: readonly ExpertMeetingParticipant[];
  messages: readonly ExpertMeetingMessage[];
  budget: ExpertMeetingBudget;
  decision?: ExpertMeetingDecision;
  createdAt: string;
  updatedAt: string;
};

export type SuspendToTodoAuthorization = {
  workItemId: string;
  previousStatus: "suspend";
  nextStatus: "todo";
  meetingId: string;
  approvedBy: string;
  decisionDigest: string;
  changedAt: string;
};

const statuses: readonly ExpertMeetingStatus[] = [
  "draft", "active", "deliberating", "decision_pending", "approved", "rejected", "archived",
];
const transitions: Readonly<Record<ExpertMeetingStatus, readonly ExpertMeetingStatus[]>> = {
  draft: ["active", "archived"],
  active: ["deliberating"],
  deliberating: ["decision_pending"],
  decision_pending: ["approved", "rejected", "archived"],
  approved: ["archived"],
  rejected: ["archived"],
  archived: [],
};

const text = (value: unknown, name: string, max = 4096): string => {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new Error(`EXPERT_MEETING_${name.toUpperCase()}_INVALID`);
  }
  return value.trim();
};

const optionalText = (value: unknown, name: string, max = 4096): string | undefined => {
  if (value === undefined) return undefined;
  return text(value, name, max);
};

function assertDigest(value: unknown, name: string): string {
  const result = text(value, name, 256);
  if (!/^(?:sha256:)?[a-f0-9]{32,128}$/i.test(result)) throw new Error(`EXPERT_MEETING_${name.toUpperCase()}_INVALID`);
  return result;
}

function assertList(values: readonly string[] | undefined, name: string, max = 128): readonly string[] {
  if (!values) return [];
  if (!Array.isArray(values) || values.length > max) throw new Error(`EXPERT_MEETING_${name.toUpperCase()}_INVALID`);
  const result = values.map(value => text(value, name, 512));
  if (new Set(result).size !== result.length) throw new Error(`EXPERT_MEETING_${name.toUpperCase()}_DUPLICATE`);
  return result;
}

function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  throw new Error("EXPERT_MEETING_CANONICAL_INVALID");
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function normalizeFork(input: ProfessorForkInput): ProfessorForkInput {
  const repositoryRevisions: Record<string, string> = {};
  for (const key of Object.keys(input.repositoryRevisions ?? {}).sort()) {
    const repositoryId = text(key, "repository_id", 256);
    repositoryRevisions[repositoryId] = assertDigest(input.repositoryRevisions[repositoryId], "repository_revision");
  }
  return {
    professorId: text(input.professorId, "professor_id", 256),
    taskId: optionalText(input.taskId, "task_id", 256),
    promptDigest: assertDigest(input.promptDigest, "prompt_digest"),
    skillDigests: assertList(input.skillDigests, "skill_digests").map(value => assertDigest(value, "skill_digest")),
    blockedSkillIds: assertList(input.blockedSkillIds, "blocked_skill_ids", 256),
    memoryDigest: input.memoryDigest === undefined ? undefined : assertDigest(input.memoryDigest, "memory_digest"),
    effort: text(input.effort, "effort", 64),
    permissionDigest: assertDigest(input.permissionDigest, "permission_digest"),
    repositoryRevisions,
    ...(input.grantDigest === undefined ? {} : { grantDigest: assertDigest(input.grantDigest, "grant_digest") }),
    ...(input.subagentConfig === undefined ? {} : { subagentConfig: deepFreeze({ ...input.subagentConfig }) }),
    ...(input.workItemRevision === undefined ? {} : { workItemRevision: text(input.workItemRevision, "work_item_revision", 128) }),
    ...(input.environmentRevision === undefined ? {} : { environmentRevision: text(input.environmentRevision, "environment_revision", 128) }),
    artifactRefs: assertList(input.artifactRefs, "artifact_refs", 256),
    createdAt: text(input.createdAt, "created_at", 64),
  };
}

export function createProfessorStateFork(input: ProfessorForkInput, id = `fork:${input.professorId}:${input.createdAt}`): ProfessorStateFork {
  const normalized = normalizeFork(input);
  const fork = {
    ...normalized,
    id: text(id, "fork_id", 256),
    immutableDigest: digest({ schema: "mao.professor-state-fork/1", ...normalized }),
  } satisfies ProfessorStateFork;
  return deepFreeze(fork);
}

function assertStatus(value: string): asserts value is ExpertMeetingStatus {
  if (!statuses.includes(value as ExpertMeetingStatus)) throw new Error("EXPERT_MEETING_STATUS_INVALID");
}

function transition(meeting: ExpertMeeting, next: ExpertMeetingStatus, updatedAt: string): ExpertMeeting {
  assertStatus(next);
  if (!transitions[meeting.status].includes(next)) throw new Error(`EXPERT_MEETING_TRANSITION_INVALID:${meeting.status}:${next}`);
  return deepFreeze({ ...meeting, status: next, updatedAt: text(updatedAt, "updated_at", 64) });
}

export function createExpertMeeting(input: {
  id: string;
  projectId?: string;
  workItemId?: string;
  topic: string;
  proposerProfessorId: string;
  proposerFork: ProfessorStateFork;
  budget?: ExpertMeetingBudget;
  createdAt: string;
}): ExpertMeeting {
  if (input.proposerFork.professorId !== input.proposerProfessorId) throw new Error("EXPERT_MEETING_PROPOSER_FORK_MISMATCH");
  const id = text(input.id, "id", 256);
  const proposerProfessorId = text(input.proposerProfessorId, "proposer_professor_id", 256);
  const meeting = {
    id,
    projectId: optionalText(input.projectId, "project_id", 256),
    workItemId: optionalText(input.workItemId, "work_item_id", 256),
    topic: text(input.topic, "topic", 16_000),
    status: "draft" as const,
    proposerProfessorId,
    proposerFork: input.proposerFork,
    participants: [{ professorId: proposerProfessorId, role: "proposer", fork: input.proposerFork, joinedAt: text(input.createdAt, "created_at", 64) }],
    messages: [],
    budget: deepFreeze({ ...(input.budget ?? {}) }),
    createdAt: text(input.createdAt, "created_at", 64),
    updatedAt: text(input.createdAt, "created_at", 64),
  } satisfies ExpertMeeting;
  return deepFreeze(meeting);
}

export function addExpertMeetingParticipant(meeting: ExpertMeeting, input: {
  professorId: string;
  fork: ProfessorStateFork;
  role?: string;
  joinedAt: string;
}): ExpertMeeting {
  if (!["draft", "active"].includes(meeting.status)) throw new Error("EXPERT_MEETING_PARTICIPANTS_CLOSED");
  const professorId = text(input.professorId, "participant_professor_id", 256);
  if (input.fork.professorId !== professorId) throw new Error("EXPERT_MEETING_PARTICIPANT_FORK_MISMATCH");
  if (meeting.participants.some(participant => participant.professorId === professorId)) throw new Error("EXPERT_MEETING_PARTICIPANT_DUPLICATE");
  return deepFreeze({ ...meeting, participants: [...meeting.participants, {
    professorId, role: optionalText(input.role, "participant_role", 256), fork: input.fork,
    joinedAt: text(input.joinedAt, "joined_at", 64),
  }], updatedAt: text(input.joinedAt, "updated_at", 64) });
}

export function startExpertMeeting(meeting: ExpertMeeting, at: string): ExpertMeeting {
  return transition(meeting, "active", at);
}

export function beginExpertDeliberation(meeting: ExpertMeeting, at: string): ExpertMeeting {
  return transition(meeting, "deliberating", at);
}

export function requestExpertDecision(meeting: ExpertMeeting, at: string): ExpertMeeting {
  return transition(meeting, "decision_pending", at);
}

function participantFor(meeting: ExpertMeeting, professorId: string): ExpertMeetingParticipant {
  const participant = meeting.participants.find(item => item.professorId === professorId);
  if (!participant) throw new Error("EXPERT_MEETING_PARTICIPANT_REQUIRED");
  return participant;
}

export function appendExpertMeetingMessage(meeting: ExpertMeeting, input: {
  id: string;
  authorProfessorId: string;
  body: string;
  evidenceRefs?: readonly string[];
  expectedSequence?: number;
  createdAt: string;
}): ExpertMeeting {
  if (!["active", "deliberating", "decision_pending"].includes(meeting.status)) throw new Error("EXPERT_MEETING_MESSAGES_CLOSED");
  const author = text(input.authorProfessorId, "author_professor_id", 256);
  const participant = participantFor(meeting, author);
  const sequence = meeting.messages.length + 1;
  if (input.expectedSequence !== undefined && input.expectedSequence !== sequence) throw new Error("EXPERT_MEETING_SEQUENCE_CONFLICT");
  const message: ExpertMeetingMessage = deepFreeze({
    id: text(input.id, "message_id", 256), meetingId: meeting.id, authorProfessorId: author,
    forkId: participant.fork.id, sequence, body: text(input.body, "message_body", 32_000),
    evidenceRefs: assertList(input.evidenceRefs, "evidence_refs", 256), createdAt: text(input.createdAt, "created_at", 64),
  });
  if (meeting.messages.some(item => item.id === message.id)) throw new Error("EXPERT_MEETING_MESSAGE_DUPLICATE");
  return deepFreeze({ ...meeting, messages: [...meeting.messages, message], updatedAt: message.createdAt });
}

export function decideExpertMeeting(meeting: ExpertMeeting, input: {
  outcome: "approve" | "reject";
  decidedBy: string;
  rationale: string;
  evidenceRefs?: readonly string[];
  approvedWorkItemId?: string;
  createdAt: string;
}): ExpertMeeting {
  if (meeting.status !== "decision_pending") throw new Error("EXPERT_MEETING_DECISION_NOT_PENDING");
  const decidedBy = text(input.decidedBy, "decided_by", 256);
  participantFor(meeting, decidedBy);
  if (input.outcome === "approve" && meeting.workItemId && input.approvedWorkItemId !== meeting.workItemId) {
    throw new Error("EXPERT_MEETING_WORK_ITEM_REQUIRED");
  }
  if (input.outcome === "reject" && input.approvedWorkItemId !== undefined) throw new Error("EXPERT_MEETING_APPROVED_WORK_ITEM_INVALID");
  const decision: ExpertMeetingDecision = deepFreeze({
    outcome: input.outcome,
    decidedBy,
    rationale: text(input.rationale, "rationale", 32_000),
    evidenceRefs: assertList(input.evidenceRefs, "evidence_refs", 256),
    approvedWorkItemId: input.approvedWorkItemId,
    createdAt: text(input.createdAt, "created_at", 64),
  });
  return deepFreeze({ ...meeting, status: input.outcome === "approve" ? "approved" : "rejected", decision, updatedAt: decision.createdAt });
}

export function archiveExpertMeeting(meeting: ExpertMeeting, at: string): ExpertMeeting {
  return transition(meeting, "archived", at);
}

export function authorizeSuspendToTodo(meeting: ExpertMeeting, input: {
  workItemId: string;
  currentStatus: string;
  changedAt: string;
}): SuspendToTodoAuthorization {
  if (meeting.status !== "approved" || meeting.decision?.outcome !== "approve") throw new Error("EXPERT_MEETING_APPROVAL_REQUIRED");
  if (!meeting.workItemId || meeting.workItemId !== input.workItemId || meeting.decision.approvedWorkItemId !== input.workItemId) {
    throw new Error("EXPERT_MEETING_WORK_ITEM_MISMATCH");
  }
  if (input.currentStatus !== "suspend") throw new Error("EXPERT_MEETING_SUSPEND_REQUIRED");
  return deepFreeze({
    workItemId: text(input.workItemId, "work_item_id", 256), previousStatus: "suspend", nextStatus: "todo",
    meetingId: meeting.id, approvedBy: meeting.decision.decidedBy,
    decisionDigest: digest(meeting.decision), changedAt: text(input.changedAt, "changed_at", 64),
  });
}

export function isImmutableProfessorFork(fork: ProfessorStateFork): boolean {
  return Object.isFrozen(fork)
    && fork.immutableDigest === digest({ schema: "mao.professor-state-fork/1", ...Object.fromEntries(
      Object.entries(fork).filter(([key]) => key !== "id" && key !== "immutableDigest"),
    ) });
}
