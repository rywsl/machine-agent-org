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

/** Rehydrates a work item stored by ProfessorDevelopmentRepository. */
export function persistedDevelopmentWorkItem(entity: PersistedEntity): DevelopmentWorkItem {
  const value = entity.payload;
  return {
    id: entity.id,
    projectId: String(value.projectId ?? value.project_id ?? ""),
    ...(value.parentId || value.parent_id ? { parentId: String(value.parentId ?? value.parent_id) } : {}),
    type: (String(value.type ?? value.item_type ?? "task") as DevelopmentWorkItem["type"]),
    title: String(value.title ?? ""),
    description: String(value.description ?? ""),
    status: String(value.status ?? entity.status ?? "suspend") as DevelopmentWorkItem["status"],
    labels: Array.isArray(value.labels) ? value.labels.map(String) : [],
    priority: Number.isFinite(Number(value.priority)) ? Number(value.priority) : 0,
    repositoryIds: Array.isArray(value.repositoryIds) ? value.repositoryIds.map(String) : [],
    ...(value.assigneeProfessorId ? { assigneeProfessorId: String(value.assigneeProfessorId) } : {}),
    ...(value.assigneeGroupId ? { assigneeGroupId: String(value.assigneeGroupId) } : {}),
    revision: Number(value.revision ?? entity.revision ?? 1),
    createdBy: String(value.createdBy ?? "system"),
    createdAt: String(value.createdAt ?? entity.createdAt ?? ""),
    updatedAt: String(value.updatedAt ?? entity.updatedAt ?? entity.createdAt ?? ""),
  };
}

function asSubscription(entity: PersistedEntity): ProfessorSubscription {
  return { id: entity.id, ...(entity.payload as Omit<ProfessorSubscription, "id">) };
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
    const at = event.at ?? this.options.clock.now().toISOString();
    const all = subscriptions ?? (await this.repository.list("professor_subscriptions")).map(asSubscription);
    const matching = all.filter(subscription => matchesProfessorSubscription(event.workItem, subscription, event.type))
      .sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id));
    const claims: DevelopmentWorkItemClaim[] = [];
    const existing: DevelopmentWorkItemClaim[] = [];
    const skipped: Array<{ subscriptionId: string; reason: string }> = [];
    for (const subscription of matching) {
      const key = workItemSubscriptionIdempotencyKey(subscription.id, event.workItem.id, event.type);
      const rows = await this.repository.list<StoredClaim>("development_work_item_claims", "claim_key=?", [
        // The domain helper uses a digest. We query by the persisted payload as
        // a fallback below when an old installation has not stored claim_key.
        key,
      ]);
      const candidates = rows.length ? rows : await this.repository.list<StoredClaim>("development_work_item_claims", "work_item_id=? AND subscription_id=?", [event.workItem.id, subscription.id]);
      const prior = candidates.find(row => String(row.payload.idempotencyKey ?? row.payload.claimKey ?? "") === key)
        ?? candidates.find(row => row.payload.workItemId === event.workItem.id);
      if (prior) {
        const priorClaim = asClaim(prior);
        if (prior.status === "completed" || prior.status === "processing" || claimLeaseActive(priorClaim, at)) {
          existing.push(priorClaim);
          continue;
        }
        // An expired claim is reclaimed in place. The stable idempotency key
        // remains unchanged, while a new lease token fences the old worker.
        const reclaimed = await this.persistClaim(prior, event.workItem, subscription, event.type, at, Number(prior.revision ?? 1) + 1, prior.id);
        claims.push(reclaimed);
        continue;
      }
      try {
        claims.push(await this.persistClaim(undefined, event.workItem, subscription, event.type, at, 1));
      } catch (error) {
        skipped.push({ subscriptionId: subscription.id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { eventType: event.type, claims, existing, skipped };
  }

  async complete(claimId: string, leaseToken: string, at = this.options.clock.now().toISOString()): Promise<DevelopmentWorkItemClaim | undefined> {
    const row = await this.repository.get<StoredClaim>("development_work_item_claims", claimId);
    if (!row) return undefined;
    const claim = asClaim(row);
    if (claim.leaseToken !== leaseToken || !claimLeaseActive(claim, at)) return undefined;
    row.status = "completed";
    row.revision = Number(row.revision ?? 1) + 1;
    row.updatedAt = at;
    row.payload = { ...row.payload, status: "completed", completedAt: at };
    await this.repository.saveClaim(row);
    return { ...claim };
  }

  async reclaimExpired(at = this.options.clock.now().toISOString()): Promise<number> {
    const rows = await this.repository.list<StoredClaim>("development_work_item_claims", "status=?", ["claimed"]);
    let count = 0;
    for (const row of rows) {
      const claim = asClaim(row);
      if (claimLeaseActive(claim, at)) continue;
      row.status = "expired";
      row.revision = Number(row.revision ?? 1) + 1;
      row.updatedAt = at;
      row.payload = { ...row.payload, status: "expired", expiredAt: at };
      await this.repository.saveClaim(row);
      count++;
    }
    return count;
  }

  /** Reclaims expired leases and immediately requeues their matching work item. */
  async recover(at = this.options.clock.now().toISOString()): Promise<{ reclaimed: number; redispatched: number }> {
    const rows = await this.repository.list<StoredClaim>("development_work_item_claims", "status=?", ["claimed"]);
    let reclaimed = 0;
    let redispatched = 0;
    for (const row of rows) {
      const claim = asClaim(row);
      if (claimLeaseActive(claim, at)) continue;
      row.status = "expired";
      row.revision = Number(row.revision ?? 1) + 1;
      row.updatedAt = at;
      row.payload = { ...row.payload, status: "expired", expiredAt: at };
      await this.repository.saveClaim(row);
      reclaimed++;
      const workItem = await this.repository.get("development_work_items", claim.workItemId);
      const subscription = await this.repository.get("professor_subscriptions", claim.subscriptionId);
      if (!workItem || !subscription) continue;
      const result = await this.dispatch({
        type: String(row.payload.eventType ?? "work_item.todo"),
        workItem: persistedDevelopmentWorkItem(workItem),
        at,
      }, [asSubscription(subscription)]);
      if (result.claims.length) redispatched += result.claims.length;
    }
    return { reclaimed, redispatched };
  }

  private async persistClaim(
    previous: PersistedEntity | undefined,
    item: DevelopmentWorkItem,
    subscription: ProfessorSubscription,
    eventType: string,
    claimedAt: string,
    revision: number,
    id = this.options.uuid(),
  ): Promise<DevelopmentWorkItemClaim> {
    const leaseSeconds = this.options.leaseSeconds ?? 900;
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds <= 0 || leaseSeconds > 86_400) throw new Error("DEVELOPMENT_CLAIM_LEASE_INVALID");
    const expiresAt = new Date(Date.parse(claimedAt) + leaseSeconds * 1000).toISOString();
    const claim = createDevelopmentWorkItemClaim({ id, workItemId: item.id, subscription, leaseToken: this.options.uuid(), claimedAt, expiresAt, eventType });
    const entity: PersistedEntity = {
      id: claim.id,
      status: "claimed",
      revision,
      createdAt: previous?.createdAt ?? claimedAt,
      updatedAt: claimedAt,
      payload: { ...claim, claimKey: claim.idempotencyKey, status: "claimed", projectId: item.projectId, eventType },
    };
    await this.repository.saveClaim(entity);
    return claim;
  }
}

export function professorSubscriptionDispatcher(
  repository: ProfessorDevelopmentRepository,
  options: { clock: Clock; uuid: () => string; leaseSeconds?: number },
) {
  return new DevelopmentSubscriptionDispatcher(repository, options);
}
