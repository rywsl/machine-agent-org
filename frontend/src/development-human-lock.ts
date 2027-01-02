import type { DevelopmentHumanLockSummary, DevelopmentPageData } from "./components/DevelopmentPage";

export type LockTarget = {
  projectId: string;
  subjectId: string;
  subjectType: string;
  subjectRevision: number;
  reviewCycleId?: string;
  lockId: string;
  matchedLockIds: string[];
  inherited: boolean;
  approved: boolean;
  snapshotDigest: string;
};

export type LockReceipt = {
  id: string;
  lockId: string;
  principalId: string;
  principalKind: string;
  subjectId: string;
  subjectRevision: number;
  reviewCycleId?: string;
  reason: string;
  decision: string;
  digest: string;
  createdAt: string;
};

export type LockSelector = "subject" | "project" | "project_item_type" | "label" | "repository" | "parent" | "subscription" | "platform";

export function developmentLockProjection(payload: Record<string, unknown>, projectId: string) {
  function rows(key: string, alternate: string) {
    const values = payload[key] ?? payload[alternate];
    if (!Array.isArray(values)) return [];
    return values.filter(row => row && typeof row === "object" && !Array.isArray(row))
      .map(row => ({ ...row.payload, ...row }))
      .filter(row => (!row.projectId || row.projectId === projectId) && (!row.project_id || row.project_id === projectId));
  }
  const principal = payload.principal as { id?: string; kind?: string; role?: string; canManagePlatformLocks?: boolean } | undefined;
  return {
    principalId: principal?.id,
    principalKind: principal?.id && principal.role ? principal.kind : undefined,
    principalRole: principal?.role,
    canManagePlatformLocks: principal?.canManagePlatformLocks === true,
    humanLocks: rows("humanLocks", "human_locks").map(row => ({
      ...row, id: row.id ?? row.lockId, lockId: row.lockId ?? row.lock_id ?? row.id,
      selectorType: row.selectorType ?? row.selector_type, subjectType: row.subjectType ?? row.subject_type,
      subjectId: row.subjectId ?? row.subject_id, enabled: row.enabled !== false && row.enabled !== 0,
      createdByPrincipalId: row.createdByPrincipalId ?? row.created_by_principal_id,
      createdByPrincipalKind: row.createdByPrincipalKind ?? row.created_by_principal_kind,
      auditReceiptId: row.auditReceiptId ?? row.audit_receipt_id, expiresAt: row.expiresAt ?? row.expires_at,
    })),
    humanLockActionRequests: rows("humanLockActionRequests", "human_lock_action_requests").map(row => ({
      ...row, id: row.id ?? row.actionRequestId, status: row.status ?? "unknown",
    })),
    humanLockReceipts: rows("humanLockReceipts", "human_lock_receipts").map(row => ({ ...row, id: row.id ?? row.receiptId })),
    // An absent target list from an older host grants no decision capability.
    humanLockTargets: rows("humanLockTargets", "human_lock_targets").filter(row =>
      row.projectId === projectId && typeof row.approved === "boolean" && typeof row.inherited === "boolean" &&
      row.subjectType && row.subjectId && Number.isSafeInteger(row.subjectRevision) &&
      row.subjectRevision > 0 && row.lockId && row.snapshotDigest && Array.isArray(row.matchedLockIds) && row.matchedLockIds.includes(row.lockId)),
  } satisfies Partial<DevelopmentPageData>;
}

export function humanLockRule(data: DevelopmentPageData, scope: LockSelector, value: string, reason: string) {
  const { projectId } = data;
  if (!projectId || !reason.trim() || (scope !== "project" && !value.trim())) throw new Error("请选择锁定范围并填写原因");
  if (scope === "platform") {
    if (!data.canManagePlatformLocks) throw new Error("没有平台规则权限");
    return { selectorType: scope, selector: { platform: "mao", itemType: value }, reason: reason.trim() };
  }
  const base = { projectId, selectorType: scope, reason: reason.trim() };
  if (scope === "subject") {
    const item = data.workItems?.find(item => item.id === value);
    if (!item) throw new Error("工作项已变化，请重新选择");
    const subject = { subjectType: item.type, subjectId: item.id };
    return { ...base, ...subject, selector: { ...subject, projectId } };
  }
  if (scope === "project") return { ...base, selector: { projectId } };
  const key = { project_item_type: "itemType", label: "label", repository: "repositoryId", parent: "parentId", subscription: "subscriptionId" }[scope];
  return { ...base, selector: { projectId, [key]: value.trim() } };
}

export function decisionContext(lock: DevelopmentHumanLockSummary, target: LockTarget) {
  if ((lock.lockId ?? lock.id) !== target.lockId || (lock.projectId && lock.projectId !== target.projectId) ||
      !Number.isSafeInteger(Number(lock.revision)) || Number(lock.revision) < 1) {
    throw new Error("锁与评审对象不匹配");
  }
  return {
    projectId: target.projectId, subjectType: target.subjectType, subjectId: target.subjectId,
    subjectRevision: target.subjectRevision, reviewCycleId: target.reviewCycleId,
    expectedRevision: Number(lock.revision), snapshotDigest: target.snapshotDigest,
  };
}
