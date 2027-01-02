import {
  claimLeaseActive,
  createDevelopmentWorkItemClaim,
  matchesProfessorSubscription,
  workItemSubscriptionIdempotencyKey,
  type DevelopmentWorkItem,
  type DevelopmentWorkItemClaim,
  type ProfessorSubscription,
} from "./development-work-items";
import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import type { Clock } from "./legacy/foundation";
import { persistedDevelopmentWorkItem, resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
export { persistedDevelopmentWorkItem } from "./human-lock-context";
import type { ProfessorClaimWorker } from "./professor-claim-worker";
import { createForemanSchedulingSnapshot, saveForemanSchedulingSnapshot } from "./scheduling-snapshot";
import { subscriptionSkillSchedulingMetadata, skillSchedulingMetadataDigest } from "./skill-scheduling-metadata";
import { domainRoutingSkipReason } from "./development-domain-routing";

export type SubscriptionDispatchEvent = {
  type: string;
  workItem: DevelopmentWorkItem;
  at?: string;
};

export type SubscriptionDispatchResult = {
  eventType: string;
  claims: DevelopmentWorkItemClaim[];
  existing: DevelopmentWorkItemClaim[];
  skipped: Array<{ subscriptionId: string; reason: string }>;
};

type StoredClaim = PersistedEntity & {
  payload: Partial<DevelopmentWorkItemClaim> & { claimKey?: string; leaseUntil?: string; eventType?: string };
};


function asSubscription(entity: PersistedEntity): ProfessorSubscription {
  const subscription = entity.payload as Omit<ProfessorSubscription, "id">;
  return { ...subscription, id: entity.id, enabled: subscription.enabled && (!entity.status || entity.status === "active") };
}

/** Never use a claim, meeting or request body as evidence of human approval. */
export async function workItemAutomationGate(
  repository: ProfessorDevelopmentRepository,
  item: DevelopmentWorkItem,
  at: string,
  subscriptionId?: string,
  proposed = false,
) {
  const resolution = await resolveStoredHumanLock(repository, {
    projectId: item.projectId, subjectType: item.type, subjectId: item.id, subjectRevision: item.revision,
    ...(subscriptionId ? { subscriptionId } : {}),
  }, at, proposed ? item : undefined);
  const blockers = await repository.list("human_review_blockers", "project_id=? AND subject_type=? AND subject_id=? AND state=?",
    [item.projectId, item.type, item.id, "pending"]);
  const reason = blockers.length ? "HUMAN_REVIEW_REQUIRED"
    : resolution.locked && !resolution.approved ? "HUMAN_LOCK_FINAL_DECISION_REQUIRED" : undefined;
  return { ...resolution, reason };
}

function asClaim(entity: StoredClaim): DevelopmentWorkItemClaim {
  const value = entity.payload;
  return {
    id: entity.id,
    workItemId: String(value.workItemId ?? ""),
    subscriptionId: String(value.subscriptionId ?? ""),
    ...(value.professorId ? { professorId: String(value.professorId) } : {}),
    ...(value.groupId ? { groupId: String(value.groupId) } : {}),
    leaseToken: String(value.leaseToken ?? ""),
    idempotencyKey: String(value.idempotencyKey ?? value.claimKey ?? ""),
    claimedAt: String(value.claimedAt ?? entity.createdAt ?? ""),
    expiresAt: String(value.expiresAt ?? value.leaseUntil ?? ""),
  };
}

export class DevelopmentSubscriptionDispatcher {
  constructor(
    private readonly repository: ProfessorDevelopmentRepository,
    private readonly options: { clock: Clock; uuid: () => string; leaseSeconds?: number },
  ) {}

  async dispatch(event: SubscriptionDispatchEvent, subscriptions?: readonly ProfessorSubscription[]): Promise<SubscriptionDispatchResult> {
    return withReviewTransaction(this.repository, tx => new DevelopmentSubscriptionDispatcher(tx, this.options).dispatchChecked(event, subscriptions));
  }

  private async dispatchChecked(event: SubscriptionDispatchEvent, subscriptions?: readonly ProfessorSubscription[]): Promise<SubscriptionDispatchResult> {
    const at = this.options.clock.now().toISOString();
    const current = await this.repository.get("development_work_items", event.workItem.id);
    const item = current ? persistedDevelopmentWorkItem(current) : event.workItem;
    if (item.revision !== event.workItem.revision || item.projectId !== event.workItem.projectId || item.status !== event.workItem.status) {
      throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT");
    }
    const all = (await this.repository.list("professor_subscriptions")).map(asSubscription)
      .filter(row => !subscriptions || subscriptions.some(sub => sub.id === row.id && sub.projectId === row.projectId
        && sub.professorId === row.professorId && sub.groupId === row.groupId));
    const matching = all.filter(subscription => matchesProfessorSubscription(item, subscription, event.type))
      .sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id));
    const snapshot = createForemanSchedulingSnapshot({ id: `schedule:${item.id}:${item.revision}:${event.type}`,
      item, eventType: event.type, subscriptions: matching, generatedAt: at });
    await saveForemanSchedulingSnapshot(this.repository, snapshot);
    const claims: DevelopmentWorkItemClaim[] = [];
    const existing: DevelopmentWorkItemClaim[] = [];
    const skipped: Array<{ subscriptionId: string; reason: string }> = [];
    for (const subscription of matching) {
      const domainReason = domainRoutingSkipReason(item, subscription);
      if (domainReason) {
        skipped.push({ subscriptionId: subscription.id, reason: domainReason });
        continue;
      }
      const gate = await workItemAutomationGate(this.repository, item, at, subscription.id, !current);
      if (gate.reason) {
        skipped.push({ subscriptionId: subscription.id, reason: gate.reason });
        continue;
      }
      const key = workItemSubscriptionIdempotencyKey(subscription.id, item.id, event.type, item.revision);
      const candidates = await this.repository.list<StoredClaim>("development_work_item_claims",
        "work_item_id=? AND subscription_id=?", [item.id, subscription.id]);
      const prior = candidates.find(row => (row.payload.idempotencyKey ?? row.payload.claimKey) === key)
        ?? candidates.find(row => (!row.payload.eventType || row.payload.eventType === event.type)
          && (row.payload.workItemRevision === undefined || row.payload.workItemRevision === item.revision));
      if (candidates.some(row => row.id !== prior?.id && (row.status === "unknown" || row.status === "dispatched"))) {
        skipped.push({ subscriptionId: subscription.id, reason: "PROFESSOR_CLAIM_RECONCILE_REQUIRED" });
        continue;
      }
      if (prior) {
        const priorClaim = asClaim(prior);
        // A blocked pre-dispatch claim may proceed after human approval. Never
        // replay dispatched work or an uncertain/terminal external effect.
        const released = !prior.payload.runId && (
          prior.status === "claimed" && (prior.payload.humanLockSnapshotDigest !== gate.snapshotDigest || prior.payload.workItemRevision !== item.revision)
          || prior.status === "blocked" && ["HUMAN_LOCK_FINAL_DECISION_REQUIRED", "HUMAN_LOCK_SNAPSHOT_STALE", "HUMAN_REVIEW_REQUIRED"].includes(String(prior.payload.blockerId))
        );
        if (prior.payload.runId || !released && (prior.status !== "expired" && prior.status !== "claimed" || claimLeaseActive(priorClaim, at))) {
          existing.push(priorClaim);
          continue;
        }
        // An expired claim is reclaimed in place. The stable idempotency key
        // remains unchanged, while a new lease token fences the old worker.
        const reclaimed = await this.persistClaim(prior, item, subscription, event.type, at, gate.snapshotDigest, Number(prior.payload.revision ?? 1) + 1, prior.id);
        claims.push(reclaimed);
        continue;
      }
      try {
        claims.push(await this.persistClaim(undefined, item, subscription, event.type, at, gate.snapshotDigest, 1, undefined, snapshot.digest));
      } catch (error) {
        skipped.push({ subscriptionId: subscription.id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { eventType: event.type, claims, existing, skipped };
  }

  async complete(claimId: string, leaseToken: string, at = this.options.clock.now().toISOString()): Promise<DevelopmentWorkItemClaim | undefined> {
    return withReviewTransaction(this.repository, tx => new DevelopmentSubscriptionDispatcher(tx, this.options).completeChecked(claimId, leaseToken, at));
  }

  private async completeChecked(claimId: string, leaseToken: string, at: string): Promise<DevelopmentWorkItemClaim | undefined> {
    const row = await this.repository.get<StoredClaim>("development_work_item_claims", claimId);
    if (!row) return undefined;
    const claim = asClaim(row);
    if (row.status !== "claimed" || claim.leaseToken !== leaseToken || !claimLeaseActive(claim, at)) return undefined;
    const current = await this.repository.get("development_work_items", claim.workItemId);
    if (current) {
      const item = persistedDevelopmentWorkItem(current);
      const gate = await workItemAutomationGate(this.repository, item, at, claim.subscriptionId);
      if (gate.reason || row.payload.workItemRevision !== item.revision || row.payload.humanLockSnapshotDigest !== gate.snapshotDigest) return undefined;
    }
    row.status = "completed";
    row.revision = Number(row.payload.revision ?? 1) + 1;
    row.updatedAt = at;
    row.payload = { ...row.payload, revision: row.revision, status: "completed", completedAt: at };
    await this.repository.saveClaim(row);
    return { ...claim };
  }

  async reclaimExpired(at = this.options.clock.now().toISOString()): Promise<number> {
    return (await this.expireClaims(at)).length;
  }

  private async expireClaims(at: string) {
    return withReviewTransaction(this.repository, async tx => {
      const rows = await tx.list<StoredClaim>("development_work_item_claims", "status=?", ["claimed"]);
      const expired = rows.filter(row => !row.payload.runId && !claimLeaseActive(asClaim(row), at));
      for (const row of expired) await tx.saveClaim({
        ...row, status: "expired", revision: Number(row.payload.revision ?? 1) + 1, updatedAt: at,
        payload: { ...row.payload, revision: Number(row.payload.revision ?? 1) + 1, status: "expired", expiredAt: at },
      });
      return expired;
    });
  }

  /** Reclaims expired leases and immediately requeues their matching work item. */
  async recover(at = this.options.clock.now().toISOString()): Promise<{ reclaimed: number; redispatched: number }> {
    const expired = await this.expireClaims(at);
    let redispatched = 0;
    for (const row of expired) {
      const claim = asClaim(row);
      const workItem = await this.repository.get("development_work_items", claim.workItemId);
      const subscription = await this.repository.get("professor_subscriptions", claim.subscriptionId);
      if (!workItem || !subscription) continue;
      const result = await this.dispatch({
        type: String(row.payload.eventType ?? "work_item.todo"),
        workItem: persistedDevelopmentWorkItem(workItem),
      }, [asSubscription(subscription)]);
      redispatched += result.claims.length;
    }
    return { reclaimed: expired.length, redispatched };
  }

  private async persistClaim(
    previous: PersistedEntity | undefined,
    item: DevelopmentWorkItem,
    subscription: ProfessorSubscription,
    eventType: string,
    claimedAt: string,
    humanLockSnapshotDigest: string,
    revision: number,
    id = this.options.uuid(),
    schedulingSnapshotDigest?: string,
  ): Promise<DevelopmentWorkItemClaim> {
    const leaseSeconds = this.options.leaseSeconds ?? 900;
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds <= 0 || leaseSeconds > 86_400) throw new Error("DEVELOPMENT_CLAIM_LEASE_INVALID");
    const expiresAt = new Date(Date.parse(claimedAt) + leaseSeconds * 1000).toISOString();
    const claim = createDevelopmentWorkItemClaim({ id, workItemId: item.id, subscription, leaseToken: this.options.uuid(), claimedAt, expiresAt, eventType, workItemRevision: item.revision });
    const skillScheduling = subscriptionSkillSchedulingMetadata(subscription);
    const entity: PersistedEntity = {
      id: claim.id,
      status: "claimed",
      revision,
      createdAt: previous?.createdAt ?? claimedAt,
      updatedAt: claimedAt,
      payload: { ...claim, revision, claimKey: claim.idempotencyKey, status: "claimed", projectId: item.projectId, eventType,
        workItemRevision: item.revision, humanLockSnapshotDigest, leaseUntil: expiresAt,
        ...(schedulingSnapshotDigest ? { schedulingSnapshotDigest } : {}),
        ...(skillScheduling ? { skillScheduling, skillSchedulingDigest: skillSchedulingMetadataDigest(skillScheduling) } : {}) },
    };
    await this.repository.saveClaim(entity);
    return claim;
  }
}

type ApprovalDispatchOptions = { clock: Clock; uuid: () => string; claimWorker?: ProfessorClaimWorker };

/** Drain exactly one committed approval. The proof is resolved again inside
 * the claim transaction, never inferred from an old approval or request. */
export async function dispatchApprovedTodo(
  repository: ProfessorDevelopmentRepository, eventId: string, options: ApprovalDispatchOptions,
): Promise<void> {
  const claims = await withReviewTransaction(repository, async tx => {
    const event = await tx.get("professor_development_outbox", eventId);
    if (!event || event.status !== "pending" || event.payload.eventType !== "work_item.human_approved") return [];
    const current = await tx.get("development_work_items", String(event.payload.subjectId));
    const at = options.clock.now().toISOString();
    const item = current && persistedDevelopmentWorkItem(current);
    let status = "superseded";
    let claims: DevelopmentWorkItemClaim[] = [];
    if (item?.status === "todo" && item.revision === event.payload.subjectRevision && item.type === event.payload.subjectType &&
        item.projectId === event.payload.projectId) {
      const gate = await workItemAutomationGate(tx, item, at);
      if (!gate.reason && gate.approved && gate.approvalReceiptId === event.payload.receiptId && gate.snapshotDigest === event.payload.snapshotDigest) {
        const result = await professorSubscriptionDispatcher(tx, options).dispatch({ type: "work_item.todo", workItem: item });
        claims = result.claims;
        status = result.skipped.length ? "blocked" : "completed";
      }
    }
    await tx.saveProfessorDevelopmentOutbox({
      ...event, status, updatedAt: at, payload: { ...event.payload, status, claimIds: claims.map(row => row.id), processedAt: at },
    });
    return claims;
  });
  if (options.claimWorker) {
    for (const claim of claims) void options.claimWorker.dispatchClaim(claim.id).catch(() => undefined);
  }
}

/** Recover the durable queues in dependency order. Never rescan board status
 * as a queue: restored work items and historical receipts are inert. */
export async function recoverProfessorWork(repository: ProfessorDevelopmentRepository, options: ApprovalDispatchOptions & {
  runtimeWorker: { recover: () => Promise<unknown> };
}) {
  const { clock, uuid, claimWorker, runtimeWorker } = options;
  const pending = await repository.list("professor_development_outbox", "event_type=? AND status=?", ["work_item.human_approved", "pending"]);
  for (const event of pending) await dispatchApprovedTodo(repository, event.id, { clock, uuid });
  await professorSubscriptionDispatcher(repository, { clock, uuid }).recover();
  if (claimWorker) await claimWorker.recover();
  await runtimeWorker.recover();
}

export function professorSubscriptionDispatcher(
  repository: ProfessorDevelopmentRepository,
  options: { clock: Clock; uuid: () => string; leaseSeconds?: number },
) {
  return new DevelopmentSubscriptionDispatcher(repository, options);
}
