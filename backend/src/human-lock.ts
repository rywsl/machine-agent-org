import { canonicalBytes, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";

export const humanLockSelectorTypes = ["subject", "project", "item_type", "project_item_type", "label", "repository", "parent", "subscription", "platform"] as const;
export type HumanLockSelectorType = typeof humanLockSelectorTypes[number];
export type HumanLockSubjectType = "epic" | "feature" | "user_story" | "task" | "sub_task" | "pr" | "factory_candidate" | "release_candidate" | "qa_acceptance" | "design_document" | "research_report" | "skill" | "other";

export type HumanPrincipal = { principalId: string; principalKind: string };
export type HumanLockSelector = {
  projectId?: string;
  subjectType?: HumanLockSubjectType;
  subjectId?: string;
  itemType?: string;
  label?: string;
  repositoryId?: string;
  parentId?: string;
  subscriptionId?: string;
  platform?: string;
};

export type HumanLock = {
  lockId: string;
  projectId?: string;
  selectorType: HumanLockSelectorType;
  selector: HumanLockSelector;
  subjectType?: HumanLockSubjectType;
  subjectId?: string;
  enabled: boolean;
  reason: string;
  createdByPrincipalId: string;
  createdByPrincipalKind: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  digest: string;
  expiresAt?: string;
  auditReceiptId: string;
};

export type HumanLockSubjectContext = HumanLockSelector & {
  projectId: string;
  subjectType: HumanLockSubjectType;
  subjectId: string;
  repositoryIds?: readonly string[];
  subscriptionIds?: readonly string[];
  ancestorIds?: readonly string[];
  ancestorContexts?: readonly HumanLockSubjectContext[];
};

export type HumanLockResolution = {
  locked: boolean;
  lock?: HumanLock;
  matchedLocks: HumanLock[];
  inherited: boolean;
  specificity: number;
  snapshotDigest: string;
};

export type HumanLockDecision = "human_approved" | "human_rejected" | "rework_requested" | "qa_review_requested" | "expert_review_requested" | "expert_modify_requested" | "override" | "unlocked";
export type HumanLockDecisionReceipt = {
  receiptId: string;
  lockId: string;
  principalId: string;
  principalKind: "human";
  subjectId: string;
  subjectRevision: number;
  reviewCycleId?: string;
  reviewerForkDigest?: string;
  criteriaDigest?: string;
  decision: HumanLockDecision;
  reason: string;
  recommendationCommentIds: string[];
  previousRevision?: number;
  nextRevision?: number;
  createdAt: string;
  digest: string;
};

const selectorSet = new Set<string>(humanLockSelectorTypes);
const text = (value: unknown, code: string, max = 1024): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(code);
  return value.trim();
};
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const nowDefault = () => new SystemClock().now().toISOString();
const omitUndefined = <T extends Record<string, unknown>>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

export function isHumanPrincipal(principal: HumanPrincipal): boolean {
  return typeof principal?.principalId === "string" && !!principal.principalId.trim() && principal.principalKind.toLowerCase() === "human";
}

export function assertHumanPrincipal(principal: HumanPrincipal): asserts principal is HumanPrincipal & { principalKind: "human" } {
  if (!isHumanPrincipal(principal)) throw new Error("HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED");
}

function validateSelector(selectorType: HumanLockSelectorType, selector: HumanLockSelector): void {
  if (!selectorSet.has(selectorType)) throw new Error("HUMAN_LOCK_SELECTOR_TYPE_INVALID");
  if (!selector || typeof selector !== "object") throw new Error("HUMAN_LOCK_SELECTOR_REQUIRED");
  const required: Record<string, keyof HumanLockSelector> = {
    subject: "subjectId", project: "projectId", item_type: "itemType", project_item_type: "itemType",
    label: "label", repository: "repositoryId", parent: "parentId", subscription: "subscriptionId", platform: "platform",
  };
  const key = required[selectorType];
  if (key && !selector[key]) throw new Error("HUMAN_LOCK_SELECTOR_VALUE_REQUIRED");
  if (selectorType === "subject" && !selector.subjectType) throw new Error("HUMAN_LOCK_SUBJECT_TYPE_REQUIRED");
}

export function createHumanLock(input: {
  lockId?: string;
  projectId?: string;
  selectorType: HumanLockSelectorType;
  selector: HumanLockSelector;
  subjectType?: HumanLockSubjectType;
  subjectId?: string;
  enabled?: boolean;
  reason: string;
  createdBy: HumanPrincipal;
  createdAt?: string;
  revision?: number;
  expiresAt?: string;
  auditReceiptId?: string;
}): HumanLock {
  assertHumanPrincipal(input.createdBy);
  validateSelector(input.selectorType, input.selector);
  const reason = text(input.reason, "HUMAN_LOCK_REASON_REQUIRED", 4_000);
  const createdByPrincipalId = text(input.createdBy.principalId, "HUMAN_LOCK_PRINCIPAL_REQUIRED");
  const createdByPrincipalKind = text(input.createdBy.principalKind, "HUMAN_LOCK_PRINCIPAL_KIND_REQUIRED");
  const createdAt = input.createdAt ?? nowDefault();
  const revision = input.revision ?? 1;
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("HUMAN_LOCK_REVISION_INVALID");
  const lockId = input.lockId ?? `human-lock:${randomUuid()}`;
  const payload = omitUndefined({ lockId, projectId: input.projectId, selectorType: input.selectorType, selector: input.selector, subjectType: input.subjectType, subjectId: input.subjectId, enabled: input.enabled !== false, reason, createdByPrincipalId, createdByPrincipalKind, createdAt, revision, expiresAt: input.expiresAt });
  return { ...payload, digest: digest(payload), auditReceiptId: input.auditReceiptId ?? `human-lock-receipt:${randomUuid()}`, updatedAt: createdAt };
}

function active(lock: HumanLock, at: string): boolean {
  return lock.enabled && (!lock.expiresAt || lock.expiresAt > at);
}

function matches(lock: HumanLock, context: HumanLockSubjectContext): boolean {
  const selector = lock.selector;
  if (selector.projectId && selector.projectId !== context.projectId) return false;
  if (selector.subjectType && selector.subjectType !== context.subjectType) return false;
  if (selector.itemType && selector.itemType !== context.itemType && selector.itemType !== context.subjectType) return false;
  if (lock.projectId && lock.projectId !== context.projectId) return false;
  if (lock.subjectType && lock.subjectType !== context.subjectType) return false;
  if (lock.subjectId && lock.subjectId !== context.subjectId) return false;
  switch (lock.selectorType) {
    case "subject": return selector.subjectId === context.subjectId && (!selector.subjectType || selector.subjectType === context.subjectType);
    case "project": return selector.projectId === context.projectId || lock.projectId === context.projectId;
    case "item_type": return selector.itemType === context.itemType || selector.itemType === context.subjectType;
    case "project_item_type": return (selector.projectId ?? lock.projectId) === context.projectId && (selector.itemType === context.itemType || selector.itemType === context.subjectType);
    case "label": return !!selector.label && (context.label === selector.label || !!context.label && context.label.split(",").map(v => v.trim()).includes(selector.label));
    case "repository": return selector.repositoryId === context.repositoryId || !!context.repositoryIds?.includes(String(selector.repositoryId));
    case "parent": return selector.parentId === context.parentId || !!context.ancestorIds?.includes(String(selector.parentId));
    case "subscription": return selector.subscriptionId === context.subscriptionId || !!context.subscriptionIds?.includes(String(selector.subscriptionId));
    case "platform": return !selector.platform || selector.platform === context.platform;
  }
}

function specificity(lock: HumanLock): number {
  if (lock.selectorType === "subject" || lock.subjectId) return 100;
  if (lock.projectId && ["parent","subscription"].includes(lock.selectorType)) return 90;
  if (lock.selectorType === "project_item_type" || lock.projectId && lock.selectorType === "item_type") return 80;
  if (lock.projectId && ["item_type", "label", "repository", "parent", "subscription"].includes(lock.selectorType)) return 70;
  if (["label", "repository", "parent", "subscription"].includes(lock.selectorType)) return 60;
  if (lock.selectorType === "platform") return 10;
  return 50;
}

export function resolveHumanLock(rules: readonly HumanLock[], context: HumanLockSubjectContext, at = nowDefault()): HumanLockResolution {
  const direct = rules.filter(rule => active(rule, at) && matches(rule, context));
  const inherited = (context.ancestorContexts ?? []).flatMap(parent => resolveHumanLock(rules, parent, at).matchedLocks).filter(rule => active(rule, at));
  const matchedLocks = [...new Map([...direct, ...inherited].map(rule => [rule.lockId, rule])).values()];
  matchedLocks.sort((a, b) => specificity(b) - specificity(a) || b.revision - a.revision || a.lockId.localeCompare(b.lockId));
  const lock = matchedLocks[0];
  return { locked: !!lock, ...(lock ? { lock } : {}), matchedLocks, inherited: !!lock && !direct.some(item => item.lockId === lock.lockId), specificity: lock ? specificity(lock) : 0, snapshotDigest: digest(matchedLocks.map(item => ({ lockId: item.lockId, revision: item.revision, digest: item.digest }))) };
}

export function assertHumanLockSnapshotFresh(snapshotDigest: string, rules: readonly HumanLock[], context: HumanLockSubjectContext, at = nowDefault()): HumanLockResolution {
  const resolution = resolveHumanLock(rules, context, at);
  if (snapshotDigest !== resolution.snapshotDigest) throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
  return resolution;
}

export function assertHumanLockAllowsDecision(resolution: HumanLockResolution, decision: string, principal: HumanPrincipal): void {
  if (!resolution.locked) return;
  if (decision === "accepted" || decision === "approved" || decision === "published") throw new Error("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
  if (decision === "human_approved" || decision === "human_rejected") assertHumanPrincipal(principal);
}

export function createHumanLockDecisionReceipt(input: Omit<HumanLockDecisionReceipt, "receiptId" | "principalId" | "principalKind" | "createdAt" | "digest"> & { principal: HumanPrincipal; createdAt?: string; receiptId?: string }): HumanLockDecisionReceipt {
  assertHumanPrincipal(input.principal);
  const reason = text(input.reason, "HUMAN_LOCK_REASON_REQUIRED", 4_000);
  if (!Number.isSafeInteger(input.subjectRevision) || input.subjectRevision < 1) throw new Error("HUMAN_LOCK_SUBJECT_REVISION_INVALID");
  const createdAt = input.createdAt ?? nowDefault();
  const receiptId = input.receiptId ?? `human-lock-decision:${randomUuid()}`;
  const payload = omitUndefined({ receiptId, lockId: text(input.lockId, "HUMAN_LOCK_ID_REQUIRED"), principalId: input.principal.principalId, principalKind: "human" as const, subjectId: text(input.subjectId, "HUMAN_LOCK_SUBJECT_ID_REQUIRED"), subjectRevision: input.subjectRevision, reviewCycleId: input.reviewCycleId, reviewerForkDigest: input.reviewerForkDigest, criteriaDigest: input.criteriaDigest, decision: input.decision, reason, recommendationCommentIds: [...input.recommendationCommentIds], previousRevision: input.previousRevision, nextRevision: input.nextRevision, createdAt });
  return { ...payload, digest: digest(payload) };
}

export function updateHumanLock(previous: HumanLock, input: { enabled?: boolean; reason?: string; expiresAt?: string; actor: HumanPrincipal; expectedRevision?: number; updatedAt?: string }): HumanLock {
  assertHumanPrincipal(input.actor);
  if (input.expectedRevision !== undefined && input.expectedRevision !== previous.revision) throw new Error("HUMAN_LOCK_REVISION_CONFLICT");
  const enabled = input.enabled ?? previous.enabled;
  const reason = input.reason === undefined ? previous.reason : text(input.reason, "HUMAN_LOCK_REASON_REQUIRED", 4_000);
  const updatedAt = input.updatedAt ?? nowDefault();
  const payload = omitUndefined({ ...previous, enabled, reason, expiresAt: input.expiresAt ?? previous.expiresAt, revision: previous.revision + 1, updatedAt, digest: undefined });
  return { ...payload, digest: digest(payload) } as HumanLock;
}

