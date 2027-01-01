import { createHash } from "node:crypto";
import { FactoryError } from "./legacy/errors";
import { randomUuid, SystemClock, utcIso, type Clock } from "./legacy/foundation";
import type { PersistedEntity, ProfessorDevelopmentRepository } from "./professor-development-store";
import { resolveHumanLock, type HumanLock, type HumanLockSubjectContext } from "./human-lock";

export type ReleaseCandidateStatus = "draft" | "verified" | "approved" | "publishing" | "published" | "failed" | "unknown" | "blocked" | "rolled_back";
export type PublicationStatus = "queued" | "running" | "published" | "failed" | "unknown" | "reconciled" | "stopped" | "rolled_back";
export type EmergencyActionKind = "stop_unit" | "stop_line" | "pause_publication" | "rollback";

export type QaVerificationEvidence = {
  qaReceiptId: string;
  qaReceiptDigest: string;
  qaStatus: "accepted";
  acceptanceCriteriaDigest: string;
  sourceEnvironmentRevision: string;
  repositoryRevision: Record<string, string>;
  configurationDigest: string;
  permissionScopeDigest: string;
};

export type ProductionCandidate = {
  id: string; projectId: string; sourceEnvironment: "development" | "test"; sourceEnvironmentRevision: string;
  repositoryRevision: Record<string, string>; configurationDigest: string; permissionScopeDigest: string;
  productionUnitDigest: string; productionLineDigest: string; acceptanceCriteriaDigest: string;
  experimentReceiptIds: string[]; testReceiptIds: string[]; qaVerificationReceiptId?: string; qaVerificationDigest?: string;
  status: ReleaseCandidateStatus; candidateDigest: string; immutable: true; createdBy: string; createdAt: string;
  approvedBy?: string; approvedAt?: string; approvalReceiptId?: string; publishedAt?: string; failure?: string; generation: number;
};

export type CandidateApproval = { id: string; candidateId: string; projectId: string; approverId: string; approverRole: "foreman" | "admin"; candidateDigest: string; qaReceiptId: string; qaReceiptDigest: string; permissionScopeDigest: string; approvalDigest: string; createdAt: string };
export type PublicationAttempt = { id: string; candidateId: string; projectId: string; requestId: string; status: PublicationStatus; candidateDigest: string; expectedGeneration: number; leaseToken: string; receiptId?: string; receiptDigest?: string; error?: string; reconcileReceiptId?: string; createdAt: string; updatedAt: string };
export type EmergencyAction = { id: string; projectId: string; action: EmergencyActionKind; targetId: string; targetGeneration: number; leaseToken: string; actorId: string; actorRole: "foreman" | "admin" | "factory_systems"; reason: string; evidenceDigest: string; status: "requested" | "applied" | "failed" | "unknown" | "reconciled"; receiptId?: string; createdAt: string; updatedAt: string };

function fail(code: string, message: string): never { throw new FactoryError(code, message); }
function text(value: unknown, code: string): string { if (typeof value !== "string" || value.length < 1 || value.length > 512) fail(code, "发布流水线字段无效"); return value; }
function digest(value: unknown): string {
  const normalized = JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  return `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
}
function digestField(value: unknown, code: string): string { const result = text(value, code); if (!/^sha256:[a-f0-9]{64}$/i.test(result)) fail(code, "必须是 sha256 摘要"); return result; }
function list(value: unknown, code: string): string[] { if (!Array.isArray(value) || value.length > 256 || value.some(item => typeof item !== "string" || !item.length || item.length > 512)) fail(code, "发布流水线列表无效"); return [...new Set(value as string[])]; }
function revisions(value: unknown): Record<string, string> { if (!value || typeof value !== "object" || Array.isArray(value)) fail("RELEASE_REPOSITORY_REVISION_INVALID", "repository revision 无效"); return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key, "RELEASE_REPOSITORY_REVISION_INVALID"), text(item, "RELEASE_REPOSITORY_REVISION_INVALID")])); }
function candidateIdentity(candidate: Omit<ProductionCandidate, "candidateDigest"> | ProductionCandidate): Record<string, unknown> {
  const { status: _status, candidateDigest: _candidateDigest, approvedBy: _approvedBy, approvedAt: _approvedAt, approvalReceiptId: _approvalReceiptId, publishedAt: _publishedAt, failure: _failure, ...identity } = candidate as ProductionCandidate;
  return identity;
}

export function createProductionCandidate(input: Omit<ProductionCandidate, "candidateDigest" | "status" | "immutable" | "generation"> & Partial<Pick<ProductionCandidate, "status" | "generation">>): ProductionCandidate {
  if (input.sourceEnvironment !== "development" && input.sourceEnvironment !== "test") fail("RELEASE_SOURCE_ENVIRONMENT_INVALID", "candidate 只能来自 development 或 test");
  const candidate: Omit<ProductionCandidate, "candidateDigest"> = {
    id: text(input.id, "RELEASE_CANDIDATE_ID_INVALID"), projectId: text(input.projectId, "RELEASE_PROJECT_ID_INVALID"), sourceEnvironment: input.sourceEnvironment,
    sourceEnvironmentRevision: text(input.sourceEnvironmentRevision, "RELEASE_SOURCE_REVISION_INVALID"), repositoryRevision: revisions(input.repositoryRevision),
    configurationDigest: digestField(input.configurationDigest, "RELEASE_CONFIGURATION_DIGEST_INVALID"), permissionScopeDigest: digestField(input.permissionScopeDigest, "RELEASE_PERMISSION_DIGEST_INVALID"),
    productionUnitDigest: digestField(input.productionUnitDigest, "RELEASE_UNIT_DIGEST_INVALID"), productionLineDigest: digestField(input.productionLineDigest, "RELEASE_LINE_DIGEST_INVALID"), acceptanceCriteriaDigest: digestField(input.acceptanceCriteriaDigest, "RELEASE_ACCEPTANCE_DIGEST_INVALID"),
    experimentReceiptIds: list(input.experimentReceiptIds, "RELEASE_EXPERIMENT_RECEIPTS_INVALID"), testReceiptIds: list(input.testReceiptIds, "RELEASE_TEST_RECEIPTS_INVALID"),
    ...(input.qaVerificationReceiptId ? { qaVerificationReceiptId: text(input.qaVerificationReceiptId, "RELEASE_QA_RECEIPT_INVALID") } : {}), ...(input.qaVerificationDigest ? { qaVerificationDigest: digestField(input.qaVerificationDigest, "RELEASE_QA_DIGEST_INVALID") } : {}),
    status: input.status ?? "draft", immutable: true, createdBy: text(input.createdBy, "RELEASE_CREATOR_INVALID"), createdAt: text(input.createdAt, "RELEASE_CREATED_AT_INVALID"), generation: input.generation ?? 1,
  };
  if (!Number.isSafeInteger(candidate.generation) || candidate.generation < 1) fail("RELEASE_GENERATION_INVALID", "candidate generation 无效");
  if (candidate.status !== "draft" && candidate.status !== "verified") fail("RELEASE_CANDIDATE_STATUS_INVALID", "candidate 初始状态无效");
  if (candidate.qaVerificationReceiptId && !candidate.qaVerificationDigest) fail("RELEASE_QA_DIGEST_REQUIRED", "QA receipt 存在时必须绑定 digest");
  return { ...candidate, candidateDigest: digest(candidateIdentity(candidate)) };
}

export function assertCandidateEvidence(candidate: ProductionCandidate, evidence: QaVerificationEvidence): void {
  if (candidate.immutable !== true) fail("RELEASE_CANDIDATE_NOT_IMMUTABLE", "candidate 必须不可变");
  if (candidate.status !== "draft" && candidate.status !== "verified") fail("RELEASE_CANDIDATE_NOT_VERIFIABLE", "当前 candidate 状态不能验证");
  if (evidence.qaStatus !== "accepted") fail("RELEASE_QA_NOT_ACCEPTED", "QA 未接受 candidate");
  if (!candidate.qaVerificationReceiptId || candidate.qaVerificationReceiptId !== evidence.qaReceiptId || candidate.qaVerificationDigest !== evidence.qaReceiptDigest) fail("RELEASE_QA_RECEIPT_MISMATCH", "QA receipt 与 candidate 不匹配");
  if (candidate.sourceEnvironmentRevision !== evidence.sourceEnvironmentRevision) fail("RELEASE_SOURCE_REVISION_STALE", "源环境 revision 已过期");
  if (candidate.acceptanceCriteriaDigest !== evidence.acceptanceCriteriaDigest) fail("RELEASE_ACCEPTANCE_CRITERIA_STALE", "验收标准已变化");
  if (candidate.configurationDigest !== evidence.configurationDigest) fail("RELEASE_CONFIGURATION_STALE", "配置 digest 已变化");
  if (candidate.permissionScopeDigest !== evidence.permissionScopeDigest) fail("RELEASE_PERMISSION_SCOPE_STALE", "权限范围已变化");
  if (digest(candidate.repositoryRevision) !== digest(evidence.repositoryRevision)) fail("RELEASE_REPOSITORY_REVISION_STALE", "仓库 revision 已变化");
}

export function verifyProductionCandidate(candidate: ProductionCandidate, evidence: QaVerificationEvidence): ProductionCandidate { assertCandidateEvidence(candidate, evidence); return { ...candidate, status: "verified", qaVerificationReceiptId: evidence.qaReceiptId, qaVerificationDigest: evidence.qaReceiptDigest, candidateDigest: candidate.candidateDigest }; }

export function approveProductionCandidate(candidate: ProductionCandidate, approval: { approverId: string; approverRole: string; at: string }, evidence: QaVerificationEvidence): { candidate: ProductionCandidate; approval: CandidateApproval } {
  assertCandidateEvidence(candidate, evidence); if (candidate.status !== "verified") fail("RELEASE_CANDIDATE_NOT_VERIFIED", "只有已验证 candidate 才能审批");
  if (approval.approverRole !== "foreman" && approval.approverRole !== "admin") fail("RELEASE_APPROVAL_FOREMAN_REQUIRED", "生产发布只能由 Foreman 或 admin 审批");
  const approverId = text(approval.approverId, "RELEASE_APPROVER_INVALID"); const createdAt = text(approval.at, "RELEASE_APPROVAL_TIME_INVALID");
  const base = { candidateId: candidate.id, projectId: candidate.projectId, approverId, approverRole: approval.approverRole as "foreman" | "admin", candidateDigest: candidate.candidateDigest, qaReceiptId: evidence.qaReceiptId, qaReceiptDigest: evidence.qaReceiptDigest, permissionScopeDigest: candidate.permissionScopeDigest, createdAt };
  const approvalRecord: CandidateApproval = { id: `approval:${candidate.id}:${approverId}`, ...base, approvalDigest: digest(base) };
  return { candidate: { ...candidate, status: "approved", approvedBy: approverId, approvedAt: createdAt, approvalReceiptId: approvalRecord.id, candidateDigest: candidate.candidateDigest }, approval: approvalRecord };
}

export function transitionPublication(publication: PublicationAttempt, event: { type: "start" | "succeed" | "fail" | "unknown" | "reconcile" | "stop" | "rollback"; receiptId?: string; receiptDigest?: string; error?: string; at?: string }): PublicationAttempt {
  const updatedAt = event.at ?? utcIso();
  if (event.type === "start") { if (publication.status !== "queued") fail("RELEASE_PUBLICATION_TRANSITION_INVALID", "只有 queued publication 可以启动"); return { ...publication, status: "running", updatedAt }; }
  if (event.type === "succeed") { if (publication.status !== "running" || !event.receiptId || !event.receiptDigest) fail("RELEASE_PUBLICATION_RECEIPT_REQUIRED", "成功 publication 必须有 receipt"); return { ...publication, status: "published", receiptId: event.receiptId, receiptDigest: digestField(event.receiptDigest, "RELEASE_PUBLICATION_DIGEST_INVALID"), updatedAt }; }
  if (event.type === "fail") { if (publication.status !== "running") fail("RELEASE_PUBLICATION_TRANSITION_INVALID", "只有 running publication 可以失败"); return { ...publication, status: "failed", error: text(event.error ?? "publication failed", "RELEASE_PUBLICATION_ERROR_INVALID"), updatedAt }; }
  if (event.type === "unknown") { if (publication.status !== "running") fail("RELEASE_PUBLICATION_TRANSITION_INVALID", "只有 running publication 可以进入 unknown"); return { ...publication, status: "unknown", ...(event.error ? { error: text(event.error, "RELEASE_PUBLICATION_ERROR_INVALID") } : {}), updatedAt }; }
  if (event.type === "reconcile") { if (publication.status !== "unknown" || !event.receiptId) fail("RELEASE_PUBLICATION_RECONCILE_REQUIRED", "unknown publication 必须先有 reconcile receipt"); return { ...publication, status: "reconciled", reconcileReceiptId: event.receiptId, ...(event.receiptDigest ? { receiptDigest: digestField(event.receiptDigest, "RELEASE_PUBLICATION_DIGEST_INVALID") } : {}), updatedAt }; }
  if (event.type === "stop") { if (!["queued", "running", "unknown"].includes(publication.status)) fail("RELEASE_PUBLICATION_STOP_INVALID", "当前 publication 不能停止"); return { ...publication, status: "stopped", ...(event.receiptId ? { receiptId: event.receiptId } : {}), updatedAt }; }
  if (publication.status !== "published" || !event.receiptId) fail("RELEASE_ROLLBACK_TARGET_INVALID", "只有已发布 publication 可以回滚且必须有 receipt");
  return { ...publication, status: "rolled_back", receiptId: event.receiptId, ...(event.receiptDigest ? { receiptDigest: digestField(event.receiptDigest, "RELEASE_PUBLICATION_DIGEST_INVALID") } : {}), updatedAt };
}

export function assertEmergencyAction(action: Pick<EmergencyAction, "action" | "actorRole" | "reason" | "targetGeneration" | "leaseToken">): void {
  if (!["foreman", "admin", "factory_systems"].includes(action.actorRole)) fail("RELEASE_EMERGENCY_FORBIDDEN", "紧急操作需要受控角色");
  if (!action.reason || action.reason.length > 2000) fail("RELEASE_EMERGENCY_REASON_INVALID", "必须记录紧急操作原因");
  if (!Number.isSafeInteger(action.targetGeneration) || action.targetGeneration < 1) fail("RELEASE_GENERATION_INVALID", "目标 generation 无效");
  if (!action.leaseToken || action.leaseToken.length > 512) fail("RELEASE_LEASE_REQUIRED", "紧急操作需要 lease token");
  if (!["stop_unit", "stop_line", "pause_publication", "rollback"].includes(action.action)) fail("RELEASE_EMERGENCY_ACTION_INVALID", "未定义的紧急操作");
}

export type ReleasePipelineAdapter = { publish: (candidate: ProductionCandidate, publication: PublicationAttempt) => Promise<{ receiptId: string; receiptDigest: string }>; rollback: (candidate: ProductionCandidate, publication: PublicationAttempt) => Promise<{ receiptId: string; receiptDigest: string }>; emergency?: (action: EmergencyAction) => Promise<{ receiptId: string; receiptDigest: string }> };

export class FactoryReleasePipeline {
  private readonly now: () => string;
  constructor(private readonly repository: ProfessorDevelopmentRepository, private readonly adapter: ReleasePipelineAdapter, clock: Clock | (() => string) = new SystemClock(), private readonly uuid: () => string = randomUuid) {
    this.now = typeof clock === "function" ? clock : () => clock.now().toISOString();
  }
  private entity(id: string, payload: Record<string, unknown>, status: string): PersistedEntity { const at = this.now(); return { id, status, revision: 1, payload, createdAt: at, updatedAt: at }; }
  async saveCandidate(candidate: ProductionCandidate) { await this.repository.saveProductionCandidate(this.entity(candidate.id, candidate as unknown as Record<string, unknown>, candidate.status)); return candidate; }
  async getCandidate(id: string) { const row = await this.repository.get("production_candidates", id); return row?.payload as unknown as ProductionCandidate | undefined; }
  async listCandidates(projectId?: string) {
    const rows = await this.repository.list("production_candidates", projectId ? "project_id=?" : "1=1", projectId ? [projectId] : []);
    return rows.map(row => row.payload as unknown as ProductionCandidate);
  }
  async humanLockResolution(context: HumanLockSubjectContext) {
    const rows = await this.repository.list("human_locks", context.projectId ? "project_id=? OR project_id IS NULL" : "1=1", context.projectId ? [context.projectId] : []);
    return resolveHumanLock(rows.map(row => row.payload as unknown as HumanLock), context, this.now());
  }
  async humanLockApproved(lockId: string, subjectId: string, subjectRevision: number): Promise<boolean> {
    const rows = await this.repository.list("human_lock_receipts", "lock_id=? AND subject_id=?", [lockId, subjectId]);
    return rows.some(row => String(row.payload.decision ?? "") === "human_approved" && Number(row.payload.subjectRevision ?? row.payload.subject_revision ?? 0) === subjectRevision && String(row.payload.principalKind ?? row.payload.principal_kind ?? "") === "human");
  }
  async getPublication(id: string) {
    const row = await this.repository.get("production_publications_pipeline", id);
    return row?.payload as unknown as PublicationAttempt | undefined;
  }
  async saveApproval(approval: CandidateApproval) { await this.repository.saveCandidateApproval(this.entity(approval.id, approval as unknown as Record<string, unknown>, "approved")); return approval; }
  async create(candidate: ProductionCandidate) { if (await this.getCandidate(candidate.id)) fail("RELEASE_CANDIDATE_EXISTS", "candidate 已存在"); return this.saveCandidate(candidate); }
  async verify(candidateId: string, evidence: QaVerificationEvidence) { const current = await this.getCandidate(candidateId); if (!current) fail("RELEASE_CANDIDATE_NOT_FOUND", "candidate 不存在"); return this.saveCandidate(verifyProductionCandidate(current, evidence)); }
  async approve(candidateId: string, approval: { approverId: string; approverRole: string; at: string }, evidence: QaVerificationEvidence) { const current = await this.getCandidate(candidateId); if (!current) fail("RELEASE_CANDIDATE_NOT_FOUND", "candidate 不存在"); const result = approveProductionCandidate(current, approval, evidence); await this.saveCandidate(result.candidate); await this.saveApproval(result.approval); return result; }
  private async persistApprovalAndRunning(candidate: ProductionCandidate, approval: CandidateApproval, publication: PublicationAttempt): Promise<void> {
    const writeAsync = async (repository: ProfessorDevelopmentRepository) => {
      await repository.saveProductionCandidate(this.entity(candidate.id, candidate as unknown as Record<string, unknown>, candidate.status));
      await repository.saveCandidateApproval(this.entity(approval.id, approval as unknown as Record<string, unknown>, "approved"));
      await repository.saveProductionPublication(this.entity(publication.id, publication as unknown as Record<string, unknown>, publication.status));
    };
    const transactional = this.repository as ProfessorDevelopmentRepository & {
      transaction?: (work: (repository: ProfessorDevelopmentRepository) => Promise<void>) => Promise<void>;
      transactionSync?: (work: (repository: ProfessorDevelopmentRepository) => void) => void;
    };
    if (typeof transactional.transaction === "function") {
      try {
        await transactional.transaction(writeAsync);
        return;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "PROFESSOR_DEVELOPMENT_SYNC_TRANSACTION_REQUIRED") throw error;
      }
    }
    if (typeof transactional.transactionSync === "function") {
      transactional.transactionSync(repository => {
        repository.saveImmediate("production_candidates", this.entity(candidate.id, candidate as unknown as Record<string, unknown>, candidate.status), { project_id: candidate.projectId });
        repository.saveImmediate("candidate_approvals", this.entity(approval.id, approval as unknown as Record<string, unknown>, "approved"), { candidate_id: approval.candidateId, project_id: approval.projectId });
        repository.saveImmediate("production_publications_pipeline", this.entity(publication.id, publication as unknown as Record<string, unknown>, publication.status), { candidate_id: publication.candidateId, project_id: publication.projectId });
      });
      return;
    }
    // Compatibility for lightweight repository fakes and legacy adapters. Real
    // sync/async repositories take one of the atomic branches above.
    await writeAsync(this.repository);
  }
  private async executePublication(candidate: ProductionCandidate, running: PublicationAttempt): Promise<PublicationAttempt> {
    try {
      const result = await this.adapter.publish(candidate, running);
      const done = transitionPublication(running, { type: "succeed", ...result, at: this.now() });
      await this.repository.saveProductionPublication(this.entity(running.id, done as unknown as Record<string, unknown>, done.status));
      await this.saveCandidate({ ...candidate, status: "published", publishedAt: done.updatedAt });
      return done;
    } catch (error) {
      const unknown = transitionPublication(running, { type: "unknown", error: error instanceof Error ? error.message : "publication effect unknown", at: this.now() });
      await this.repository.saveProductionPublication(this.entity(running.id, unknown as unknown as Record<string, unknown>, unknown.status));
      return unknown;
    }
  }
  /** The normal release path calls this after a Foreman approval receipt. It keeps approval and publication in one durable command boundary. */
  async approveAndPublish(candidateId: string, approval: { approverId: string; approverRole: string; at: string }, evidence: QaVerificationEvidence, requestId: string, leaseToken: string) {
    const current = await this.getCandidate(candidateId); if (!current) fail("RELEASE_CANDIDATE_NOT_FOUND", "candidate 不存在");
    const approved = approveProductionCandidate(current, approval, evidence);
    const id = `publication:${text(requestId, "RELEASE_REQUEST_ID_INVALID")}`;
    const existing = await this.repository.get("production_publications_pipeline", id);
    if (existing) {
      const publication = existing.payload as unknown as PublicationAttempt;
      if (publication.candidateId !== candidateId || publication.candidateDigest !== approved.candidate.candidateDigest) fail("RELEASE_REQUEST_REUSED", "requestId 已绑定其他 candidate");
      return { ...approved, publication };
    }
    const queued: PublicationAttempt = { id, candidateId, projectId: approved.candidate.projectId, requestId, status: "queued", candidateDigest: approved.candidate.candidateDigest, expectedGeneration: approved.candidate.generation, leaseToken: text(leaseToken, "RELEASE_LEASE_REQUIRED"), createdAt: this.now(), updatedAt: this.now() };
    const running = transitionPublication(queued, { type: "start", at: this.now() });
    await this.persistApprovalAndRunning(approved.candidate, approved.approval, running);
    const publication = await this.executePublication(approved.candidate, running);
    return { ...approved, publication };
  }
  async publish(candidateId: string, requestId: string, leaseToken: string): Promise<PublicationAttempt> {
    const candidate = await this.getCandidate(candidateId); if (!candidate) fail("RELEASE_CANDIDATE_NOT_FOUND", "candidate 不存在"); if (candidate.status !== "approved") fail("RELEASE_APPROVAL_REQUIRED", "未审批 candidate 不得发布");
    const id = `publication:${text(requestId, "RELEASE_REQUEST_ID_INVALID")}`; const existing = await this.repository.get("production_publications_pipeline", id);
    if (existing) {
      const replay = existing.payload as unknown as PublicationAttempt;
      if (replay.candidateId !== candidate.id || replay.candidateDigest !== candidate.candidateDigest) fail("RELEASE_REQUEST_REUSED", "requestId 已绑定其他 candidate");
      return replay;
    }
    const queued: PublicationAttempt = { id, candidateId, projectId: candidate.projectId, requestId, status: "queued", candidateDigest: candidate.candidateDigest, expectedGeneration: candidate.generation, leaseToken: text(leaseToken, "RELEASE_LEASE_REQUIRED"), createdAt: this.now(), updatedAt: this.now() };
    const running = transitionPublication(queued, { type: "start", at: this.now() }); await this.repository.saveProductionPublication(this.entity(id, running as unknown as Record<string, unknown>, running.status));
    return this.executePublication(candidate, running);
  }
  async reconcile(publicationId: string, receiptId: string, receiptDigest?: string) { const row = await this.repository.get("production_publications_pipeline", publicationId); if (!row) fail("RELEASE_PUBLICATION_NOT_FOUND", "publication 不存在"); const next = transitionPublication(row.payload as unknown as PublicationAttempt, { type: "reconcile", receiptId, ...(receiptDigest ? { receiptDigest } : {}) }); await this.repository.saveProductionPublication(this.entity(next.id, next as unknown as Record<string, unknown>, next.status)); return next; }
  async emergency(action: EmergencyAction) { assertEmergencyAction(action); await this.repository.saveEmergencyAction(this.entity(action.id, action as unknown as Record<string, unknown>, action.status)); if (!this.adapter.emergency) return action; try { const result = await this.adapter.emergency(action); const done = { ...action, status: "applied" as const, receiptId: result.receiptId, updatedAt: this.now() }; await this.repository.saveEmergencyAction(this.entity(done.id, done as unknown as Record<string, unknown>, done.status)); return done; } catch { const unknown = { ...action, status: "unknown" as const, updatedAt: this.now() }; await this.repository.saveEmergencyAction(this.entity(unknown.id, unknown as unknown as Record<string, unknown>, unknown.status)); return unknown; } }
}
