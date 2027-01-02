import { canonicalBytes, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";

export const researchTaskStatuses = ["pending", "researching", "needs_clarification", "blocked", "completed", "failed", "stale", "needs_reconcile"] as const;
export type ResearchTaskStatus = typeof researchTaskStatuses[number];
export type ResearchSourceKind = "search_result" | "web_page" | "repository" | "paper" | "framework" | "other";
export type ResearchVerificationStatus = "unverified" | "verified" | "conflicted" | "unavailable";

export type ResearchTask = {
  id: string;
  projectId?: string;
  delegationId?: string;
  replyId?: string;
  reportId?: string;
  question: string;
  searchScope: string[];
  requestedBy: string;
  researchProfessorId: string;
  status: ResearchTaskStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  runSnapshotDigest?: string;
  sourceDigest?: string;
  reportDigest?: string;
  receiptId?: string;
  blocker?: string;
};

export type ResearchSource = {
  sourceId: string;
  taskId: string;
  url: string;
  normalizedUrl: string;
  title?: string;
  sourceKind: ResearchSourceKind;
  fetchedAt: string;
  responseStatus?: number;
  contentType?: string;
  sourceDigest: string;
  evidenceDigest?: string;
  citation?: string;
  verificationStatus: ResearchVerificationStatus;
  failureReason?: string;
};

export type ResearchEvidence = {
  evidenceId: string;
  sourceId: string;
  summary: string;
  claims: string[];
  evidenceDigest: string;
  confidence: "low" | "medium" | "high";
  createdAt: string;
};

export type ResearchReport = {
  projectId?: string;
  delegationId?: string;
  replyId?: string;
  id: string;
  taskId: string;
  question: string;
  searchScope: string[];
  sourceIds: string[];
  evidence: ResearchEvidence[];
  feasibility: "feasible" | "partially_feasible" | "infeasible" | "unknown";
  dependencies: string[];
  risks: string[];
  internalExperimentProposals: string[];
  limitations: string[];
  sourceDigest: string;
  evidenceDigest: string;
  reportDigest: string;
  researchReceiptId: string;
  createdAt: string;
};

export type ResearchReceipt = {
  projectId?: string;
  delegationId?: string;
  replyId?: string;
  id: string;
  taskId: string;
  researchProfessorId: string;
  requestedBy: string;
  status: "completed" | "blocked" | "failed" | "needs_clarification";
  runSnapshotDigest: string;
  promptDigest: string;
  skillsDigest: string;
  permissionDigest: string;
  sourceDigest: string;
  evidenceDigest: string;
  reportDigest?: string;
  receiptDigest: string;
  createdAt: string;
};

export type ResearchDelegationReceipt = {
  senderPrincipalId?: string;
  projectId?: string;
  replyId?: string;
  id: string;
  delegationId: string;
  taskId: string;
  foremanId: string;
  professorId: string;
  status: ResearchTaskStatus;
  requestDigest: string;
  resultDigest?: string;
  researchReceiptId?: string;
  createdAt: string;
  updatedAt: string;
};

const nonEmpty = (value: unknown, code: string): string => {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(code);
  return value.trim();
};
const defaultNow = () => new SystemClock().now().toISOString();
const list = (value: readonly string[] | undefined): string[] => [...new Set((value ?? []).map(item => nonEmpty(item, "RESEARCH_LIST_ITEM_REQUIRED")))];
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const normalize = (url: string) => {
  const parsed = new URL(nonEmpty(url, "RESEARCH_SOURCE_URL_REQUIRED"));
  parsed.hash = "";
  return parsed.href;
};
const transitionMap: Record<ResearchTaskStatus, readonly ResearchTaskStatus[]> = {
  pending: ["researching", "blocked", "needs_clarification", "failed"],
  researching: ["completed", "blocked", "needs_clarification", "failed", "stale", "needs_reconcile"],
  needs_clarification: ["researching", "failed", "blocked"],
  blocked: ["researching", "failed", "needs_reconcile"],
  completed: ["stale", "needs_reconcile"],
  failed: ["researching", "needs_reconcile"],
  stale: ["researching", "needs_reconcile"],
  needs_reconcile: ["researching", "failed", "blocked"],
};

export function createResearchTask(input: Omit<ResearchTask, "status" | "revision" | "createdAt" | "updatedAt"> & Partial<Pick<ResearchTask, "status" | "revision" | "createdAt" | "updatedAt">>): ResearchTask {
  const now = input.createdAt ?? defaultNow();
  const question = nonEmpty(input.question, "RESEARCH_QUESTION_REQUIRED");
  const searchScope = list(input.searchScope);
  if (!searchScope.length) throw new Error("RESEARCH_SCOPE_REQUIRED");
  if (!input.researchProfessorId) throw new Error("RESEARCH_PROFESSOR_REQUIRED");
  return { ...input, question, searchScope, status: input.status ?? "pending", revision: input.revision ?? 1, createdAt: now, updatedAt: input.updatedAt ?? now };
}

export function transitionResearchTask(task: ResearchTask, status: ResearchTaskStatus, now = defaultNow(), blocker?: string): ResearchTask {
  if (!researchTaskStatuses.includes(status)) throw new Error("RESEARCH_STATUS_INVALID");
  if (status !== task.status && !transitionMap[task.status].includes(status)) throw new Error("RESEARCH_STATUS_TRANSITION_INVALID");
  return { ...task, status, revision: task.revision + (status === task.status ? 0 : 1), updatedAt: now, ...(blocker ? { blocker } : {}) };
}

export function createResearchSource(input: Omit<ResearchSource, "normalizedUrl" | "sourceDigest" | "verificationStatus"> & Partial<Pick<ResearchSource, "normalizedUrl" | "sourceDigest" | "verificationStatus">>): ResearchSource {
  const url = nonEmpty(input.url, "RESEARCH_SOURCE_URL_REQUIRED");
  const normalizedUrl = input.normalizedUrl ?? normalize(url);
  const sourceDigest = input.sourceDigest ?? digest({ url: normalizedUrl, title: input.title ?? "", responseStatus: input.responseStatus ?? null, contentType: input.contentType ?? null });
  return { ...input, url, normalizedUrl, sourceDigest, verificationStatus: input.verificationStatus ?? "unverified" };
}

export function createResearchEvidence(input: Omit<ResearchEvidence, "evidenceDigest"> & Partial<Pick<ResearchEvidence, "evidenceDigest">>): ResearchEvidence {
  const summary = nonEmpty(input.summary, "RESEARCH_EVIDENCE_SUMMARY_REQUIRED");
  const claims = list(input.claims);
  if (!claims.length) throw new Error("RESEARCH_EVIDENCE_CLAIMS_REQUIRED");
  const evidenceDigest = input.evidenceDigest ?? digest({ sourceId: input.sourceId, summary, claims, confidence: input.confidence });
  return { ...input, summary, claims, evidenceDigest };
}

export function assertResearchSourcesConsistent(sources: readonly ResearchSource[]): void {
  const byUrl = new Map<string, string>();
  for (const source of sources) {
    const existing = byUrl.get(source.normalizedUrl);
    if (existing && existing !== source.sourceDigest) throw new Error("RESEARCH_SOURCE_CONFLICT");
    byUrl.set(source.normalizedUrl, source.sourceDigest);
    if (source.verificationStatus === "unavailable") throw new Error("RESEARCH_SOURCE_UNAVAILABLE");
  }
}

export function createResearchReport(input: Omit<ResearchReport, "sourceDigest" | "evidenceDigest" | "reportDigest" | "researchReceiptId"> & Partial<Pick<ResearchReport, "sourceDigest" | "evidenceDigest" | "reportDigest" | "researchReceiptId">>, sources: readonly ResearchSource[], receiptId: string): ResearchReport {
  if (!input.evidence.length) throw new Error("RESEARCH_EVIDENCE_REQUIRED");
  assertResearchSourcesConsistent(sources);
  const sourceIds = list(input.sourceIds);
  const selected = sources.filter(source => sourceIds.includes(source.sourceId));
  if (selected.length !== sourceIds.length) throw new Error("RESEARCH_SOURCE_NOT_FOUND");
  if (!selected.length || selected.some(source => source.taskId !== input.taskId)) throw new Error("RESEARCH_SOURCE_NOT_FOUND");
  if (input.evidence.some(item => !sourceIds.includes(item.sourceId))) throw new Error("RESEARCH_EVIDENCE_SOURCE_INVALID");
  const evidenceIds = new Set(input.evidence.map(item => item.sourceId));
  if (selected.some(source => !evidenceIds.has(source.sourceId))) throw new Error("RESEARCH_EVIDENCE_MISSING");
  const sourceDigest = input.sourceDigest ?? digest(selected.map(source => [source.sourceId, source.sourceDigest]));
  const evidenceDigest = input.evidenceDigest ?? digest(input.evidence.map(item => [item.evidenceId, item.evidenceDigest]));
  const reportDigest = input.reportDigest ?? digest({ taskId: input.taskId, question: input.question, searchScope: input.searchScope, sourceDigest, evidenceDigest, feasibility: input.feasibility, dependencies: input.dependencies, risks: input.risks, internalExperimentProposals: input.internalExperimentProposals, limitations: input.limitations });
  return { ...input, sourceDigest, evidenceDigest, reportDigest, researchReceiptId: receiptId };
}

export function createResearchReceipt(input: Omit<ResearchReceipt, "receiptDigest"> & Partial<Pick<ResearchReceipt, "receiptDigest">>): ResearchReceipt {
  const receiptDigest = input.receiptDigest ?? digest({ taskId: input.taskId, researchProfessorId: input.researchProfessorId, status: input.status, runSnapshotDigest: input.runSnapshotDigest, promptDigest: input.promptDigest, skillsDigest: input.skillsDigest, permissionDigest: input.permissionDigest, sourceDigest: input.sourceDigest, evidenceDigest: input.evidenceDigest, reportDigest: input.reportDigest ?? null });
  return { ...input, receiptDigest };
}

export function createResearchDelegation(input: Omit<ResearchDelegationReceipt, "id" | "requestDigest" | "createdAt" | "updatedAt"> & Partial<Pick<ResearchDelegationReceipt, "id" | "requestDigest" | "createdAt" | "updatedAt">>): ResearchDelegationReceipt {
  const now = input.createdAt ?? defaultNow();
  const requestDigest = input.requestDigest ?? digest({ taskId: input.taskId, foremanId: input.foremanId, professorId: input.professorId });
  const suppliedId = (input as unknown as { delegationId?: unknown }).delegationId;
  const id = input.id ?? (typeof suppliedId === "string" && suppliedId.trim() ? suppliedId : `research-delegation:${randomUuid()}`);
  return { ...input, id, requestDigest, createdAt: now, updatedAt: input.updatedAt ?? now };
}

export function completeResearchDelegation(delegation: ResearchDelegationReceipt, result: { status: ResearchTaskStatus; resultDigest?: string; researchReceiptId?: string }, now = defaultNow()): ResearchDelegationReceipt {
  return { ...delegation, status: result.status, ...(result.resultDigest ? { resultDigest: result.resultDigest } : {}), ...(result.researchReceiptId ? { researchReceiptId: result.researchReceiptId } : {}), updatedAt: now };
}
