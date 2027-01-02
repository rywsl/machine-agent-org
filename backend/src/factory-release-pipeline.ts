import { createHash } from "node:crypto";
import { FactoryError } from "./legacy/errors";
import { canonicalBytes, digestBytes, randomUuid, SystemClock, utcIso, type Clock } from "./legacy/foundation";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import { resolveStoredHumanLock } from "./human-lock-context";
import { assertQaAcceptanceCurrent } from "./qa-professor-evidence";
import { qaAcceptanceReceipt } from "./qa-professor";
import { commitRelease, type ReleaseWrite } from "./factory-release-pipeline-store";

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
  performance?: {
    proposalId: string; proposalDigest: string; capabilityId: string; implementationId: string;
    revision: number; machineId: string; artifactDigest: string;
  };
  workItemId?: string; workItemRevision?: number; factoryCandidateId?: string; factoryCandidateDigest?: string;
  id: string; projectId: string; sourceEnvironment: "development" | "test"; sourceEnvironmentRevision: string;
  repositoryRevision: Record<string, string>; configurationDigest: string; permissionScopeDigest: string;
  productionUnitDigest: string; productionLineDigest: string; acceptanceCriteriaDigest: string;
  experimentReceiptIds: string[]; testReceiptIds: string[]; qaVerificationReceiptId?: string; qaVerificationDigest?: string;
  status: ReleaseCandidateStatus; candidateDigest: string; immutable: true; createdBy: string; createdAt: string;
  approvedBy?: string; approvedAt?: string; approvalReceiptId?: string; publishedAt?: string; failure?: string; generation: number;
};

export type CandidateApproval = { id: string; candidateId: string; projectId: string; approverId: string; approverRole: "foreman" | "admin"; candidateDigest: string; qaReceiptId: string; qaReceiptDigest: string; permissionScopeDigest: string; approvalDigest: string; createdAt: string };
export type PublicationAttempt = { id: string; candidateId: string; projectId: string; requestId: string; status: PublicationStatus; candidateDigest: string; expectedGeneration: number; leaseToken: string; previousPublicationId?: string; receiptId?: string; receiptDigest?: string; error?: string; reconcileReceiptId?: string; createdAt: string; updatedAt: string;
  humanApprovalReceiptIds?: string[]; humanLockSnapshotDigest?: string; rollbackReceiptId?: string;
  performanceEvidenceDigest?: string;
};
export type EmergencyAction = { id: string; projectId: string; action: EmergencyActionKind; targetId: string; targetGeneration: number; leaseToken: string; actorId: string; actorRole: "foreman" | "admin" | "factory_systems"; reason: string; evidenceDigest: string; status: "requested" | "applied" | "failed" | "unknown" | "reconciled"; receiptId?: string; receiptDigest?: string; createdAt: string; updatedAt: string };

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
  const perf = input.performance;
  const invalid = "RELEASE_PERFORMANCE_BINDING_INVALID";
  if (perf !== undefined && (!perf || !Number.isSafeInteger(perf.revision) || perf.revision < 1)) fail(invalid, "性能实现版本无效");
  const candidate: Omit<ProductionCandidate, "candidateDigest"> = {
    ...(perf ? { performance: {
      proposalId: text(perf.proposalId, invalid), proposalDigest: digestField(perf.proposalDigest, invalid),
      capabilityId: text(perf.capabilityId, invalid), implementationId: text(perf.implementationId, invalid),
      revision: perf.revision, machineId: text(perf.machineId, invalid), artifactDigest: digestField(perf.artifactDigest, invalid),
    } } : {}),
    ...(input.workItemId !== undefined ? { workItemId: text(input.workItemId, "RELEASE_WORK_ITEM_REQUIRED"), workItemRevision: input.workItemRevision } : {}),
    ...(input.factoryCandidateId !== undefined ? { factoryCandidateId: text(input.factoryCandidateId, "RELEASE_FACTORY_CANDIDATE_REQUIRED"), factoryCandidateDigest: digestField(input.factoryCandidateDigest, "RELEASE_FACTORY_DIGEST_INVALID") } : {}),
    id: text(input.id, "RELEASE_CANDIDATE_ID_INVALID"), projectId: text(input.projectId, "RELEASE_PROJECT_ID_INVALID"), sourceEnvironment: input.sourceEnvironment,
    sourceEnvironmentRevision: text(input.sourceEnvironmentRevision, "RELEASE_SOURCE_REVISION_INVALID"), repositoryRevision: revisions(input.repositoryRevision),
    configurationDigest: digestField(input.configurationDigest, "RELEASE_CONFIGURATION_DIGEST_INVALID"), permissionScopeDigest: digestField(input.permissionScopeDigest, "RELEASE_PERMISSION_DIGEST_INVALID"),
    productionUnitDigest: digestField(input.productionUnitDigest, "RELEASE_UNIT_DIGEST_INVALID"), productionLineDigest: digestField(input.productionLineDigest, "RELEASE_LINE_DIGEST_INVALID"), acceptanceCriteriaDigest: digestField(input.acceptanceCriteriaDigest, "RELEASE_ACCEPTANCE_DIGEST_INVALID"),
    experimentReceiptIds: list(input.experimentReceiptIds, "RELEASE_EXPERIMENT_RECEIPTS_INVALID"), testReceiptIds: list(input.testReceiptIds, "RELEASE_TEST_RECEIPTS_INVALID"),
    ...(input.qaVerificationReceiptId ? { qaVerificationReceiptId: text(input.qaVerificationReceiptId, "RELEASE_QA_RECEIPT_INVALID") } : {}), ...(input.qaVerificationDigest ? { qaVerificationDigest: digestField(input.qaVerificationDigest, "RELEASE_QA_DIGEST_INVALID") } : {}),
    status: input.status ?? "draft", immutable: true, createdBy: text(input.createdBy, "RELEASE_CREATOR_INVALID"), createdAt: text(input.createdAt, "RELEASE_CREATED_AT_INVALID"), generation: input.generation ?? 1,
  };
  if (!candidate.experimentReceiptIds.length || !candidate.testReceiptIds.length) fail("RELEASE_TEST_EVIDENCE_REQUIRED", "缺少实验或测试回执");
  if (candidate.workItemId && (!Number.isSafeInteger(candidate.workItemRevision) || Number(candidate.workItemRevision) < 1)) fail("RELEASE_WORK_ITEM_REVISION_REQUIRED", "缺少工作项版本");
  if (!Number.isSafeInteger(candidate.generation) || candidate.generation < 1) fail("RELEASE_GENERATION_INVALID", "candidate generation 无效");
  if (candidate.status !== "draft" && candidate.status !== "verified") fail("RELEASE_CANDIDATE_STATUS_INVALID", "candidate 初始状态无效");
  if (candidate.qaVerificationReceiptId && !candidate.qaVerificationDigest) fail("RELEASE_QA_DIGEST_REQUIRED", "QA receipt 存在时必须绑定 digest");
  return { ...candidate, candidateDigest: digest(candidateIdentity(candidate)) };
}

export function assertCandidateEvidence(candidate: ProductionCandidate, evidence: QaVerificationEvidence): void {
  if (candidate.candidateDigest !== digest(candidateIdentity(candidate))) fail("RELEASE_CANDIDATE_DIGEST_MISMATCH", "候选内容已改变");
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
  if (!["published", "reconciled"].includes(publication.status) || !event.receiptId) fail("RELEASE_ROLLBACK_TARGET_INVALID", "只有已发布 publication 可以回滚且必须有 receipt");
  return { ...publication, status: "rolled_back", receiptId: event.receiptId, ...(event.receiptDigest ? { receiptDigest: digestField(event.receiptDigest, "RELEASE_PUBLICATION_DIGEST_INVALID") } : {}), updatedAt };
}

export function assertEmergencyAction(action: Pick<EmergencyAction, "action" | "actorRole" | "reason" | "targetGeneration" | "leaseToken">): void {
  if (!["foreman", "admin", "factory_systems"].includes(action.actorRole)) fail("RELEASE_EMERGENCY_FORBIDDEN", "紧急操作需要受控角色");
  if (typeof action.reason !== "string" || !action.reason.trim() || action.reason.length > 2000) fail("RELEASE_EMERGENCY_REASON_INVALID", "必须记录紧急操作原因");
  if (!Number.isSafeInteger(action.targetGeneration) || action.targetGeneration < 1) fail("RELEASE_GENERATION_INVALID", "目标 generation 无效");
  if (typeof action.leaseToken !== "string" || !action.leaseToken || action.leaseToken.length > 512) fail("RELEASE_LEASE_REQUIRED", "紧急操作需要 lease token");
  if (!["stop_unit", "stop_line", "pause_publication", "rollback"].includes(action.action)) fail("RELEASE_EMERGENCY_ACTION_INVALID", "未定义的紧急操作");
}

type Receipt = { receiptId: string; receiptDigest: string };
type ApprovalInput = { approverId: string; approverRole: string; at: string };
type ReleaseHead = {
  id: string; projectId: string; generation: number; status: "active" | "paused";
  activePublicationId?: string; pendingId?: string;
};
export type ReleaseEvidence = QaVerificationEvidence & {
  candidateDigest: string;
  experimentReceiptIds: string[];
  testReceiptIds: string[];
  workItemId?: string;
  factoryCandidateId?: string;
  unresolvedBlockers: number;
  unknownEffects: number;
};
export type ReleasePipelineAdapter = {
  /** The host must re-read current QA, source and test state independently of HTTP input. */
  resolveEvidence?: (candidate: ProductionCandidate) => Promise<ReleaseEvidence>;
  authorizeLease?: (fence: { projectId: string; targetId: string; generation: number; leaseToken: string; action: "publish" | "reconcile" | EmergencyActionKind }) => Promise<boolean>;
  publish: (candidate: ProductionCandidate, publication: PublicationAttempt) => Promise<Receipt>;
  reconcile?: (candidate: ProductionCandidate, attempt: PublicationAttempt) => Promise<Receipt & {
    requestId: string; candidateDigest: string; generation: number; outcome: "published" | "failed" | "unknown";
  }>;
  rollback: (previous: ProductionCandidate, current: PublicationAttempt, action: EmergencyAction) => Promise<Receipt>;
  emergency?: (action: EmergencyAction) => Promise<Receipt>;
  reconcileEmergency?: (action: EmergencyAction, target?: ProductionCandidate) => Promise<Receipt & {
    requestId: string; generation: number; outcome: "applied" | "failed" | "unknown";
  }>;
};

function assertIntegrity(candidate: ProductionCandidate) {
  if (candidate.immutable !== true || digest(candidateIdentity(candidate)) !== candidate.candidateDigest)
    fail("RELEASE_CANDIDATE_DIGEST_MISMATCH", "候选内容已改变");
}

function validReceipt(result: Receipt): Receipt {
  return { receiptId: text(result.receiptId, "RELEASE_RECEIPT_REQUIRED"), receiptDigest: digestField(result.receiptDigest, "RELEASE_RECEIPT_INVALID") };
}

export class FactoryReleasePipeline {
  private readonly now: () => string;
  constructor(private readonly repository: ProfessorDevelopmentRepository, private readonly adapter: ReleasePipelineAdapter, clock: Clock | (() => string) = new SystemClock(), private readonly uuid: () => string = randomUuid) {
    this.now = typeof clock === "function" ? clock : () => clock.now().toISOString();
  }

  async getCandidate(id: string) {
    return (await this.repository.get("production_candidates", id))?.payload as ProductionCandidate | undefined;
  }

  private async requireCandidate(id: string) {
    const candidate = await this.getCandidate(id);
    if (!candidate || candidate.id !== id) fail("RELEASE_CANDIDATE_NOT_FOUND", "candidate 不存在");
    assertIntegrity(candidate);
    return candidate;
  }

  async listCandidates(projectId?: string) {
    const rows = await this.repository.list("production_candidates", projectId ? "project_id=?" : "1=1", projectId ? [projectId] : []);
    return rows.map(row => row.payload as ProductionCandidate);
  }

  async getPublication(id: string) {
    return (await this.repository.get("production_publications_pipeline", id))?.payload as PublicationAttempt | undefined;
  }

  private audit(projectId: string, actorId: string, action: string, target: string, receiptId: string, data: unknown): ReleaseWrite {
    return { table: "professor_audit_events", value: {
      id: `release-audit:${digest([projectId, action, target, receiptId])}`, projectId, actorId, action, target, receiptId, digest: digest(data), createdAt: this.now(),
    } };
  }

  private async getHead(projectId: string) {
    const id = `release-head:${projectId}`;
    const prior = (await this.repository.get("factory_emergency_states", id))?.payload as ReleaseHead | undefined;
    if (prior && (prior.projectId !== projectId || prior.id !== id)) fail("RELEASE_HEAD_MISMATCH", "发布项目不匹配");
    const value: ReleaseHead = { ...(prior ?? { id, projectId, targetId: projectId, targetKind: "publication", status: "active" as const }), generation: (prior?.generation ?? 0) + 1 };
    return { table: "factory_emergency_states" as const, value, previous: prior };
  }

  private static async assertLocks(candidate: ProductionCandidate, repository: ProfessorDevelopmentRepository, at: string):
    Promise<Pick<PublicationAttempt, "humanLockSnapshotDigest" | "humanApprovalReceiptIds" | "performanceEvidenceDigest">> {
    if (typeof repository.list !== "function") return {}; // Legacy in-memory repository only.
    const { projectId } = candidate;
    const subjects = [{ subjectType: "release_candidate", subjectId: candidate.id, subjectRevision: candidate.generation }];
    let performanceEvidenceDigest: string | undefined;
    if (candidate.performance) {
      const { assertPerformanceCandidate } = await import("./performance-release");
      const evidence = await assertPerformanceCandidate(repository, candidate, at);
      performanceEvidenceDigest = evidence.digest;
      subjects.push({ subjectType: "other", subjectId: candidate.performance.proposalId, subjectRevision: evidence.proposalRevision });
    }
    if (candidate.factoryCandidateId) {
      const factory = await repository.get("factory_production_candidates", candidate.factoryCandidateId);
      if (!factory || factory.payload.projectId !== projectId || factory.payload.candidateDigest !== candidate.factoryCandidateDigest)
        fail("RELEASE_FACTORY_CANDIDATE_STALE", "工厂候选不匹配");
      const { line, units, repositoryRevisions, sourceEnvironmentRevision, configurationDigest, evidence } = factory.payload;
      if (candidate.sourceEnvironmentRevision !== sourceEnvironmentRevision || candidate.configurationDigest !== configurationDigest ||
          digest(repositoryRevisions) !== digest(candidate.repositoryRevision) || !Array.isArray(units) || !Array.isArray(evidence) ||
          candidate.productionUnitDigest !== digestBytes(canonicalBytes(units)) || candidate.productionLineDigest !== (line as { digest?: string })?.digest ||
          candidate.experimentReceiptIds.some(id => !evidence.some(item => item.id === id && item.status === "passed")))
        fail("RELEASE_FACTORY_CANDIDATE_STALE", "工厂证据与发布候选不匹配");
      const { assertFactoryBasisCurrent } = await import("./factory-systems-professor-delegation");
      await assertFactoryBasisCurrent(repository, projectId, factory.payload);
      subjects.push({ subjectType: "factory_candidate", subjectId: factory.id, subjectRevision: factory.revision ?? 1 });
    }
    if (candidate.workItemId) {
      const item = await repository.get("development_work_items", candidate.workItemId);
      if (!item || item.payload.projectId !== projectId || item.revision !== candidate.workItemRevision)
        fail("RELEASE_WORK_ITEM_STALE", "关联工作项版本已过期");
      subjects.push({ subjectType: String(item.payload.type), subjectId: item.id, subjectRevision: candidate.workItemRevision! });
    }
    const snapshots = [];
    const humanApprovalReceiptIds: string[] = [];
    for (const subject of subjects) {
      const lock = await resolveStoredHumanLock(repository, { projectId, ...subject }, at);
      if (lock.locked && !lock.approved) fail("HUMAN_LOCK_FINAL_DECISION_REQUIRED", "等待人类批准");
      snapshots.push({ ...subject, snapshotDigest: lock.snapshotDigest, approvalReceiptId: lock.approvalReceiptId });
      if (lock.approvalReceiptId) humanApprovalReceiptIds.push(lock.approvalReceiptId);
      if ((await repository.list("human_review_blockers", "project_id=? AND subject_id=? AND subject_type=? AND state=?", [projectId, subject.subjectId, subject.subjectType, "pending"])).length)
        fail("RELEASE_REVIEW_BLOCKED", "仍有人工评审阻塞");
    }
    return { humanApprovalReceiptIds, humanLockSnapshotDigest: digest(snapshots), ...(performanceEvidenceDigest ? { performanceEvidenceDigest } : {}) };
  }

  private async evidence(candidate: ProductionCandidate, trusted?: QaVerificationEvidence) {
    if (!this.adapter.resolveEvidence) {
      // Only an in-process caller may provide previously validated QA evidence.
      if (!trusted || candidate.performance) fail("RELEASE_EVIDENCE_RESOLVER_REQUIRED", "发布需要主机验证证据");
      return trusted;
    }
    const live = await this.adapter.resolveEvidence(structuredClone(candidate));
    if (live.candidateDigest !== candidate.candidateDigest || live.workItemId !== candidate.workItemId || live.factoryCandidateId !== candidate.factoryCandidateId ||
        digest(live.experimentReceiptIds) !== digest(candidate.experimentReceiptIds) || digest(live.testReceiptIds) !== digest(candidate.testReceiptIds))
      fail("RELEASE_EVIDENCE_MISMATCH", "实验、测试回执或候选不匹配");
    if (live.unknownEffects !== 0 || live.unresolvedBlockers !== 0) fail("RELEASE_EFFECT_BLOCKED", "存在阻塞或未确认的效果");
    await FactoryReleasePipeline.assertStoredQa(this.repository, candidate, live);
    return live;
  }

  private static async assertStoredQa(repository: ProfessorDevelopmentRepository, candidate: ProductionCandidate, live: Pick<QaVerificationEvidence, "qaReceiptId" | "qaReceiptDigest">) {
    const qa = await repository.get("qa_verification_receipts", live.qaReceiptId);
    if (!qa && live.qaReceiptId.startsWith("qa-verification:")) fail("RELEASE_QA_RECEIPT_MISMATCH", "独立 QA 回执缺失");
    if (qa) {
      const accepted = await assertQaAcceptanceCurrent(repository, String(qa.payload.acceptanceId ?? ""));
      if (qa.id !== qaAcceptanceReceipt(accepted).id || qa.payload.projectId !== candidate.projectId ||
          qa.payload.status !== "accepted" || accepted.status !== "accepted" || accepted.resultDigest !== live.qaReceiptDigest ||
          qa.payload.receiptDigest !== live.qaReceiptDigest || accepted.taskId !== candidate.workItemId ||
          accepted.currentAcceptanceCriteriaDigest !== candidate.acceptanceCriteriaDigest ||
          !candidate.testReceiptIds.includes(String(accepted.testRunReceiptId)) || !Object.values(candidate.repositoryRevision).includes(accepted.currentHeadCommit))
        fail("RELEASE_QA_RECEIPT_MISMATCH", "独立 QA 结论与候选不匹配");
    }
  }

  private async assertLease(projectId: string, targetId: string, generation: number, leaseToken: string, action: "publish" | "reconcile" | EmergencyActionKind) {
    text(leaseToken, "RELEASE_LEASE_REQUIRED");
    if (await this.adapter.authorizeLease?.({ projectId, targetId, generation, leaseToken, action }) !== true)
      fail("RELEASE_LEASE_CONFLICT", "目标、代次或租约已失效");
  }

  async create(candidate: ProductionCandidate) {
    assertIntegrity(candidate);
    if (await this.getCandidate(candidate.id)) fail("RELEASE_CANDIDATE_EXISTS", "candidate 已存在");
    if (candidate.status !== "draft") fail("RELEASE_CANDIDATE_STATUS_INVALID", "新候选必须为草稿");
    await commitRelease(this.repository, [{ table: "production_candidates", value: candidate }], this.now());
    return candidate;
  }

  async verify(candidateId: string, trusted?: QaVerificationEvidence) {
    const current = await this.requireCandidate(candidateId);
    const verified = verifyProductionCandidate(current, await this.evidence(current, trusted));
    if (current.status !== "verified") await commitRelease(this.repository, [{ table: "production_candidates", previous: current, value: verified }], this.now());
    return verified;
  }

  private static async requireApproval(candidate: ProductionCandidate, repository: ProfessorDevelopmentRepository) {
    const row = await repository.get("candidate_approvals", candidate.approvalReceiptId ?? "");
    if (!row) fail("RELEASE_APPROVAL_REQUIRED", "审批回执缺失");
    const { id, approvalDigest, ...body } = row.payload as CandidateApproval;
    if (digest(body) !== approvalDigest || id !== row.id || body.candidateId !== candidate.id || body.projectId !== candidate.projectId ||
        body.candidateDigest !== candidate.candidateDigest || body.approverId !== candidate.approvedBy ||
        body.qaReceiptId !== candidate.qaVerificationReceiptId || body.qaReceiptDigest !== candidate.qaVerificationDigest ||
        body.permissionScopeDigest !== candidate.permissionScopeDigest || !["foreman", "admin"].includes(body.approverRole))
      fail("RELEASE_APPROVAL_STALE", "审批回执与候选不匹配");
    return row.payload as CandidateApproval;
  }

  /** Read-only attestation shared by the production selector and rollback. */
  static async assertPublished(repository: ProfessorDevelopmentRepository, projectId: string, publicationId: string, at: string) {
    const publication = (await repository.get("production_publications_pipeline", publicationId))?.payload as PublicationAttempt | undefined;
    if (!publication || publication.projectId !== projectId || publication.id !== publicationId ||
        !["published", "reconciled"].includes(publication.status) || !publication.receiptDigest ||
        !(publication.status === "published" ? publication.receiptId : publication.reconcileReceiptId))
      fail("RELEASE_PUBLICATION_REQUIRED", "需要已确认发布的回执");
    const candidate = (await repository.get("production_candidates", publication.candidateId))?.payload as ProductionCandidate | undefined;
    if (!candidate || candidate.projectId !== projectId || candidate.id !== publication.candidateId || candidate.status !== "published" ||
        candidate.generation !== publication.expectedGeneration || candidate.candidateDigest !== publication.candidateDigest)
      fail("RELEASE_CANDIDATE_STALE", "发布候选已失效");
    assertIntegrity(candidate);
    const approval = await this.requireApproval(candidate, repository);
    await this.assertStoredQa(repository, candidate, approval);
    const locks = await this.assertLocks(candidate, repository, at);
    if (locks.humanLockSnapshotDigest !== publication.humanLockSnapshotDigest || locks.performanceEvidenceDigest !== publication.performanceEvidenceDigest)
      fail("RELEASE_EVIDENCE_STALE", "发布后证据或人工批准已变更");
    return { publication, candidate, approval };
  }

  private approvalWrites(previous: ProductionCandidate, candidate: ProductionCandidate, approval: CandidateApproval): ReleaseWrite[] {
    return [
      { table: "production_candidates", previous, value: candidate },
      { table: "candidate_approvals", value: approval },
      this.audit(candidate.projectId, approval.approverId, "release.approved", candidate.id, approval.id, approval),
    ];
  }

  async approve(candidateId: string, input: ApprovalInput, trusted?: QaVerificationEvidence) {
    const current = await this.requireCandidate(candidateId);
    const result = approveProductionCandidate(current, input, await this.evidence(current, trusted));

    await commitRelease(this.repository, this.approvalWrites(current, result.candidate, result.approval), this.now(), async tx => { await FactoryReleasePipeline.assertLocks(current, tx, this.now()); });
    return result;
  }


  async approveAndPublish(candidateId: string, input: ApprovalInput, trusted: QaVerificationEvidence | undefined, requestId: string, leaseToken: string) {
    return this.startPublication(candidateId, requestId, leaseToken, input, trusted);
  }

  async publish(candidateId: string, requestId: string, leaseToken: string) {
    return (await this.startPublication(candidateId, requestId, leaseToken)).publication;
  }

  private async startPublication(candidateId: string, requestId: string, leaseToken: string, input?: ApprovalInput, trusted?: QaVerificationEvidence) {
    const current = await this.requireCandidate(candidateId);
    const id = `publication:${text(requestId, "RELEASE_REQUEST_ID_REQUIRED")}`;
    text(leaseToken, "RELEASE_LEASE_REQUIRED");
    const prior = await this.getPublication(id);
    if (prior) {
      if (prior.candidateId !== candidateId || prior.candidateDigest !== current.candidateDigest || prior.projectId !== current.projectId ||
          prior.leaseToken !== leaseToken || prior.expectedGeneration !== current.generation)
        fail("RELEASE_REQUEST_CONFLICT", "请求已用于其他发布");
      const approval = await FactoryReleasePipeline.requireApproval(current, this.repository);
      if (input && (approval.approverId !== input.approverId || approval.approverRole !== input.approverRole))
        fail("RELEASE_REQUEST_CONFLICT", "审批人已变更");
      return { candidate: current, approval, publication: prior };
    }
    const head = await this.getHead(current.projectId);
    if (head.value.pendingId) fail("RELEASE_RECONCILE_REQUIRED", "先对账未确认的发布");
    if (head.value.status === "paused") fail("RELEASE_PUBLICATION_PAUSED", "自动发布已暂停");
    if (!input && current.status !== "approved") fail("RELEASE_APPROVAL_REQUIRED", "需要有效审批");
    if (!trusted || this.adapter.resolveEvidence || this.adapter.authorizeLease)
      await this.assertLease(current.projectId, current.id, current.generation, leaseToken, "publish");
    const live = await this.evidence(current, trusted);
    const { candidate, approval } = input ? approveProductionCandidate(current, input, live)
      : { candidate: current, approval: await FactoryReleasePipeline.requireApproval(current, this.repository) };
    if (!input) assertCandidateEvidence({ ...current, status: "verified" }, live);

    const at = this.now();
    const running: PublicationAttempt = {
      id, candidateId, projectId: candidate.projectId, requestId, status: "running", candidateDigest: candidate.candidateDigest,
      expectedGeneration: candidate.generation, leaseToken, createdAt: at, updatedAt: at,
      ...await FactoryReleasePipeline.assertLocks(candidate, this.repository, at),
      ...(head.value.activePublicationId ? { previousPublicationId: head.value.activePublicationId } : {}),
    };
    head.value.pendingId = id;
    await commitRelease(this.repository, [
      head, ...(input ? this.approvalWrites(current, candidate, approval) : []),
      { table: "production_publications_pipeline", value: running },
      this.audit(candidate.projectId, approval.approverId, "release.running", candidate.id, id, running),
    ], at, async tx => {
      const locks = await FactoryReleasePipeline.assertLocks(candidate, tx, this.now());
      if (locks.humanLockSnapshotDigest !== running.humanLockSnapshotDigest || locks.performanceEvidenceDigest !== running.performanceEvidenceDigest)
        fail("RELEASE_LOCK_SNAPSHOT_STALE", "人类审批已变更");
      await FactoryReleasePipeline.assertStoredQa(tx, candidate, live);
      if (typeof tx.list === "function" && (await tx.list("production_publications_pipeline",
        "project_id=? AND status IN ('running','unknown')", [candidate.projectId])).length)
        fail("RELEASE_RECONCILE_REQUIRED", "旧发布仍待对账");
    });

    let receipt: Receipt;
    try {
      receipt = validReceipt(await this.adapter.publish(structuredClone(candidate), structuredClone(running)));
    } catch {
      const unknown = transitionPublication(running, { type: "unknown", error: "RELEASE_EFFECT_UNKNOWN", at: this.now() });
      await commitRelease(this.repository, [
        { table: "production_publications_pipeline", previous: running, value: unknown },
        this.audit(candidate.projectId, approval.approverId, "release.unknown", candidate.id, id, unknown),
      ], this.now());
      return { candidate, approval, publication: unknown };
    }
    const publication = transitionPublication(running, { type: "succeed", ...receipt, at: this.now() });
    await this.finish(candidate, running, publication);
    return { candidate, approval, publication };
  }

  private async finish(candidate: ProductionCandidate, previous: PublicationAttempt, publication: PublicationAttempt) {
    const head = await this.getHead(candidate.projectId);
    if (head.value.pendingId !== previous.id && typeof this.repository.transaction === "function")
      fail("RELEASE_WRITE_CONFLICT", "发布意图已改变");
    delete head.value.pendingId;
    const failed = publication.status === "failed";
    if (!failed) head.value.activePublicationId = publication.id;
    const updated = failed ? { ...candidate, status: "failed", failure: "RELEASE_REMOTE_FAILED" }
      : { ...candidate, status: "published", publishedAt: publication.updatedAt };
    await commitRelease(this.repository, [
      head, { table: "production_publications_pipeline", previous, value: publication },
      { table: "production_candidates", previous: candidate, value: updated },
      this.audit(candidate.projectId, candidate.approvedBy!, `release.${publication.status}`, publication.id, publication.reconcileReceiptId ?? publication.receiptId!, publication),
    ], publication.updatedAt);
  }

  async reconcile(publicationId: string, fence?: { leaseToken: string; generation: number }) {
    const current = await this.getPublication(publicationId);
    if (!current) fail("RELEASE_PUBLICATION_NOT_FOUND", "发布记录不存在");
    if (fence) {
      if (fence.generation !== current.expectedGeneration) fail("RELEASE_GENERATION_CONFLICT", "目标代次已改变");
      await this.assertLease(current.projectId, current.id, fence.generation, fence.leaseToken, "reconcile");
    }
    if (!["running", "unknown"].includes(current.status)) return current;
    if (!this.adapter.reconcile) fail("RELEASE_RECONCILE_REQUIRED", "需要主机对账");
    const candidate = await this.requireCandidate(current.candidateId);
    if (candidate.projectId !== current.projectId || candidate.candidateDigest !== current.candidateDigest ||
        candidate.generation !== current.expectedGeneration || candidate.status !== "approved")
      fail("RELEASE_RECONCILE_MISMATCH", "待对账候选不匹配");
    await FactoryReleasePipeline.requireApproval(candidate, this.repository);
    let result;
    try { result = await this.adapter.reconcile(structuredClone(candidate), structuredClone(current)); }
    catch { fail("RELEASE_RECONCILE_REQUIRED", "无法确认远端状态"); }
    if (!result || result.requestId !== current.requestId || result.candidateDigest !== current.candidateDigest ||
        result.generation !== current.expectedGeneration || !["published", "failed", "unknown"].includes(result.outcome))
      fail("RELEASE_RECONCILE_MISMATCH", "对账证据不匹配");
    if (result.outcome === "unknown") return current;
    const receipt = validReceipt(result);
    const unknown = current.status === "running" ? transitionPublication(current, { type: "unknown", at: this.now() }) : current;
    const publication = transitionPublication(unknown, { type: "reconcile", ...receipt, at: this.now() });
    delete publication.error;
    if (result.outcome === "failed") {
      publication.status = "failed";
      publication.error = "RELEASE_REMOTE_FAILED";
    }
    await this.finish(candidate, current, publication);
    return publication;
  }

  async recoverPending() {
    const rows = await this.repository.list("production_publications_pipeline", "status IN ('running','unknown')", []);
    const actions = await this.repository.list("production_emergency_actions", "status IN ('requested','unknown')", []);
    return Promise.allSettled([...rows.map(row => this.reconcile(row.id)), ...actions.map(row => this.reconcileEmergency(row.id))]);
  }

  private async rollbackContext(action: EmergencyAction, head: ReleaseHead) {
    const current = await this.getPublication(action.targetId);
    if (head.pendingId || !current || current.id !== head.activePublicationId || current.projectId !== action.projectId ||
        current.expectedGeneration !== action.targetGeneration || !current.previousPublicationId ||
        !["published", "reconciled"].includes(current.status))
      fail("RELEASE_ROLLBACK_TARGET_INVALID", "只能回滚当前已发布版本");
    const previous = await this.getPublication(current.previousPublicationId);
    if (!previous || previous.projectId !== current.projectId || !["published", "reconciled"].includes(previous.status))
      fail("RELEASE_ROLLBACK_TARGET_INVALID", "上一个发布版本不可用");
    const source = await this.requireCandidate(current.candidateId);
    const target = await this.requireCandidate(previous.candidateId);
    for (const [candidate, publication] of [[source, current], [target, previous]] as const) {
      if (candidate.projectId !== action.projectId || candidate.candidateDigest !== publication.candidateDigest ||
          candidate.generation !== publication.expectedGeneration || candidate.status !== "published")
        fail("RELEASE_ROLLBACK_TARGET_INVALID", "回滚候选失效");
      await FactoryReleasePipeline.requireApproval(candidate, this.repository);
    }
    return { current, previous, source, target };
  }

  async emergency(action: EmergencyAction) {
    assertEmergencyAction(action);
    text(action.id, "RELEASE_REQUEST_ID_REQUIRED");
    text(action.actorId, "RELEASE_ACTOR_REQUIRED");
    text(action.projectId, "RELEASE_PROJECT_ID_INVALID");
    text(action.targetId, "RELEASE_TARGET_REQUIRED");
    digestField(action.evidenceDigest, "RELEASE_EMERGENCY_EVIDENCE_INVALID");
    if (action.status !== "requested") fail("RELEASE_EMERGENCY_ACTION_INVALID", "紧急请求状态无效");
    const prior = (await this.repository.get("production_emergency_actions", action.id))?.payload as EmergencyAction | undefined;
    if (prior) {
      for (const key of ["action", "projectId", "targetId", "targetGeneration", "actorId", "actorRole", "reason", "evidenceDigest", "leaseToken"] as const)
        if (prior[key] !== action[key]) fail("RELEASE_REQUEST_CONFLICT", "紧急操作请求已被使用");
      return prior;
    }
    await this.assertLease(action.projectId, action.targetId, action.targetGeneration, action.leaseToken, action.action);
    const head = await this.getHead(action.projectId);
    const rollback = action.action === "rollback" ? await this.rollbackContext(action, head.value) : undefined;
    if (!rollback && !this.adapter.emergency) fail("RELEASE_EMERGENCY_UNAVAILABLE", "未配置紧急操作");
    const pending: ReleaseWrite[] = [
      { table: "production_emergency_actions", value: action },
      this.audit(action.projectId, action.actorId, "release.emergency.requested", action.targetId, action.id, action),
    ];
    if (rollback) head.value.pendingId = action.id;
    if (action.action === "pause_publication") head.value.status = "paused";
    if (rollback || action.action === "pause_publication") pending.push(head);
    await commitRelease(this.repository, pending, this.now());
    let receipt: Receipt | undefined;
    try {
      receipt = validReceipt(rollback
        ? await this.adapter.rollback(structuredClone(rollback.target), structuredClone(rollback.current), structuredClone(action))
        : await this.adapter.emergency!(structuredClone(action)));
    } catch { /* Leave uncertain rollback fenced until the production state is reconciled. */ }
    return this.finishEmergency(action, receipt ? "applied" : "unknown", receipt, rollback);
  }

  async getEmergency(id: string) {
    return (await this.repository.get("production_emergency_actions", id))?.payload as EmergencyAction | undefined;
  }

  async reconcileEmergency(id: string, fence?: { generation: number; leaseToken: string }) {
    const action = await this.getEmergency(id);
    if (!action) fail("RELEASE_EMERGENCY_NOT_FOUND", "紧急操作不存在");
    if (fence) {
      if (fence.generation !== action.targetGeneration) fail("RELEASE_GENERATION_CONFLICT", "目标代次已改变");
      await this.assertLease(action.projectId, action.targetId, fence.generation, fence.leaseToken, "reconcile");
    }
    if (action.status !== "requested" && action.status !== "unknown") return action;
    if (!this.adapter.reconcileEmergency) fail("RELEASE_RECONCILE_REQUIRED", "需要主机对账");
    const head = await this.getHead(action.projectId);
    if (action.action === "rollback" && head.value.pendingId !== action.id) fail("RELEASE_WRITE_CONFLICT", "回滚意图已改变");
    const rollback = action.action === "rollback" ? await this.rollbackContext(action, { ...head.value, pendingId: undefined }) : undefined;
    let result;
    try { result = await this.adapter.reconcileEmergency(structuredClone(action), structuredClone(rollback?.target)); }
    catch { fail("RELEASE_RECONCILE_REQUIRED", "紧急操作状态无法确认"); }
    if (result.requestId !== action.id || result.generation !== action.targetGeneration || !["applied", "failed", "unknown"].includes(result.outcome))
      fail("RELEASE_RECONCILE_MISMATCH", "紧急操作对账不匹配");
    if (result.outcome === "unknown") return action;
    return this.finishEmergency(action, result.outcome === "applied" ? "reconciled" : "failed", validReceipt(result), rollback);
  }

  private async finishEmergency(action: EmergencyAction, status: EmergencyAction["status"], receipt?: Receipt,
    rollback?: Awaited<ReturnType<FactoryReleasePipeline["rollbackContext"]>>) {
    const at = this.now();
    const completed: EmergencyAction = { ...action, ...receipt, status, updatedAt: at };
    const writes: ReleaseWrite[] = [
      { table: "production_emergency_actions", previous: action, value: completed },
      this.audit(action.projectId, action.actorId, "release.emergency." + completed.status, action.targetId, action.id, completed),
    ];
    if (receipt && rollback) {
      const next = await this.getHead(action.projectId);
      if (next.value.pendingId !== action.id) fail("RELEASE_WRITE_CONFLICT", "回滚意图已改变");
      delete next.value.pendingId;
      writes.push(next);
      if (status !== "failed") {
        next.value.activePublicationId = rollback.previous.id;
        writes.push(
          { table: "production_publications_pipeline", previous: rollback.current, value: { ...rollback.current, status: "rolled_back", rollbackReceiptId: receipt.receiptId, updatedAt: at } },
          { table: "production_candidates", previous: rollback.source, value: { ...rollback.source, status: "rolled_back" } });
      }
    }
    await commitRelease(this.repository, writes, at);
    return completed;
  }
}
