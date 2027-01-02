import { createHash } from "node:crypto";

export const developmentWorkItemTypes = ["epic", "feature", "user_story", "task", "sub_task"] as const;
export type DevelopmentWorkItemType = typeof developmentWorkItemTypes[number];
export const developmentWorkItemStatuses = ["suspend", "todo", "in_progress", "review", "done", "failed", "cancelled"] as const;
export type DevelopmentWorkItemStatus = typeof developmentWorkItemStatuses[number];
export const developmentDomainTypes = ["business", "product", "creative", "technical", "mixed", "unknown"] as const;
export type DevelopmentDomainType = typeof developmentDomainTypes[number];

const parentType: Record<DevelopmentWorkItemType, DevelopmentWorkItemType | undefined> = {
  epic: undefined,
  feature: "epic",
  user_story: "feature",
  task: "user_story",
  sub_task: "task",
};

export type DevelopmentWorkItem = {
  id: string;
  projectId: string;
  parentId?: string;
  type: DevelopmentWorkItemType;
  title: string;
  description: string;
  status: DevelopmentWorkItemStatus;
  labels: string[];
  priority: number;
  repositoryIds: string[];
  assigneeProfessorId?: string;
  assigneeGroupId?: string;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  domainType?: DevelopmentDomainType;
};

export type WorkItemGraphErrorCode =
  | "duplicate_id" | "missing_parent" | "cross_project_parent" | "wrong_parent_type" | "cycle" | "invalid_root";
export type WorkItemGraphError = { code: WorkItemGraphErrorCode; itemId: string; parentId?: string };

export function validateDevelopmentWorkItemGraph(items: readonly DevelopmentWorkItem[]): WorkItemGraphError[] {
  const errors: WorkItemGraphError[] = [];
  const byId = new Map<string, DevelopmentWorkItem>();
  for (const item of items) {
    if (byId.has(item.id)) errors.push({ code: "duplicate_id", itemId: item.id });
    else byId.set(item.id, item);
  }
  for (const item of items) {
    const expectedParent = parentType[item.type];
    if (!item.parentId) {
      if (expectedParent) errors.push({ code: "invalid_root", itemId: item.id });
      continue;
    }
    const parent = byId.get(item.parentId);
    if (!parent) {
      errors.push({ code: "missing_parent", itemId: item.id, parentId: item.parentId });
      continue;
    }
    if (parent.projectId !== item.projectId) errors.push({ code: "cross_project_parent", itemId: item.id, parentId: item.parentId });
    if (parent.type !== expectedParent) errors.push({ code: "wrong_parent_type", itemId: item.id, parentId: item.parentId });
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      errors.push({ code: "cycle", itemId: id });
      return;
    }
    visiting.add(id);
    const parentId = byId.get(id)?.parentId;
    if (parentId && byId.has(parentId)) visit(parentId);
    visiting.delete(id);
    visited.add(id);
  };
  for (const item of items) visit(item.id);
  return errors;
}

export function assertDevelopmentWorkItemGraph(items: readonly DevelopmentWorkItem[]): void {
  const errors = validateDevelopmentWorkItemGraph(items);
  if (errors.length) throw new Error(`DEVELOPMENT_WORK_ITEM_GRAPH_INVALID:${JSON.stringify(errors)}`);
}

export type WorkItemTransitionActor = {
  kind: "user" | "foreman" | "professor" | "system" | "expert_meeting";
  id: string;
  meetingApproved?: boolean;
  reason?: string;
};

export type WorkItemTransitionEvent = {
  workItemId: string;
  from: DevelopmentWorkItemStatus;
  to: DevelopmentWorkItemStatus;
  actor: WorkItemTransitionActor;
  manualOverride: boolean;
  revision: number;
  domainTypes?: DevelopmentDomainType[];
  creativeVision?: boolean;
  at: string;
};

const transitionTargets: Record<DevelopmentWorkItemStatus, readonly DevelopmentWorkItemStatus[]> = {
  suspend: ["todo", "cancelled"],
  todo: ["in_progress", "cancelled"],
  in_progress: ["review", "failed", "cancelled"],
  review: ["done", "failed", "in_progress", "cancelled"],
  done: [],
  failed: ["todo", "cancelled"],
  cancelled: [],
};

function allowedSuspendToTodo(actor: WorkItemTransitionActor): boolean {
  return actor.kind === "user" || actor.kind === "foreman" || actor.kind === "expert_meeting" && actor.meetingApproved === true;
}

export function transitionDevelopmentWorkItem(
  item: DevelopmentWorkItem,
  to: DevelopmentWorkItemStatus,
  actor: WorkItemTransitionActor,
  expectedRevision: number,
  at: string,
): { item: DevelopmentWorkItem; event: WorkItemTransitionEvent } {
  if (item.revision !== expectedRevision) throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT");
  if (item.status === to) throw new Error("DEVELOPMENT_WORK_ITEM_NOOP");
  if (!transitionTargets[item.status].includes(to)) throw new Error("DEVELOPMENT_WORK_ITEM_TRANSITION_INVALID");
  if (item.status === "suspend" && to === "todo" && !allowedSuspendToTodo(actor)) {
    throw new Error("DEVELOPMENT_WORK_ITEM_TODO_REQUIRES_REVIEW");
  }
  const manualOverride = item.status === "suspend" && to === "todo" && (actor.kind === "user" || actor.kind === "foreman");
  if (manualOverride && !actor.reason?.trim()) throw new Error("DEVELOPMENT_WORK_ITEM_OVERRIDE_REASON_REQUIRED");
  const next = { ...item, status: to, revision: item.revision + 1, updatedAt: at };
  return { item: next, event: { workItemId: item.id, from: item.status, to, actor, manualOverride, revision: next.revision, at } };
}

export function createDevelopmentWorkItem(input: {
  id: string; projectId: string; parentId?: string; type: DevelopmentWorkItemType; title: string; description?: string;
  labels?: string[]; priority?: number; repositoryIds?: string[]; domainType?: DevelopmentDomainType; createdBy: string; at: string;
}): DevelopmentWorkItem {
  return {
    id: input.id, projectId: input.projectId, ...(input.parentId ? { parentId: input.parentId } : {}), type: input.type,
    title: input.title, description: input.description ?? "", status: "suspend", labels: [...new Set(input.labels ?? [])],
    priority: input.priority ?? 0, repositoryIds: [...new Set(input.repositoryIds ?? [])], revision: 1,
    createdBy: input.createdBy, createdAt: input.at, updatedAt: input.at,
    // Ordinary authored work is business work unless the host explicitly
    // classifies it as another domain. Unknown remains available for imported
    // records that carry that explicit classification.
    domainType: input.domainType ?? "business",
  };
}

export type ProfessorSubscription = {
  id: string;
  professorId?: string;
  groupId?: string;
  projectId?: string;
  types?: DevelopmentWorkItemType[];
  statuses?: DevelopmentWorkItemStatus[];
  labels?: string[];
  repositoryIds?: string[];
  eventTypes?: string[];
  enabled: boolean;
  priority: number;
  revision: number;
  domainTypes?: DevelopmentDomainType[];
  creativeVision?: boolean;
  scheduling?: {
    skillId: string;
    skillVersion?: string;
    skillDigest?: string;
    eventTypes?: string[];
    priority?: number;
    cooldownSeconds?: number;
    maxConcurrent?: number;
    enabled?: boolean;
    deferStatuses?: string[];
  };
};

export function matchesProfessorSubscription(
  item: DevelopmentWorkItem,
  subscription: ProfessorSubscription,
  eventType?: string,
): boolean {
  if (!subscription.enabled) return false;
  if (subscription.projectId && subscription.projectId !== item.projectId) return false;
  if (subscription.types?.length && !subscription.types.includes(item.type)) return false;
  if (subscription.statuses?.length && !subscription.statuses.includes(item.status)) return false;
  if (subscription.labels?.length && !subscription.labels.every(label => item.labels.includes(label))) return false;
  if (subscription.repositoryIds?.length && !subscription.repositoryIds.some(id => item.repositoryIds.includes(id))) return false;
  if (subscription.eventTypes?.length && (!eventType || !subscription.eventTypes.includes(eventType))) return false;
  return true;
}

export type DevelopmentWorkItemClaim = {
  id: string;
  workItemId: string;
  subscriptionId: string;
  professorId?: string;
  groupId?: string;
  leaseToken: string;
  idempotencyKey: string;
  claimedAt: string;
  expiresAt: string;
};

const claimDigest = (value: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

export function workItemSubscriptionIdempotencyKey(subscriptionId: string, workItemId: string, eventType = "work_item.todo", workItemRevision = 1): string {
  // Preserve the original v1 key. A new approved revision can be claimed
  // independently without rewriting the terminal receipt of its predecessor.
  if (!Number.isSafeInteger(workItemRevision) || workItemRevision < 1) throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_INVALID");
  return `development-claim:${claimDigest([subscriptionId, workItemId, eventType, ...(workItemRevision === 1 ? [] : [workItemRevision])])}`;
}

export function createDevelopmentWorkItemClaim(input: {
  id: string; workItemId: string; subscription: ProfessorSubscription; leaseToken: string;
  claimedAt: string; expiresAt: string; eventType?: string; workItemRevision?: number;
}): DevelopmentWorkItemClaim {
  if (!input.leaseToken.trim() || input.expiresAt <= input.claimedAt) throw new Error("DEVELOPMENT_CLAIM_LEASE_INVALID");
  if (!input.subscription.professorId && !input.subscription.groupId) throw new Error("DEVELOPMENT_CLAIM_OWNER_REQUIRED");
  return {
    id: input.id, workItemId: input.workItemId, subscriptionId: input.subscription.id,
    ...(input.subscription.professorId ? { professorId: input.subscription.professorId } : {}),
    ...(input.subscription.groupId ? { groupId: input.subscription.groupId } : {}), leaseToken: input.leaseToken,
    idempotencyKey: workItemSubscriptionIdempotencyKey(input.subscription.id, input.workItemId, input.eventType, input.workItemRevision),
    claimedAt: input.claimedAt, expiresAt: input.expiresAt,
  };
}

export function claimLeaseActive(claim: Pick<DevelopmentWorkItemClaim, "expiresAt">, now: string): boolean {
  return claim.expiresAt > now;
}
