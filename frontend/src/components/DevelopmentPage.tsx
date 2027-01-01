import { useEffect, useMemo, useState } from "react";
import { useLocale } from "../locale";
import "./development-page.css";

const local = (source: string, ...values: unknown[]) => values.length
  ? source.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)] ?? ""))
  : source;

export type DevelopmentWorkItemSummary = {
  id: string;
  type: "epic" | "feature" | "user_story" | "task" | "sub_task";
  title: string;
  status: string;
  labels?: string[];
  assignee?: string;
  updatedAt?: string;
  revision?: number | string;
  digest?: string;
  receiptId?: string;
};

export type DevelopmentRepositorySummary = {
  id: string;
  name: string;
  provider: "github" | "gitlab";
  purpose: string;
  branch?: string;
  verification: string;
  private?: boolean;
  revision?: number | string;
  digest?: string;
  receiptId?: string;
};

export type DevelopmentEnvironmentSummary = {
  kind: "development" | "test" | "production";
  enabled: boolean;
  tag: string;
  status: string;
  revision?: string;
  digest?: string;
  receiptId?: string;
};

export type DevelopmentProfessorSummary = {
  id: string;
  name: string;
  kind: string;
  status: string;
  scope?: string;
  enabled?: boolean;
  defaultInstance?: boolean;
  effort?: string;
  subagentEnabled?: boolean;
  promptDigest?: string;
  skillPackRevision?: string;
  skillCount?: number;
  toolCount?: number;
  permissionTemplate?: string;
  group?: string;
  groupIds?: string[];
  currentWork?: string;
  hiddenSkills?: number;
  revision?: number | string;
  digest?: string;
  receiptId?: string;
};
export type DevelopmentProfessorGroupSummary = { id: string; name: string; status?: string; memberCount?: number; promptDigest?: string };
export type DevelopmentPromptSummary = {
  id: string;
  scope: string;
  scopeId?: string;
  professorId?: string;
  groupId?: string;
  projectId?: string;
  workItemId?: string;
  revision?: number;
  digest?: string;
  status?: string;
  enabled?: boolean;
  version?: string;
  body?: string;
  text?: string;
  updatedBy?: string;
  updatedAt?: string;
  createdBy?: string;
  auditReceiptId?: string;
};

export type DevelopmentActionSummary = {
  id: string;
  name: string;
  environment: "development" | "test" | "production";
  status: string;
  updatedAt?: string;
  detail?: string;
  revision?: number | string;
  digest?: string;
  receiptId?: string;
};

export type DevelopmentMeetingSummary = {
  id: string;
  topic: string;
  status: string;
  proposer: string;
  participants: number;
  revision?: number | string;
  digest?: string;
  receiptId?: string;
};
export type DevelopmentPromotionProofSummary = { id: string; skill?: string; decision: string; revision?: number; digest?: string; receiptId?: string; updatedAt?: string };
export type DevelopmentBlockerSummary = { id: string; kind: string; status: string; summary: string; owner?: string; updatedAt?: string };
export type DevelopmentRebindTaskSummary = { id: string; kind: string; status: string; summary: string };
export type DevelopmentQaQuestionSummary = { id: string; targetKind?: string; targetId?: string; status: string; question: string; blocking?: boolean; answer?: string; answerReceiptId?: string; targetForkDigest?: string };
export type DevelopmentQaVerificationSummary = { id?: string; status: string; professorId?: string; professorName?: string; taskId?: string; prId?: string; publisherForkId?: string; publisherForkDigest?: string; reviewerForkId?: string; reviewerForkDigest?: string; publisherFork?: { forkId?: string; forkDigest?: string }; reviewerFork?: { forkId?: string; forkDigest?: string }; qaSnapshotDigest?: string; qaRunSnapshotDigest?: string; headCommit?: string; diffDigest?: string; testReceiptId?: string; testRunReceiptId?: string; reviewReceiptId?: string; verificationReceiptId?: string; acceptanceCriteriaDigest?: string; criteriaCoverage?: number | string; report?: string; questions?: DevelopmentQaQuestionSummary[]; blockers?: DevelopmentBlockerSummary[]; updatedAt?: string };
export type DevelopmentOrchestrationSummary = { id: string; name?: string; kind?: string; status: string; projectId?: string; revision?: number | string; digest?: string; receiptId?: string; detail?: string; environment?: string; createdAt?: string; updatedAt?: string };

export type DevelopmentCommentSummary = {
  id: string;
  subjectType: string;
  subjectId: string;
  projectId?: string;
  authorPrincipalId?: string;
  authorKind?: string;
  reviewCycleId?: string;
  subjectRevision?: number | string;
  parentCommentId?: string;
  body: string;
  bodyDigest?: string;
  revision?: number | string;
  status: string;
  createdAt?: string;
  updatedAt?: string;
};
export type DevelopmentReviewCycleSummary = { id: string; subjectType: string; subjectId: string; subjectRevision?: number | string; status: string; attempt?: number | string; createdAt?: string; updatedAt?: string; digest?: string };
export type DevelopmentReviewSummary = { id: string; reviewCycleId: string; subjectType: string; subjectId: string; subjectRevision?: number | string; reviewerPrincipalId?: string; reviewerKind?: string; reviewerForkDigest?: string; criteriaDigest?: string; workItemRevision?: number | string; previousReviewId?: string; attempt?: number | string; decision: string; recommendationCommentIds?: string[]; reviewReceiptId?: string; createdAt?: string; updatedAt?: string };
export type DevelopmentReworkTaskSummary = { id: string; reviewId?: string; reviewCycleId?: string; subjectType?: string; subjectId?: string; subjectRevision?: number | string; publisherPrincipalId?: string; publisherForkDigest?: string; runSnapshotDigest?: string; recommendationCommentId?: string; status: string; updatedAt?: string };
export type DevelopmentHumanReviewSummary = { id: string; reviewCycleId?: string; subjectType?: string; subjectId?: string; status: string; summary?: string; attempt?: number | string; owner?: string; updatedAt?: string; receiptId?: string };
export type DevelopmentHumanLockSummary = { id: string; lockId?: string; projectId?: string; selectorType?: string; selector?: Record<string, unknown>; subjectType?: string; subjectId?: string; enabled?: boolean; reason?: string; createdByPrincipalId?: string; createdByPrincipalKind?: string; revision?: number | string; digest?: string; expiresAt?: string; auditReceiptId?: string; updatedAt?: string };
export type DevelopmentHumanLockDecisionContext = { subjectId: string; subjectRevision?: number | string; reviewCycleId?: string };
export type DevelopmentHumanLockActionRequestSummary = { id: string; actionRequestId?: string; lockId?: string; subjectType?: string; subjectId?: string; subjectRevision?: number | string; reviewCycleId?: string; action?: string; requestedByPrincipalId?: string; targetKind?: string; targetId?: string; status: string; receiptId?: string; digest?: string; updatedAt?: string };
export type DevelopmentSshMachineSummary = { id: string; machineId?: string; serverId?: string; host?: string; port?: number | string; user?: string; hostKeyFingerprint?: string; connectionStatus?: string; status: string; skillPackRevision?: string; capabilityProfile?: string | Record<string, unknown>; revision?: number | string; digest?: string; receiptId?: string; updatedAt?: string };
export type DevelopmentSshTransferSummary = { id: string; transferId?: string; machineId?: string; serverId?: string; sourceRevision?: number | string; archiveDigest?: string; remotePath?: string; requestId?: string; hostKeyFingerprint?: string; connectionGeneration?: number | string; leaseToken?: string; status: string; error?: string; reconcileReceiptId?: string; revision?: number | string; digest?: string; receiptId?: string; updatedAt?: string };
export type DevelopmentSshCallSummary = { id: string; machineId?: string; operation?: string; skillId?: string; status: string; result?: string; error?: string; receiptId?: string; requestId?: string; updatedAt?: string };

export type DevelopmentAuditEvent = {
  id: string;
  label: string;
  detail: string;
  at?: string;
  tone?: "neutral" | "success" | "warning" | "danger";
};
export type DevelopmentSkillSummary = { id: string; name: string; scope: string; status: string; source?: string; sourceKind?: string; version?: string; professorId?: string; hiddenByProfessor?: boolean; digest?: string };
export type DevelopmentToolBindingSummary = { id: string; professorId?: string; toolId: string; name?: string; enabled?: boolean; permission?: string; revision?: number | string; digest?: string };
export type DevelopmentSubscriptionSummary = { id: string; professorId?: string; groupId?: string; status: string; labels?: string[]; event?: string };

export type DevelopmentPageData = {
  projectId?: string;
  principalId?: string;
  principalKind?: string;
  principalRole?: string;
  projectName: string;
  projectDescription?: string;
  stage?: string;
  workItems?: DevelopmentWorkItemSummary[];
  repositories?: DevelopmentRepositorySummary[];
  environments?: DevelopmentEnvironmentSummary[];
  professors?: DevelopmentProfessorSummary[];
  groups?: DevelopmentProfessorGroupSummary[];
  prompts?: DevelopmentPromptSummary[];
  actions?: DevelopmentActionSummary[];
  meetings?: DevelopmentMeetingSummary[];
  promotionProofs?: DevelopmentPromotionProofSummary[];
  blockers?: DevelopmentBlockerSummary[];
  rebindTasks?: DevelopmentRebindTaskSummary[];
  audit?: DevelopmentAuditEvent[];
  skills?: DevelopmentSkillSummary[];
  subscriptions?: DevelopmentSubscriptionSummary[];
  toolBindings?: DevelopmentToolBindingSummary[];
  qaVerification?: DevelopmentQaVerificationSummary;
  researchTasks?: DevelopmentOrchestrationSummary[];
  researchReports?: DevelopmentOrchestrationSummary[];
  researchDelegations?: DevelopmentOrchestrationSummary[];
  factorySandboxes?: DevelopmentOrchestrationSummary[];
  factoryUnits?: DevelopmentOrchestrationSummary[];
  factoryLines?: DevelopmentOrchestrationSummary[];
  factoryExperiments?: DevelopmentOrchestrationSummary[];
  factoryCandidates?: DevelopmentOrchestrationSummary[];
  factoryReceipts?: DevelopmentOrchestrationSummary[];
  releaseCandidates?: DevelopmentOrchestrationSummary[];
  releaseApprovals?: DevelopmentOrchestrationSummary[];
  releasePublications?: DevelopmentOrchestrationSummary[];
  releaseEmergencyActions?: DevelopmentOrchestrationSummary[];
  comments?: DevelopmentCommentSummary[];
  reviewCycles?: DevelopmentReviewCycleSummary[];
  reviews?: DevelopmentReviewSummary[];
  reworkTasks?: DevelopmentReworkTaskSummary[];
  humanReviewBlockers?: DevelopmentHumanReviewSummary[];
  humanLocks?: DevelopmentHumanLockSummary[];
  humanLockActionRequests?: DevelopmentHumanLockActionRequestSummary[];
  sshMachines?: DevelopmentSshMachineSummary[];
  sshTransfers?: DevelopmentSshTransferSummary[];
  sshCalls?: DevelopmentSshCallSummary[];
};

export type DevelopmentPageProps = {
  data: DevelopmentPageData;
  readOnly?: boolean;
  onOpenWorkItem?: (item: DevelopmentWorkItemSummary) => void;
  onOpenRepository?: (repository: DevelopmentRepositorySummary) => void;
  onOpenEnvironment?: (environment: DevelopmentEnvironmentSummary) => void;
  onOpenProfessor?: (professor: DevelopmentProfessorSummary) => void;
  onOpenAction?: (action: DevelopmentActionSummary) => void;
  onOpenMeeting?: (meeting: DevelopmentMeetingSummary) => void;
  onProfessorAction?: (professor: DevelopmentProfessorSummary, action: "enable" | "disable" | "effort", body?: Record<string, unknown>) => void | Promise<void>;
  onProfessorUpdate?: (professor: DevelopmentProfessorSummary, patch: Record<string, unknown>) => void | Promise<void>;
  onProfessorSubscribe?: (professor: DevelopmentProfessorSummary) => void | Promise<void>;
  onProfessorPromptSave?: (professor: DevelopmentProfessorSummary, body: Record<string, unknown>) => void | Promise<void>;
  onProfessorToolUpdate?: (professor: DevelopmentProfessorSummary, tool: DevelopmentToolBindingSummary, patch: Record<string, unknown>) => void | Promise<void>;
  onProfessorSkillUpdate?: (professor: DevelopmentProfessorSummary, skill: DevelopmentSkillSummary, patch: Record<string, unknown>) => void | Promise<void>;
  onProfessorAudit?: (professor: DevelopmentProfessorSummary) => void;
  onProfessorRuns?: (professor: DevelopmentProfessorSummary) => void;
  onQaQuestion?: (question: DevelopmentQaQuestionSummary, body: Record<string, unknown>) => void | Promise<void>;
  onQaRerun?: (qa: DevelopmentQaVerificationSummary) => void | Promise<void>;
  onRebindTask?: (task: DevelopmentRebindTaskSummary, body: Record<string, unknown>) => void | Promise<void>;
  onCommentCreate?: (body: { subjectType: string; subjectId: string; body: string; parentCommentId?: string; subjectRevision?: number | string; reviewCycleId?: string }) => void | Promise<void>;
  onCommentReply?: (body: { subjectType: string; subjectId: string; body: string; parentCommentId: string; subjectRevision?: number | string; reviewCycleId?: string }) => void | Promise<void>;
  onCommentEdit?: (comment: DevelopmentCommentSummary, body: string) => void | Promise<void>;
  onReviewSubmit?: (body: { reviewCycleId: string; decision: string; recommendationCommentIds?: string[] }) => void | Promise<void>;
  onForemanTakeover?: (blocker: DevelopmentHumanReviewSummary) => void | Promise<void>;
  onHumanLockDecision?: (lock: DevelopmentHumanLockSummary, decision: "human_approved" | "human_rejected", reason: string, context?: DevelopmentHumanLockDecisionContext) => void | Promise<void>;
  onHumanLockAction?: (lock: DevelopmentHumanLockSummary, action: "rework_requested" | "qa_review_requested" | "expert_review_requested" | "expert_modify_requested", reason: string, context?: DevelopmentHumanLockDecisionContext) => void | Promise<void>;
  onHumanLockUnlock?: (lock: DevelopmentHumanLockSummary, reason: string) => void | Promise<void>;
};

type Section = "overview" | "work-items" | "repositories" | "environments" | "professors" | "groups" | "prompts" | "skills" | "subscriptions" | "actions" | "meetings" | "proofs" | "blockers" | "audit" | "qa-verification" | "research" | "factory" | "release" | "reviews" | "ssh";

const workItemTypeLabel: Record<DevelopmentWorkItemSummary["type"], string> = {
  epic: "Epic",
  feature: "Feature",
  user_story: "User Story",
  task: "Task",
  sub_task: "Sub-task",
};

function statusClass(status: string) {
  return `development-status development-status-${status.replaceAll("_", "-")}`;
}

const statusLabels: Record<string, string> = {
  active: "运行中",
  approved: "已批准",
  blocked: "已阻塞",
  building: "构建中",
  cancelled: "已取消",
  decision_pending: "等待决策",
  deliberating: "讨论中",
  disabled: "已禁用",
  draft: "草稿",
  expired: "已过期",
  "external-pending": "等待外部提供方",
  failed: "失败",
  host_key_changed: "Host key 已变化",
  credential_unavailable: "凭据不可用",
  timeout: "SSH 超时",
  disconnected: "SSH 已断开",
  uploading: "上传中",
  verified: "已校验",
  in_progress: "进行中",
  needs_reconcile: "等待对账",
  offline: "离线",
  pending: "等待处理",
  queued: "排队中",
  ready: "就绪",
  rejected: "已拒绝",
  submitted: "已提交",
  in_review: "评审中",
  human_locked: "已加人工锁",
  human_approval_pending: "等待人类批准",
  human_approved: "人类已批准",
  human_rejected: "人类已拒绝",
  expert_review_requested: "已请求专家组评审",
  expert_review_completed: "专家组评审已完成",
  expert_modify_requested: "已请求专家组修改",
  rework_requested: "已请求返工",
  rework_assigned: "已分派返工",
  revised: "已修订",
  resource_required: "需要人工资源",
  running: "运行中",
  succeeded: "成功",
  stale: "数据可能过期",
  suspend: "已暂停",
  todo: "待处理",
  unavailable: "不可用",
  preparing: "准备验收",
  needs_clarification: "需要澄清",
  testing: "测试中",
  changes_requested: "需要修改",
  human_review_required: "需要人工接管",
  accepted: "已验收",
  ready_for_review: "待审核",
  unknown: "未确认",
};

function statusLabel(status: string) {
  return statusLabels[status] || status.replaceAll("_", " ");
}

function StatusBadge({ status }: { status: string }) {
  const label = statusLabel(status);
  return <span className={statusClass(status)} aria-label={label} title={label}>{label}</span>;
}

function EmptyBlock({ children }: { children: string }) {
  return <div className="development-empty" role="status">{children}</div>;
}

function CardMeta({ id, revision, digest, receiptId }: { id: string; revision?: number | string; digest?: string; receiptId?: string }) {
  return <small className="development-card-id">id {id}{revision !== undefined ? ` · revision ${revision}` : ""}{digest ? ` · digest ${digest}` : ""}{receiptId ? ` · receipt ${receiptId}` : ""}</small>;
}

function SectionHeader({ title, count, onView }: { title: string; count?: number; onView?: () => void }) {
  return <div className="development-section-header">
    <div><h2>{title}</h2>{count !== undefined && <span className="development-count">{count}</span>}</div>
    {onView && <button type="button" className="development-link-button" onClick={onView}>查看全部</button>}
  </div>;
}

function promptScopeKey(prompt: DevelopmentPromptSummary): string {
  return prompt.scope === "global" ? "global:global" : `${prompt.scope}:${prompt.scopeId ?? prompt.id}`;
}

function promptScopeLabel(scope: string): string {
  return ({ global: "总提示词", group: "Professor 组", professor: "Professor 实例", project: "项目覆盖", repository: "仓库覆盖", "work-item": "任务覆盖" } as Record<string, string>)[scope] || scope;
}

function ProfessorConfigPanel({
  professor,
  prompts,
  skills,
  tools,
  groups,
  workItems,
  projectId,
  onProfessorAction,
  onProfessorUpdate,
  onProfessorSubscribe,
  onProfessorPromptSave,
  onProfessorToolUpdate,
  onProfessorSkillUpdate,
  onProfessorAudit,
  onProfessorRuns,
}: {
  professor: DevelopmentProfessorSummary;
  prompts: DevelopmentPromptSummary[];
  skills: DevelopmentSkillSummary[];
  tools: DevelopmentToolBindingSummary[];
  groups: DevelopmentProfessorGroupSummary[];
  workItems: DevelopmentWorkItemSummary[];
  projectId?: string;
  onProfessorAction?: DevelopmentPageProps["onProfessorAction"];
  onProfessorUpdate?: DevelopmentPageProps["onProfessorUpdate"];
  onProfessorSubscribe?: DevelopmentPageProps["onProfessorSubscribe"];
  onProfessorPromptSave?: DevelopmentPageProps["onProfessorPromptSave"];
  onProfessorToolUpdate?: DevelopmentPageProps["onProfessorToolUpdate"];
  onProfessorSkillUpdate?: DevelopmentPageProps["onProfessorSkillUpdate"];
  onProfessorAudit?: DevelopmentPageProps["onProfessorAudit"];
  onProfessorRuns?: DevelopmentPageProps["onProfessorRuns"];
}) {
  const applicable = prompts.filter(item => {
    if (item.scope === "professor") return (item.professorId ?? item.scopeId) === professor.id;
    if (item.scope === "project") return !projectId || (item.projectId ?? item.scopeId) === projectId;
    if (item.scope === "group") return professor.groupIds?.includes(item.groupId ?? item.scopeId ?? "") || item.scopeId === professor.group;
    if (item.scope === "work-item") return true;
    return item.scope === "global" || item.scope === "repository";
  });
  const defaultPrompt = applicable.find(item => item.scope === "professor") ?? prompts.find(item => item.scopeId === professor.id);
  const [selectedKey, setSelectedKey] = useState(defaultPrompt ? promptScopeKey(defaultPrompt) : `professor:${professor.id}`);
  const selectedPrompt = applicable.find(item => promptScopeKey(item) === selectedKey) ?? defaultPrompt;
  const [promptText, setPromptText] = useState(selectedPrompt?.body ?? selectedPrompt?.text ?? "");
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [promptMessage, setPromptMessage] = useState("");
  const active = professor.status === "active" || professor.enabled !== false;
  const professorSkills = skills.filter(skill => skill.professorId === professor.id);
  const professorGroupIds = [...new Set([...(professor.groupIds ?? []), ...(professor.group ? [professor.group] : [])])];
  const selectedParts = selectedKey.split(":");
  const selectedScope = selectedParts[0] || "professor";
  const selectedScopeId = selectedParts.slice(1).join(":") || (selectedScope === "professor" ? professor.id : undefined);
  const options = [
    { key: `global:global`, scope: "global", scopeId: undefined, label: "总提示词" },
    ...professorGroupIds.map(groupId => ({ key: `group:${groupId}`, scope: "group", scopeId: groupId, label: `组 · ${groups.find(group => group.id === groupId)?.name || groupId}` })),
    { key: `professor:${professor.id}`, scope: "professor", scopeId: professor.id, label: `实例 · ${professor.name}` },
    ...(projectId ? [{ key: `project:${projectId}`, scope: "project", scopeId: projectId, label: `项目 · ${projectId}` }] : []),
    ...workItems.map(item => ({ key: `work-item:${item.id}`, scope: "work-item", scopeId: item.id, label: `任务 · ${item.title}` })),
  ];
  useEffect(() => {
    setPromptText(selectedPrompt?.body ?? selectedPrompt?.text ?? "");
    setPromptMessage("");
  }, [selectedKey, selectedPrompt?.id, selectedPrompt?.revision]);
  const savePrompt = async () => {
    if (!onProfessorPromptSave) return;
    setSavingPrompt(true); setPromptMessage("");
    try {
      await onProfessorPromptSave(professor, {
        id: selectedPrompt?.id ?? selectedKey,
        layer: selectedKey,
        scope: selectedScope,
        scopeId: selectedScopeId,
        body: promptText,
        expectedRevision: selectedPrompt?.revision,
        version: selectedPrompt?.version,
      });
      setPromptMessage("已保存，等待投影刷新");
    } catch (error) { setPromptMessage(error instanceof Error ? error.message : "保存失败"); }
    finally { setSavingPrompt(false); }
  };
  return <div className="development-professor-editor" aria-label={`${professor.name} 配置`}>
    <div className="development-professor-facts"><span>{local("来源")}: {professor.defaultInstance ? local("平台内置") : professor.scope || local("项目")}</span><span>{local("Skill")}: {professor.skillCount ?? professorSkills.length} · {local("Tools")}: {professor.toolCount ?? tools.length}</span><span>{local("权限模板")}: {professor.permissionTemplate || local("已绑定")}</span></div>
    <label>{local("思考 effort")}<select value={professor.effort || "high"} onChange={event => void onProfessorAction?.(professor, "effort", { effort: event.target.value })}><option value="low">low</option><option value="medium">medium</option><option value="high">high</option><option value="max">max</option></select></label>
    <label className="development-checkbox"><input type="checkbox" checked={professor.subagentEnabled === true} onChange={event => void onProfessorUpdate?.(professor, { subagentsEnabled: event.target.checked })}/>{local("允许 subagent")}</label>
    <div className="development-prompt-inheritance" aria-label="Prompt 继承链">
      <strong>{local("Prompt 继承与覆盖")}</strong>
      <small>{local("运行时按总提示词、组、实例、项目和任务顺序合并，较具体层覆盖同一目标的旧 revision")}</small>
      <div className="development-prompt-layer-list">{options.map(option => {
        const prompt = applicable.find(item => promptScopeKey(item) === option.key);
        return <button type="button" key={option.key} className={selectedKey === option.key ? "development-prompt-layer active" : "development-prompt-layer"} onClick={() => setSelectedKey(option.key)}><span><strong>{option.label}</strong><small>{prompt ? `revision ${prompt.revision ?? 0}${prompt.version ? ` · ${prompt.version}` : ""}` : local("沿用上层，无覆盖")}</small></span><span>{prompt ? <StatusBadge status={prompt.enabled === false ? "disabled" : prompt.status || "active"}/> : <span className="development-prompt-inherited">{local("继承")}</span>}</span></button>;
      })}</div>
    </div>
    <label className="development-professor-prompt">{local("Professor prompt")}<textarea rows={5} value={promptText} onChange={event => setPromptText(event.target.value)} placeholder={local("输入当前层级提示词覆盖")}/><span>{promptScopeLabel(selectedScope)} · {selectedPrompt ? `revision ${selectedPrompt.revision ?? 0} · ${selectedPrompt.version || "v?"} · ${selectedPrompt.digest || "digest pending"}` : local("尚未建立该层级 prompt revision")}</span>{selectedPrompt && <small>{selectedPrompt.updatedBy ? `updated by ${selectedPrompt.updatedBy}` : ""}{selectedPrompt.updatedAt ? ` · ${selectedPrompt.updatedAt}` : ""}{selectedPrompt.auditReceiptId ? ` · receipt ${selectedPrompt.auditReceiptId}` : ""}</small>}<button type="button" disabled={savingPrompt || !onProfessorPromptSave} onClick={() => void savePrompt()}>{savingPrompt ? local("保存中…") : local("保存 prompt revision")}</button>{promptMessage && <small role="status">{promptMessage}</small>}</label>
    {!!tools.length && <div className="development-binding-list"><strong>{local("Tool bindings")}</strong>{tools.map(tool => <label className="development-binding-row" key={tool.id}><span>{tool.name || tool.toolId}<small>{tool.permission || "standard"} · revision {tool.revision ?? 0}</small></span><input type="checkbox" checked={tool.enabled !== false} onChange={event => void onProfessorToolUpdate?.(professor, tool, { enabled: event.target.checked, expectedRevision: tool.revision })}/></label>)}</div>}
    {!!professorSkills.length && <div className="development-binding-list"><strong>{local("Skill bindings")}</strong>{professorSkills.map(skill => <label className="development-binding-row" key={skill.id}><span>{skill.name}<small>{skill.version || ""} · {skill.status}</small></span><button type="button" onClick={() => void onProfessorSkillUpdate?.(professor, skill, { hiddenByProfessor: !skill.hiddenByProfessor })}>{skill.hiddenByProfessor ? local("恢复显示") : local("隐藏")}</button></label>)}</div>}
    <div className="development-professor-actions"><button type="button" onClick={() => void onProfessorAction?.(professor, active ? "disable" : "enable")}>{active ? local("暂停 Professor") : local("启用 Professor")}</button><button type="button" onClick={() => void onProfessorSubscribe?.(professor)}>{local("订阅到项目")}</button></div>
    <div className="development-professor-actions"><button type="button" onClick={() => onProfessorRuns?.(professor)}>{local("查看运行状态")}</button><button type="button" onClick={() => onProfessorAudit?.(professor)}>{local("查看审计")}</button></div>
    {professor.promptDigest && <small>{local("Prompt digest")}: {professor.promptDigest}</small>}
    {professor.skillPackRevision && <small>{local("Skill pack")}: {professor.skillPackRevision}</small>}
  </div>;
}
export function DevelopmentPage({
  data,
  readOnly = false,
  onOpenWorkItem,
  onOpenRepository,
  onOpenEnvironment,
  onOpenProfessor,
  onOpenAction,
  onOpenMeeting,
  onProfessorAction,
  onProfessorUpdate,
  onProfessorSubscribe,
  onProfessorPromptSave,
  onProfessorToolUpdate,
  onProfessorSkillUpdate,
  onQaQuestion,
  onQaRerun,
  onRebindTask,
  onCommentCreate,
  onCommentReply,
  onCommentEdit,
  onReviewSubmit,
  onForemanTakeover,
  onHumanLockDecision,
  onHumanLockAction,
  onHumanLockUnlock,
}: DevelopmentPageProps) {
  useLocale();
  const [section, setSection] = useState<Section>("overview");
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [qaAnswers, setQaAnswers] = useState<Record<string, string>>({});
  const workItems = data.workItems ?? [];
  const repositories = data.repositories ?? [];
  const environments = data.environments ?? [];
  const professors = data.professors ?? [];
  const groups = data.groups ?? [];
  const prompts = data.prompts ?? [];
  const actions = data.actions ?? [];
  const meetings = data.meetings ?? [];
  const promotionProofs = data.promotionProofs ?? [];
  const blockers = data.blockers ?? [];
  const rebindTasks = data.rebindTasks ?? [];
  const audit = data.audit ?? [];
  const skills = data.skills ?? [];
  const subscriptions = data.subscriptions ?? [];
  const toolBindings = data.toolBindings ?? [];
  const qaVerification = data.qaVerification;
  const researchTasks = data.researchTasks ?? [];
  const researchReports = data.researchReports ?? [];
  const researchDelegations = data.researchDelegations ?? [];
  const factorySandboxes = data.factorySandboxes ?? [];
  const factoryUnits = data.factoryUnits ?? [];
  const factoryLines = data.factoryLines ?? [];
  const factoryExperiments = data.factoryExperiments ?? [];
  const factoryCandidates = data.factoryCandidates ?? [];
  const factoryReceipts = data.factoryReceipts ?? [];
  const releaseCandidates = data.releaseCandidates ?? [];
  const releaseApprovals = data.releaseApprovals ?? [];
  const releasePublications = data.releasePublications ?? [];
  const releaseEmergencyActions = data.releaseEmergencyActions ?? [];
  const comments = data.comments ?? [];
  const reviewCycles = data.reviewCycles ?? [];
  const reviews = data.reviews ?? [];
  const reworkReviewTasks = data.reworkTasks ?? [];
  const humanReviewBlockers = data.humanReviewBlockers ?? [];
  const humanLocks = data.humanLocks ?? [];
  const humanLockActionRequests = data.humanLockActionRequests ?? [];
  const sshMachines = data.sshMachines ?? [];
  const sshTransfers = data.sshTransfers ?? [];
  const sshCalls = data.sshCalls ?? [];
  const sectionCounts = useMemo(() => ({
    "work-items": workItems.length,
    repositories: repositories.length,
    environments: environments.length,
    professors: professors.length,
    groups: groups.length,
    prompts: prompts.length,
    skills: skills.length,
    subscriptions: subscriptions.length,
    actions: actions.length,
    meetings: meetings.length,
    proofs: promotionProofs.length,
    blockers: blockers.length + rebindTasks.length,
    audit: audit.length,
    "qa-verification": qaVerification ? 1 : 0,
    research: researchTasks.length + researchReports.length + researchDelegations.length,
    factory: factorySandboxes.length + factoryUnits.length + factoryLines.length + factoryExperiments.length + factoryCandidates.length,
    release: releaseCandidates.length + releaseApprovals.length + releasePublications.length + releaseEmergencyActions.length,
    reviews: comments.length + reviewCycles.length + reviews.length + reworkReviewTasks.length + humanReviewBlockers.length + humanLocks.length + humanLockActionRequests.length,
    ssh: sshMachines.length + sshTransfers.length + sshCalls.length,
  }), [actions.length, audit.length, blockers.length, comments.length, environments.length, factoryCandidates.length, factoryExperiments.length, factoryLines.length, factorySandboxes.length, factoryUnits.length, groups.length, humanLockActionRequests.length, humanLocks.length, humanReviewBlockers.length, meetings.length, professors.length, promotionProofs.length, prompts.length, rebindTasks.length, releaseApprovals.length, releaseCandidates.length, releaseEmergencyActions.length, releasePublications.length, repositories.length, researchDelegations.length, researchReports.length, researchTasks.length, reviewCycles.length, reviews.length, reworkReviewTasks.length, skills.length, sshCalls.length, sshMachines.length, sshTransfers.length, subscriptions.length, workItems.length]);
  const sectionLabel: Record<Section, string> = {
    overview: "概览",
    "work-items": "工作项",
    repositories: "代码仓库",
    environments: "环境",
    professors: "Professor",
    groups: "Professor 组",
    prompts: "提示词",
    skills: "Skills",
    subscriptions: "订阅",
    actions: "MAO Action",
    meetings: "专家会议",
    proofs: "晋升证明",
    blockers: "阻塞与待处理",
    audit: "审计记录",
    "qa-verification": "QA/Verification",
    research: "Research Professor",
    factory: "Factory Systems",
    release: "自动发布",
    reviews: "评论与评审",
    ssh: "SSH Machine",
  };
  const tabs: Section[] = ["overview", "work-items", "repositories", "environments", "professors", "groups", "prompts", "skills", "subscriptions", "actions", "meetings", "proofs", "blockers", "audit", "qa-verification", "research", "factory", "release", "reviews", "ssh"];
  const selectSection = (next: Section) => {
    setSection(next);
    setMobileDetailOpen(next !== "overview");
  };

  const empty = local("暂无记录");
  const [commentDraft, setCommentDraft] = useState("");
  const [commentMode, setCommentMode] = useState<{ kind: "create" | "reply" | "edit"; comment?: DevelopmentCommentSummary }>({ kind: "create" });
  const [humanLockCycleSelections, setHumanLockCycleSelections] = useState<Record<string, string>>({});
  const reviewSubjectOptions = useMemo(() => {
    const options: Array<{ key: string; subjectType: string; subjectId: string; label: string; subjectRevision?: number | string }> = [];
    const add = (subjectType: string, subjectId: string | undefined, label: string, subjectRevision?: number | string) => {
      if (!subjectId) return;
      const key = `${subjectType}:${subjectId}`;
      if (!options.some(option => option.key === key)) options.push({ key, subjectType, subjectId, label, subjectRevision });
    };
    workItems.forEach(item => add("work_item", item.id, `${workItemTypeLabel[item.type]} · ${item.title}`, item.revision));
    meetings.forEach(item => add("expert_meeting", item.id, `专家会议 · ${item.topic}`, item.revision));
    researchReports.forEach(item => add("research_report", item.id, `Research · ${item.name || item.id}`, item.revision));
    factoryCandidates.forEach(item => add("factory_candidate", item.id, `Factory candidate · ${item.name || item.id}`, item.revision));
    releaseCandidates.forEach(item => add("release_candidate", item.id, `Release candidate · ${item.name || item.id}`, item.revision));
    skills.forEach(item => add("skill", item.id, `Skill · ${item.name}`));
    comments.forEach(item => add(item.subjectType, item.subjectId, `${item.subjectType} · ${item.subjectId}`, item.subjectRevision));
    reviews.forEach(item => add(item.subjectType, item.subjectId, `${item.subjectType} · ${item.subjectId}`, item.subjectRevision));
    return options;
  }, [comments, factoryCandidates, meetings, releaseCandidates, researchReports, reviews, skills, workItems]);
  const [selectedReviewSubjectKey, setSelectedReviewSubjectKey] = useState<string>();
  const defaultCommentSubject = reviewSubjectOptions.find(option => option.key === selectedReviewSubjectKey) || reviewSubjectOptions[0];
  const renderReviews = () => {
    const sortedComments = [...comments].sort((left, right) => String(right.createdAt ?? right.updatedAt ?? "").localeCompare(String(left.createdAt ?? left.updatedAt ?? "")));
    const sortedReviews = [...reviews].sort((left, right) => String(right.createdAt ?? right.updatedAt ?? "").localeCompare(String(left.createdAt ?? left.updatedAt ?? "")));
    return <div className="development-review-surface">
      <section className="development-review-panel">
        <SectionHeader title={local("评论时间线")} count={comments.length}/>
        {sortedComments.length ? <ol className="development-comment-timeline">{sortedComments.map(comment => <li key={`${comment.id}:${comment.revision ?? 1}`} className="development-comment-entry">
          <div className="development-comment-heading"><strong>{comment.authorPrincipalId || local("未知 Principal")}</strong><StatusBadge status={comment.status}/><small>{comment.authorKind || "principal"}{comment.reviewCycleId ? ` · cycle ${comment.reviewCycleId}` : ""}</small></div>
          <p>{comment.body}</p>
          <CardMeta id={comment.id} revision={comment.revision} digest={comment.bodyDigest}/>
          <small>{comment.subjectType} · {comment.subjectId}{comment.subjectRevision !== undefined ? ` · revision ${comment.subjectRevision}` : ""}{comment.parentCommentId ? ` · 回复 ${comment.parentCommentId}` : ""}</small>
          {!readOnly && <div className="development-comment-actions">{onCommentReply && <button type="button" onClick={() => { setCommentMode({ kind: "reply", comment }); setCommentDraft(""); }}>{local("回复")}</button>}{onCommentEdit && <button type="button" onClick={() => { setCommentMode({ kind: "edit", comment }); setCommentDraft(comment.body); }}>{local("编辑 revision")}</button>}</div>}
        </li>)}</ol> : <EmptyBlock>{local("还没有评论")}</EmptyBlock>}
        {!readOnly && <form className="development-comment-form" onSubmit={(event) => { event.preventDefault(); if (!commentDraft.trim()) return; if (commentMode.kind === "edit" && commentMode.comment && onCommentEdit) void onCommentEdit(commentMode.comment, commentDraft.trim()); else if (commentMode.kind === "reply" && commentMode.comment && onCommentReply) void onCommentReply({ subjectType: commentMode.comment.subjectType, subjectId: commentMode.comment.subjectId, parentCommentId: commentMode.comment.id, subjectRevision: commentMode.comment.subjectRevision, reviewCycleId: commentMode.comment.reviewCycleId, body: commentDraft.trim() }); else if (defaultCommentSubject && onCommentCreate) void onCommentCreate({ ...defaultCommentSubject, body: commentDraft.trim() }); setCommentDraft(""); setCommentMode({ kind: "create" }); }}>
          <label>{commentMode.kind === "reply" ? local("回复评论") : commentMode.kind === "edit" ? local("编辑评论并生成新 revision") : local("添加评论")}</label>
          {commentMode.kind === "create" && reviewSubjectOptions.length > 0 && <label className="development-review-subject">{local("评审对象")}
            <select value={defaultCommentSubject?.key ?? ""} onChange={event => setSelectedReviewSubjectKey(event.target.value)} aria-label={local("选择评审对象")}>
              {reviewSubjectOptions.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
            </select>
          </label>}
          <textarea value={commentDraft} onChange={event => setCommentDraft(event.target.value)} placeholder={local("写入结构化评论或修改建议")}/>
          <div className="development-comment-actions"><button type="submit" disabled={!commentDraft.trim() || (commentMode.kind === "create" ? !defaultCommentSubject || !onCommentCreate : commentMode.kind === "reply" ? !commentMode.comment || !onCommentReply : !commentMode.comment || !onCommentEdit)}>{local("提交")}</button>{commentMode.kind !== "create" && <button type="button" onClick={() => { setCommentMode({ kind: "create" }); setCommentDraft(""); }}>{local("取消")}</button>}</div>
        </form>}
      </section>
      <section className="development-review-panel">
        <SectionHeader title={local("评审历史")} count={reviewCycles.length + reviews.length}/>
        {reviewCycles.length || sortedReviews.length ? <div className="development-review-history">
          {reviewCycles.map(cycle => <article key={cycle.id} className="development-review-cycle"><div><strong>{cycle.subjectType} · {cycle.subjectId}</strong><StatusBadge status={cycle.status}/></div><small>cycle {cycle.id} · revision {cycle.subjectRevision ?? "?"} · attempt {cycle.attempt ?? 0}</small><CardMeta id={cycle.id} digest={cycle.digest}/>{!readOnly && onReviewSubmit && (cycle.status === "submitted" || cycle.status === "draft") && <div className="development-review-actions"><button type="button" onClick={() => void onReviewSubmit({ reviewCycleId: cycle.id, decision: "in_review" })}>{local("提交评审")}</button></div>}</article>)}
          {sortedReviews.map(review => <article key={review.id} className="development-review-record"><div><strong>{statusLabel(review.decision)}</strong><StatusBadge status={review.decision}/></div><small>{review.subjectType} · {review.subjectId} · reviewer {review.reviewerPrincipalId || local("未知 Principal")} · attempt {review.attempt ?? 0}</small><small>fork {review.reviewerForkDigest || "—"} · criteria {review.criteriaDigest || "—"}</small><CardMeta id={review.id} revision={review.subjectRevision} receiptId={review.reviewReceiptId}/>{review.recommendationCommentIds?.length ? <small>{local("修改建议评论")} · {review.recommendationCommentIds.join(", ")}</small> : null}{!readOnly && onReviewSubmit && review.reviewCycleId && <div className="development-review-actions"><button type="button" onClick={() => void onReviewSubmit({ reviewCycleId: review.reviewCycleId, decision: "changes_requested", recommendationCommentIds: review.recommendationCommentIds })}>{local("要求修改")}</button><button type="button" onClick={() => void onReviewSubmit({ reviewCycleId: review.reviewCycleId, decision: "accepted" })}>{local("接受")}</button></div>}</article>)}
        </div> : <EmptyBlock>{local("还没有评审记录")}</EmptyBlock>}
      </section>
      <section className="development-review-panel">
        <SectionHeader title={local("返工任务")} count={reworkReviewTasks.length}/>
        {reworkReviewTasks.length ? <div className="development-review-history">{reworkReviewTasks.map(task => <article key={task.id} className="development-rework-record"><div><strong>{task.subjectType || "subject"} · {task.subjectId || task.id}</strong><StatusBadge status={task.status}/></div><small>review {task.reviewId || "—"} · cycle {task.reviewCycleId || "—"} · revision {task.subjectRevision ?? "—"}</small><small>publisher {task.publisherPrincipalId || "—"} · fork {task.publisherForkDigest || "—"}</small><CardMeta id={task.id} digest={task.runSnapshotDigest}/></article>)}</div> : <EmptyBlock>{local("没有待返工任务")}</EmptyBlock>}
      </section>
      <section className="development-review-panel">
        <SectionHeader title={local("Human Lock 人工审批锁")} count={humanLocks.length}/>
        {humanLocks.length ? <div className="development-review-history">{humanLocks.map(lock => {
          const lockCandidates = reviewCycles
            .filter(cycle => (!lock.subjectType || cycle.subjectType === lock.subjectType) && (!lock.subjectId || cycle.subjectId === lock.subjectId) && (!lock.selector?.itemType || cycle.subjectType === lock.selector.itemType))
            .sort((left, right) => Number(right.attempt ?? 0) - Number(left.attempt ?? 0));
          const currentCycle = lockCandidates.find(cycle => cycle.id === humanLockCycleSelections[lock.id]) || lockCandidates[0];
          const selectorText = lock.selector && Object.keys(lock.selector).length ? JSON.stringify(lock.selector) : "—";
          const principalRole = String(data.principalRole ?? "").toLowerCase();
          const humanPrincipal = data.principalKind === "human" && (!principalRole || ["user", "human", "admin"].includes(principalRole));
          const decisionContext = lock.subjectId || currentCycle?.subjectId ? {
            subjectId: lock.subjectId || currentCycle!.subjectId,
            ...(currentCycle?.subjectRevision !== undefined ? { subjectRevision: currentCycle.subjectRevision } : {}),
            ...(currentCycle?.id ? { reviewCycleId: currentCycle.id } : {}),
          } satisfies DevelopmentHumanLockDecisionContext : undefined;
          const ask = (action: "rework_requested" | "qa_review_requested" | "expert_review_requested" | "expert_modify_requested", label: string) => {
            if (!decisionContext) return;
            const reason = window.prompt(local(`输入${label}原因`));
            if (reason?.trim()) void onHumanLockAction?.(lock, action, reason.trim(), decisionContext);
          };
          return <article key={lock.id} className="development-human-review" data-human-lock={lock.enabled === false ? "disabled" : "enabled"}>
          <div><strong>{lock.subjectType && lock.subjectId ? `${lock.subjectType} · ${lock.subjectId}` : lock.selectorType || local("项目任务规则")}</strong><StatusBadge status={lock.enabled === false ? "disabled" : "human_locked"}/></div>
          <small>{local("匹配规则")} · {lock.selectorType || local("未声明")} · {selectorText}</small>
          <small>{lock.reason || local("最终决定必须由人类 Principal 作出")}</small>
          <small>{local("锁定 Principal")} · {lock.createdByPrincipalId || local("未知 Principal")}{lock.createdByPrincipalKind ? ` · ${lock.createdByPrincipalKind}` : ""}{lock.expiresAt ? ` · ${local("到期")} ${lock.expiresAt}` : ""}</small>
          {currentCycle && <small>{local("当前 review cycle")} · {currentCycle.id} · {local("attempt")} {currentCycle.attempt ?? 0} · <StatusBadge status={currentCycle.status}/></small>}
          {humanLockActionRequests.filter(action => action.lockId === (lock.lockId || lock.id) && (!lock.subjectId || action.subjectId === lock.subjectId)).map(action => <small key={action.id}>{local("人工请求")} · {action.action || local("未声明")} · {action.targetKind}:{action.targetId} · <StatusBadge status={action.status}/>{action.receiptId ? ` · ${action.receiptId}` : ""}</small>)}
          {!lock.subjectId && lockCandidates.length > 1 && <label className="development-review-subject">{local("选择要处理的锁定对象")}
            <select value={currentCycle?.id ?? ""} onChange={event => setHumanLockCycleSelections(current => ({ ...current, [lock.id]: event.target.value }))} aria-label={local("选择锁定对象")}>{lockCandidates.map(cycle => <option key={cycle.id} value={cycle.id}>{cycle.subjectType} · {cycle.subjectId} · cycle {cycle.id}</option>)}</select>
          </label>}
          <CardMeta id={lock.lockId || lock.id} revision={lock.revision} digest={lock.digest} receiptId={lock.auditReceiptId}/>
          <small>{local("Professor、Foreman、QA 和专家组只能提供 advisory review，不能替代人类最终批准")}</small>
          {humanPrincipal && lock.enabled !== false && !readOnly && <div className="development-comment-actions">
            {decisionContext && onHumanLockDecision && <><button type="button" onClick={() => { const reason = window.prompt(local("输入人类批准原因")); if (reason?.trim()) void onHumanLockDecision(lock, "human_approved", reason.trim(), decisionContext); }}>{local("人类批准")}</button><button type="button" onClick={() => { const reason = window.prompt(local("输入人类拒绝原因")); if (reason?.trim()) void onHumanLockDecision(lock, "human_rejected", reason.trim(), decisionContext); }}>{local("人类拒绝")}</button></>}
            {decisionContext && onHumanLockAction && <><button type="button" onClick={() => ask("rework_requested", "要求原始 Agent 返工")}>{local("要求原始 Agent 返工")}</button><button type="button" onClick={() => ask("qa_review_requested", "要求 QA/Verification 评审")}>{local("要求 QA 评审")}</button><button type="button" onClick={() => ask("expert_review_requested", "要求专家组评审")}>{local("要求专家组评审")}</button><button type="button" onClick={() => ask("expert_modify_requested", "要求专家组直接修改")}>{local("要求专家组直接修改")}</button></>}
            {onHumanLockUnlock && <button type="button" onClick={() => { const reason = window.prompt(local("输入解除 Human Lock 的原因")); if (reason?.trim()) void onHumanLockUnlock(lock, reason.trim()); }}>{local("解除 Human Lock")}</button>}
          </div>}
        </article>;
        })}</div> : <EmptyBlock>{local("当前没有 Human Lock")}</EmptyBlock>}
      </section>
      <section className="development-review-panel">
        <SectionHeader title={local("人工接管")} count={humanReviewBlockers.length}/>
        {humanReviewBlockers.length ? <div className="development-review-history">{humanReviewBlockers.map(blocker => <article key={blocker.id} className="development-human-review"><div><strong>{blocker.summary || local("评审达到人工接管门槛")}</strong><StatusBadge status={blocker.status}/></div><small>cycle {blocker.reviewCycleId || "—"} · attempt {blocker.attempt ?? 3} · owner {blocker.owner || local("Foreman")}</small><CardMeta id={blocker.id} receiptId={blocker.receiptId}/>{!readOnly && <button type="button" onClick={() => onForemanTakeover && void onForemanTakeover(blocker)} disabled={!onForemanTakeover}>{local("交给 Foreman 人工接管")}</button>}</article>)}</div> : <EmptyBlock>{local("当前没有人工接管事项")}</EmptyBlock>}
      </section>
    </div>;
  };
  const renderWorkItems = (limit?: number) => {
    const items = limit ? workItems.slice(0, limit) : workItems;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有工作项")}</EmptyBlock>;
    return <div className="development-work-items" role="list">
      {items.map(item => <button type="button" className="development-work-item" key={item.id} onClick={() => onOpenWorkItem?.(item)} role="listitem">
        <span className="development-work-item-type">{workItemTypeLabel[item.type]}</span>
        <strong>{item.title}</strong>
        <CardMeta id={item.id} revision={item.revision} digest={item.digest} receiptId={item.receiptId}/>
        <span className="development-work-item-meta"><StatusBadge status={item.status}/>{item.assignee && <span>{item.assignee}</span>}</span>
        {!!item.labels?.length && <span className="development-labels">{item.labels.map(label => <span key={label}>{label}</span>)}</span>}
      </button>)}
    </div>;
  };
  const renderRepositories = (limit?: number) => {
    const items = limit ? repositories.slice(0, limit) : repositories;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有绑定代码仓库")}</EmptyBlock>;
    return <div className="development-repository-grid">{items.map(repository => <button type="button" className="development-repository-card" key={repository.id} onClick={() => onOpenRepository?.(repository)}>
      <span className="development-card-topline"><strong>{repository.name}</strong><StatusBadge status={repository.verification}/></span>
      <span>{repository.provider} · {repository.purpose}</span>
      <CardMeta id={repository.id} revision={repository.revision} digest={repository.digest} receiptId={repository.receiptId}/>
      <small>{repository.branch || local("未设置默认分支")}{repository.private ? ` · ${local("private")}` : ""}</small>
    </button>)}</div>;
  };
  const renderEnvironments = (limit?: number) => {
    const items = limit ? environments.slice(0, limit) : environments;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有声明环境")}</EmptyBlock>;
    return <div className="development-environment-grid">{items.map(environment => <button type="button" className="development-environment-card" key={environment.kind} onClick={() => onOpenEnvironment?.(environment)}>
      <span className="development-environment-kind">{environment.kind}</span><StatusBadge status={environment.enabled ? environment.status : "disabled"}/>
      <strong>{environment.tag}</strong><small>{environment.revision || local("尚未绑定 revision")}</small>
      <CardMeta id={environment.kind} revision={environment.revision} digest={environment.digest} receiptId={environment.receiptId}/>
    </button>)}</div>;
  };
  const [expandedProfessor, setExpandedProfessor] = useState<string>();
  const renderProfessors = (limit?: number) => {
    const items = limit ? professors.slice(0, limit) : professors;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有 Professor 订阅")}</EmptyBlock>;
    return <div className="development-professor-grid">{items.map(professor => {
      const expanded = expandedProfessor === professor.id;
      const active = professor.status === "active" || professor.enabled !== false;
      return <article className="development-professor-card" key={professor.id}>
        <button type="button" className="development-professor-summary" onClick={() => onOpenProfessor?.(professor)}>
          <span className="development-avatar" aria-hidden="true">{professor.name.slice(0, 1).toUpperCase()}</span><span className="development-professor-copy"><strong>{professor.name}</strong><small>{professor.kind}{professor.scope ? ` · ${professor.scope}` : ""}{professor.group ? ` · ${professor.group}` : ""}</small>{professor.currentWork && <small>{professor.currentWork}</small>}<CardMeta id={professor.id} revision={professor.revision} digest={professor.digest} receiptId={professor.receiptId}/></span><StatusBadge status={professor.status}/>
        </button>
        {!readOnly && <button type="button" className="development-link-button development-professor-configure" onClick={() => setExpandedProfessor(expanded ? undefined : professor.id)} aria-expanded={expanded}>{expanded ? local("收起配置") : local("配置")}</button>}
        {expanded && <ProfessorConfigPanel professor={professor} prompts={prompts} skills={skills} tools={toolBindings.filter(tool => tool.professorId === professor.id)} groups={groups} workItems={workItems} projectId={data.projectId} onProfessorAction={onProfessorAction} onProfessorUpdate={onProfessorUpdate} onProfessorSubscribe={onProfessorSubscribe} onProfessorPromptSave={onProfessorPromptSave} onProfessorToolUpdate={onProfessorToolUpdate} onProfessorSkillUpdate={onProfessorSkillUpdate} onProfessorAudit={() => selectSection("audit")} onProfessorRuns={() => selectSection("actions")}/>} 
      </article>;
    })}</div>;
  };
  const renderActions = (limit?: number) => {
    const items = limit ? actions.slice(0, limit) : actions;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有 MAO Action 运行记录")}</EmptyBlock>;
    return <div className="development-action-list">{items.map(action => <button type="button" className="development-action-row" key={action.id} onClick={() => onOpenAction?.(action)}><span><strong>{action.name}</strong><small>{action.environment}{action.detail ? ` · ${action.detail}` : ""}</small><CardMeta id={action.id} revision={action.revision} digest={action.digest} receiptId={action.receiptId}/></span><StatusBadge status={action.status}/></button>)}</div>;
  };
  const renderMeetings = (limit?: number) => {
    const items = limit ? meetings.slice(0, limit) : meetings;
    if (!items.length) return <EmptyBlock>{local("当前项目还没有专家会议")}</EmptyBlock>;
    return <div className="development-meeting-list">{items.map(meeting => <button type="button" className="development-meeting-row" key={meeting.id} onClick={() => onOpenMeeting?.(meeting)}><span><strong>{meeting.topic}</strong><small>{meeting.proposer} · {meeting.participants} {local("位参与者")}</small><CardMeta id={meeting.id} revision={meeting.revision} digest={meeting.digest} receiptId={meeting.receiptId}/></span><StatusBadge status={meeting.status}/></button>)}</div>;
  };
  const renderGroups = () => groups.length ? <div className="development-skill-grid">{groups.map(group => <article className="development-skill-card" key={group.id}><strong>{group.name}</strong><span>{group.memberCount ?? 0} 位成员 · {group.status || "active"}</span><CardMeta id={group.id} digest={group.promptDigest}/></article>)}</div> : <EmptyBlock>{local("当前项目还没有 Professor 组")}</EmptyBlock>;
  const renderPrompts = () => prompts.length ? <div className="development-skill-grid">{prompts.map(prompt => <article className="development-skill-card" key={prompt.id}><strong>{prompt.scope}{prompt.scopeId ? ` · ${prompt.scopeId}` : ""}</strong><span>revision {prompt.revision ?? 0} · {prompt.status || "active"}</span><CardMeta id={prompt.id} revision={prompt.revision} digest={prompt.digest}/></article>)}</div> : <EmptyBlock>{local("当前项目还没有提示词版本")}</EmptyBlock>;
  const renderProofs = () => promotionProofs.length ? <div className="development-action-list">{promotionProofs.map(proof => <article className="development-action-row" key={proof.id}><span><strong>{proof.skill || proof.id}</strong><small>{proof.decision}{proof.revision !== undefined ? ` · revision ${proof.revision}` : ""}{proof.receiptId ? ` · receipt ${proof.receiptId}` : ""}</small></span><StatusBadge status={proof.decision}/></article>)}</div> : <EmptyBlock>{local("当前项目还没有脚本晋升证明")}</EmptyBlock>;
  const renderBlockers = () => blockers.length || rebindTasks.length ? <div className="development-action-list">{[...blockers.map(item => ({ ...item, category: "blocker" as const })), ...rebindTasks.map(item => ({ ...item, category: "rebind" as const, owner: undefined }))].map(item => <article className="development-action-row" key={`${item.category}-${item.id}`}><span><strong>{item.summary}</strong><small>{item.category} · {item.kind}{item.owner ? ` · ${item.owner}` : ""}</small><CardMeta id={item.id}/></span><span className="development-action-controls"><StatusBadge status={item.status}/>{item.category === "rebind" && item.status !== "completed" && onRebindTask && !readOnly && <button type="button" className="secondary-button" onClick={() => { const vaultRef = window.prompt(local("输入已保存的 Vault reference")); if (vaultRef?.trim()) void onRebindTask(item, { state: "completed", vaultRef: vaultRef.trim() }); }}>{local("完成重新绑定")}</button>}</span></article>)}</div> : <EmptyBlock>{local("没有阻塞或待重新绑定任务")}</EmptyBlock>;
  const renderAudit = (limit?: number) => {
    const items = limit ? audit.slice(0, limit) : audit;
    if (!items.length) return <EmptyBlock>{local("暂无审计记录")}</EmptyBlock>;
    return <ol className="development-audit-list">{items.map(event => <li key={event.id} className={`development-audit-item development-audit-${event.tone || "neutral"}`}><span className="development-audit-dot"/><span><strong>{event.label}</strong><small>{event.detail}</small><CardMeta id={event.id}/>{event.at && <time>{event.at}</time>}</span></li>)}</ol>;
  };
  const renderSkills = () => skills.length ? <div className="development-skill-grid">{skills.map(skill => <article className="development-skill-card" key={skill.id}><strong>{skill.name}</strong><span>{skill.scope} · {skill.status}</span><CardMeta id={skill.id} />{skill.version && <small>{skill.version}</small>}</article>)}</div> : <EmptyBlock>{local("当前项目还没有 Skill")}</EmptyBlock>;
  const renderSubscriptions = () => subscriptions.length ? <div className="development-subscription-list">{subscriptions.map(subscription => <article className="development-subscription-row" key={subscription.id}><strong>{subscription.professorId || subscription.groupId || subscription.id}</strong><StatusBadge status={subscription.status}/><small>{subscription.event || subscription.labels?.join(" · ") || local("项目订阅")}</small><CardMeta id={subscription.id}/></article>)}</div> : <EmptyBlock>{local("当前项目还没有 Professor 订阅")}</EmptyBlock>;
  const renderOrchestration = (items: DevelopmentOrchestrationSummary[], emptyText: string) => items.length
    ? <div className="development-action-list">{items.map(item => <article className="development-action-row" key={item.id}><span><strong>{item.name || item.kind || item.id}</strong><small>{item.detail || item.environment || item.kind || ""}{item.revision !== undefined ? ` · revision ${item.revision}` : ""}</small><CardMeta id={item.id} digest={item.digest} receiptId={item.receiptId}/></span><StatusBadge status={item.status}/></article>)}</div>
    : <EmptyBlock>{local(emptyText)}</EmptyBlock>;
  const renderResearch = () => <div className="development-orchestration"><section><SectionHeader title={local("研究任务")} count={researchTasks.length}/>{renderOrchestration(researchTasks, "暂无研究任务")}</section><section><SectionHeader title={local("研究报告")} count={researchReports.length}/>{renderOrchestration(researchReports, "暂无研究报告")}</section><section><SectionHeader title={local("研究委派回执")} count={researchDelegations.length}/>{renderOrchestration(researchDelegations, "暂无研究委派")}</section></div>;
  const renderFactory = () => <div className="development-orchestration"><section><SectionHeader title={local("Development sandbox")} count={factorySandboxes.length}/>{renderOrchestration(factorySandboxes, "暂无 sandbox")}</section><section><SectionHeader title={local("Production Units")} count={factoryUnits.length}/>{renderOrchestration(factoryUnits, "暂无生产单元")}</section><section><SectionHeader title={local("Production Lines")} count={factoryLines.length}/>{renderOrchestration(factoryLines, "暂无生产线")}</section><section><SectionHeader title={local("实验运行")} count={factoryExperiments.length}/>{renderOrchestration(factoryExperiments, "暂无实验")}</section><section><SectionHeader title={local("Factory candidates")} count={factoryCandidates.length}/>{renderOrchestration(factoryCandidates, "暂无 candidate")}</section><section><SectionHeader title={local("Factory receipts")} count={factoryReceipts.length}/>{renderOrchestration(factoryReceipts, "暂无工厂回执")}</section></div>;
  const renderRelease = () => <div className="development-orchestration"><section><SectionHeader title={local("Production candidates")} count={releaseCandidates.length}/>{renderOrchestration(releaseCandidates, "暂无发布 candidate")}</section><section><SectionHeader title={local("Foreman approvals")} count={releaseApprovals.length}/>{renderOrchestration(releaseApprovals, "暂无审批回执")}</section><section><SectionHeader title={local("Automatic publication")} count={releasePublications.length}/>{renderOrchestration(releasePublications, "暂无发布记录")}</section><section><SectionHeader title={local("Emergency actions")} count={releaseEmergencyActions.length}/>{renderOrchestration(releaseEmergencyActions, "暂无紧急动作")}</section></div>;
  const renderSsh = () => <div className="development-orchestration" data-testid="ssh-machine-section">
    <section><SectionHeader title={local("SSH Machines")} count={sshMachines.length}/>{sshMachines.length ? <div className="development-action-list">{sshMachines.map(machine => <article className="development-action-row" key={machine.id}><span><strong>{machine.machineId || machine.id}</strong><small>{machine.serverId ? `server ${machine.serverId} · ` : ""}{machine.host ? `${machine.host}${machine.port ? `:${machine.port}` : ""}` : local("地址隐藏")}{machine.user ? ` · ${machine.user}` : ""}</small><small>{machine.hostKeyFingerprint ? `host key ${machine.hostKeyFingerprint}` : local("未显示 host key fingerprint")}{machine.skillPackRevision ? ` · skill pack ${machine.skillPackRevision}` : ""}</small><CardMeta id={machine.id} digest={machine.digest} receiptId={machine.receiptId}/></span><StatusBadge status={machine.connectionStatus || machine.status}/></article>)}</div> : <EmptyBlock>{local("暂无 SSH Machine")}</EmptyBlock>}</section>
    <section><SectionHeader title={local("Project uploads") } count={sshTransfers.length}/>{sshTransfers.length ? <div className="development-action-list">{sshTransfers.map(transfer => <article className="development-action-row" key={transfer.id}><span><strong>{transfer.transferId || transfer.id}</strong><small>{transfer.machineId || transfer.serverId || local("未绑定 Machine")}{transfer.remotePath ? ` · ${transfer.remotePath}` : ""}</small><small>{transfer.archiveDigest ? `archive ${transfer.archiveDigest}` : ""}{transfer.hostKeyFingerprint ? ` · host key ${transfer.hostKeyFingerprint}` : ""}{transfer.reconcileReceiptId ? ` · reconcile ${transfer.reconcileReceiptId}` : ""}</small><CardMeta id={transfer.id} digest={transfer.digest} receiptId={transfer.receiptId}/></span><StatusBadge status={transfer.status}/></article>)}</div> : <EmptyBlock>{local("暂无项目上传")}</EmptyBlock>}</section>
    <section><SectionHeader title={local("Recent Machine calls")} count={sshCalls.length}/>{sshCalls.length ? <div className="development-action-list">{sshCalls.map(call => <article className="development-action-row" key={call.id}><span><strong>{call.operation || call.skillId || call.id}</strong><small>{call.machineId || local("SSH Machine")}{call.requestId ? ` · ${call.requestId}` : ""}</small><small>{call.error || call.result || call.receiptId || ""}</small><CardMeta id={call.id} receiptId={call.receiptId}/></span><StatusBadge status={call.status}/></article>)}</div> : <EmptyBlock>{local("暂无 Machine 调用")}</EmptyBlock>}</section>
  </div>;
  const renderQaVerification = () => {
    if (!qaVerification) return <EmptyBlock>{local("当前项目还没有 QA/Verification 验收")}</EmptyBlock>;
    const questions = qaVerification.questions ?? [];
    const qaBlockers = qaVerification.blockers ?? [];
    const publisherForkDigest = qaVerification.publisherForkDigest || qaVerification.publisherFork?.forkDigest;
    const reviewerForkDigest = qaVerification.reviewerForkDigest || qaVerification.reviewerFork?.forkDigest;
    const testReceiptId = qaVerification.testReceiptId || qaVerification.testRunReceiptId;
    const snapshotDigest = qaVerification.qaSnapshotDigest || qaVerification.qaRunSnapshotDigest;
    return <div className="development-qa-verification" data-qa-status={qaVerification.status}>
      <div className="development-qa-summary"><div><strong>{qaVerification.professorName || qaVerification.professorId || local("QA/Verification Professor")}</strong><small>{qaVerification.prId ? `PR ${qaVerification.prId}` : qaVerification.taskId ? `Task ${qaVerification.taskId}` : local("等待任务")}</small></div><StatusBadge status={qaVerification.status}/>{qaVerification.criteriaCoverage !== undefined && <span className="development-qa-coverage">验收标准覆盖率 {qaVerification.criteriaCoverage}%</span>}</div>
      <dl className="development-qa-facts">
        {publisherForkDigest && <><dt>任务发布 fork</dt><dd>{qaVerification.publisherForkId || qaVerification.publisherFork?.forkId || "publisher"} · {publisherForkDigest}</dd></>}
        {reviewerForkDigest && <><dt>审核 fork</dt><dd>{qaVerification.reviewerForkId || qaVerification.reviewerFork?.forkId || "reviewer"} · {reviewerForkDigest}</dd></>}
        {snapshotDigest && <><dt>QA run snapshot</dt><dd>{snapshotDigest}</dd></>}
        {qaVerification.headCommit && <><dt>PR head commit</dt><dd>{qaVerification.headCommit}</dd></>}
        {qaVerification.diffDigest && <><dt>diff digest</dt><dd>{qaVerification.diffDigest}</dd></>}
        {testReceiptId && <><dt>测试回执</dt><dd>{testReceiptId}</dd></>}
        {qaVerification.reviewReceiptId && <><dt>审核回执</dt><dd>{qaVerification.reviewReceiptId}</dd></>}
        {qaVerification.verificationReceiptId && <><dt>验收回执</dt><dd>{qaVerification.verificationReceiptId}</dd></>}
      </dl>
      {qaVerification.report && <article className="development-qa-report"><strong>验收报告</strong><p>{qaVerification.report}</p></article>}
      {!!questions.length && <div className="development-qa-questions"><strong>待回答问题</strong>{questions.map(question => <article className="development-qa-question" key={question.id}><div><StatusBadge status={question.status}/>{question.blocking && <span className="development-qa-blocking">阻塞</span>}<strong>{question.question}</strong></div><small>{question.targetKind || "target"}{question.targetId ? ` · ${question.targetId}` : ""}{question.targetForkDigest ? ` · fork ${question.targetForkDigest}` : ""}</small>{question.answer && <p>{question.answer}{question.answerReceiptId ? ` · receipt ${question.answerReceiptId}` : ""}</p>}{question.status === "open" && onQaQuestion && !readOnly && <div className="development-qa-answer"><textarea rows={2} value={qaAnswers[question.id] || ""} onChange={event => setQaAnswers(current => ({ ...current, [question.id]: event.target.value }))} placeholder="输入带回执的回答"/><button type="button" className="secondary-button" disabled={!qaAnswers[question.id]?.trim()} onClick={() => void onQaQuestion(question, { status: "answered", answer: qaAnswers[question.id].trim(), targetForkDigest: question.targetForkDigest })}>记录回答</button></div>}</article>)}</div>}
      {!!qaBlockers.length && <div className="development-qa-blockers"><strong>QA 阻塞</strong>{qaBlockers.map(blocker => <article key={blocker.id}><StatusBadge status={blocker.status}/><span>{blocker.summary}</span><CardMeta id={blocker.id}/></article>)}</div>}
      {onQaRerun && !readOnly && <button type="button" className="primary-button" onClick={() => void onQaRerun(qaVerification)}>重新运行验收</button>}
    </div>;
  };

  const hasOffline = data.stage === "offline" || data.stage === "unavailable";
  const hasStale = data.stage === "stale";
  return <section className="page development-page" aria-label={local("项目开发") } data-read-only={readOnly || undefined} data-mobile-detail={mobileDetailOpen || undefined}>
    <header className="development-heading">
      <div><p className="development-eyebrow">{local("前端编排 · 项目开发")}</p><h1>{data.projectName || local("未命名项目")}</h1><p>{data.projectDescription || local("从工作项到代码、验证和发布的项目研发视图")}</p></div>
      <div className="development-heading-meta"><StatusBadge status={data.stage || "active"}/>{readOnly && <span className="development-readonly-note">{local("只读")}</span>}</div>
    </header>
    {readOnly && <div className="development-notice" role="note">{local("生产配置和生产数据仅可查看")}</div>}
    {hasOffline && <div className="development-notice development-notice-warning" role="status"><strong>{local("项目数据当前离线或不可用")}</strong><span>{local("以下内容可能已过期，请恢复连接后重新检查状态")}</span></div>}
    {hasStale && <div className="development-notice development-notice-warning" role="status"><strong>{local("项目数据可能已过期")}</strong><span>{local("请重新加载项目投影后再进行决策")}</span></div>}
    <nav className="development-tabs" role="tablist" aria-label={local("项目开发导航")}>
      {tabs.map(item => <button key={item} type="button" role="tab" aria-selected={section === item} className={section === item ? "active" : ""} onClick={() => selectSection(item)}>{sectionLabel[item]}{item !== "overview" && <span>{sectionCounts[item]}</span>}</button>)}
    </nav>
    {section === "overview" && <div className="development-overview">
      <div className="development-stat-grid">{[
        ["工作项", workItems.length, "work-items"], ["仓库", repositories.length, "repositories"], ["Professor", professors.length, "professors"], ["Action", actions.length, "actions"],
        ["Research", researchTasks.length + researchReports.length, "research"], ["Factory", factorySandboxes.length + factoryCandidates.length, "factory"], ["发布", releaseCandidates.length + releasePublications.length, "release"], ["SSH Machine", sshMachines.length + sshTransfers.length, "ssh"],
      ].map(([label, count, target]) => <button type="button" key={String(target)} className="development-stat-card" onClick={() => selectSection(target as Section)}><small>{label}</small><strong>{count}</strong><span>{local("查看详情")}</span></button>)}</div>
      <div className="development-overview-grid">
        <section className="development-panel"><SectionHeader title={local("工作项") } count={workItems.length} onView={() => selectSection("work-items")}/>{renderWorkItems(5)}</section>
        <section className="development-panel"><SectionHeader title={local("代码仓库") } count={repositories.length} onView={() => selectSection("repositories")}/>{renderRepositories(4)}</section>
        <section className="development-panel"><SectionHeader title={local("环境") } count={environments.length} onView={() => selectSection("environments")}/>{renderEnvironments()}</section>
        <section className="development-panel"><SectionHeader title={local("Professor") } count={professors.length} onView={() => selectSection("professors")}/>{renderProfessors(4)}</section>
        <section className="development-panel"><SectionHeader title={local("Professor 组") } count={groups.length} onView={() => selectSection("groups")}/>{renderGroups()}</section>
        <section className="development-panel"><SectionHeader title={local("提示词") } count={prompts.length} onView={() => selectSection("prompts")}/>{renderPrompts()}</section>
        <section className="development-panel"><SectionHeader title={local("Skills") } count={skills.length} onView={() => selectSection("skills")}/>{renderSkills()}</section>
        <section className="development-panel"><SectionHeader title={local("订阅") } count={subscriptions.length} onView={() => selectSection("subscriptions")}/>{renderSubscriptions()}</section>
        <section className="development-panel"><SectionHeader title={local("MAO Action") } count={actions.length} onView={() => selectSection("actions")}/>{renderActions(4)}</section>
        <section className="development-panel"><SectionHeader title={local("专家会议") } count={meetings.length} onView={() => selectSection("meetings")}/>{renderMeetings(4)}</section>
        <section className="development-panel"><SectionHeader title={local("晋升证明") } count={promotionProofs.length} onView={() => selectSection("proofs")}/>{renderProofs()}</section>
        <section className="development-panel"><SectionHeader title={local("阻塞与待处理") } count={blockers.length + rebindTasks.length} onView={() => selectSection("blockers")}/>{renderBlockers()}</section>
        <section className="development-panel"><SectionHeader title={local("QA/Verification") } count={qaVerification ? 1 : 0} onView={() => selectSection("qa-verification")}/>{renderQaVerification()}</section>
        <section className="development-panel"><SectionHeader title={local("Research Professor") } count={researchTasks.length + researchReports.length} onView={() => selectSection("research")}/>{renderResearch()}</section>
        <section className="development-panel"><SectionHeader title={local("Factory Systems") } count={factorySandboxes.length + factoryCandidates.length} onView={() => selectSection("factory")}/>{renderFactory()}</section>
        <section className="development-panel"><SectionHeader title={local("自动发布") } count={releaseCandidates.length + releasePublications.length} onView={() => selectSection("release")}/>{renderRelease()}</section>
        <section className="development-panel"><SectionHeader title={local("SSH Machine") } count={sectionCounts.ssh} onView={() => selectSection("ssh")}/>{renderSsh()}</section>
        <section className="development-panel"><SectionHeader title={local("评论与评审") } count={sectionCounts.reviews} onView={() => selectSection("reviews")}/>{renderReviews()}</section>
      </div>
      <section className="development-panel"><SectionHeader title={local("最近审计") } count={audit.length} onView={() => selectSection("audit")}/>{renderAudit(5)}</section>
    </div>}
    {section !== "overview" && <div className="development-mobile-detail-header"><button type="button" onClick={() => selectSection("overview")}>{local("返回概览")}</button><strong>{sectionLabel[section]}</strong><span>{local("项目开发详情")}</span></div>}
    {section === "work-items" && <section className="development-panel development-single-panel"><SectionHeader title={local("工作项") } count={workItems.length}/>{renderWorkItems()}</section>}
    {section === "repositories" && <section className="development-panel development-single-panel"><SectionHeader title={local("代码仓库") } count={repositories.length}/>{renderRepositories()}</section>}
    {section === "environments" && <section className="development-panel development-single-panel"><SectionHeader title={local("环境") } count={environments.length}/>{renderEnvironments()}</section>}
    {section === "professors" && <section className="development-panel development-single-panel"><SectionHeader title={local("Professor") } count={professors.length}/>{renderProfessors()}</section>}
    {section === "groups" && <section className="development-panel development-single-panel"><SectionHeader title={local("Professor 组") } count={groups.length}/>{renderGroups()}</section>}
    {section === "prompts" && <section className="development-panel development-single-panel"><SectionHeader title={local("提示词") } count={prompts.length}/>{renderPrompts()}</section>}
    {section === "skills" && <section className="development-panel development-single-panel"><SectionHeader title={local("Skills") } count={skills.length}/>{renderSkills()}</section>}
    {section === "subscriptions" && <section className="development-panel development-single-panel"><SectionHeader title={local("订阅") } count={subscriptions.length}/>{renderSubscriptions()}</section>}
    {section === "actions" && <section className="development-panel development-single-panel"><SectionHeader title={local("MAO Action") } count={actions.length}/>{renderActions()}</section>}
    {section === "meetings" && <section className="development-panel development-single-panel"><SectionHeader title={local("专家会议") } count={meetings.length}/>{renderMeetings()}</section>}
    {section === "proofs" && <section className="development-panel development-single-panel"><SectionHeader title={local("晋升证明") } count={promotionProofs.length}/>{renderProofs()}</section>}
    {section === "blockers" && <section className="development-panel development-single-panel"><SectionHeader title={local("阻塞与待处理") } count={blockers.length + rebindTasks.length}/>{renderBlockers()}</section>}
    {section === "audit" && <section className="development-panel development-single-panel"><SectionHeader title={local("审计记录") } count={audit.length}/>{renderAudit()}</section>}
    {section === "qa-verification" && <section className="development-panel development-single-panel"><SectionHeader title={local("QA/Verification") } count={qaVerification ? 1 : 0}/>{renderQaVerification()}</section>}
    {section === "research" && <section className="development-panel development-single-panel"><SectionHeader title={local("Research Professor") } count={sectionCounts.research}/>{renderResearch()}</section>}
    {section === "factory" && <section className="development-panel development-single-panel"><SectionHeader title={local("Factory Systems") } count={sectionCounts.factory}/>{renderFactory()}</section>}
    {section === "release" && <section className="development-panel development-single-panel"><SectionHeader title={local("自动发布") } count={sectionCounts.release}/>{renderRelease()}</section>}
    {section === "ssh" && <section className="development-panel development-single-panel"><SectionHeader title={local("SSH Machine") } count={sectionCounts.ssh}/>{renderSsh()}</section>}`r`n    {section === "reviews" && <section className="development-panel development-single-panel"><SectionHeader title={local("评论与评审") } count={sectionCounts.reviews}/>{renderReviews()}</section>}
    {!workItems.length && !repositories.length && !environments.length && !professors.length && !groups.length && !prompts.length && !skills.length && !subscriptions.length && !actions.length && !meetings.length && !promotionProofs.length && !blockers.length && !rebindTasks.length && !audit.length && !researchTasks.length && !factorySandboxes.length && !releaseCandidates.length && !comments.length && !reviewCycles.length && !reviews.length && !reworkReviewTasks.length && !humanReviewBlockers.length && !sshMachines.length && !sshTransfers.length && !sshCalls.length && <div className="development-first-run" role="status"><strong>{local("项目开发视图已准备就绪")}</strong><span>{empty} · {local("连接项目数据后，这里会显示工作项、仓库、环境和 Agent 活动")}</span></div>}
  </section>;
}


