import { ProfessorDevelopmentRepository, type PersistedEntity } from "./professor-development-store";
import { resolveHumanLock, type HumanLock, type HumanLockSubjectContext, type HumanLockSubjectType } from "./human-lock";
import { developmentWorkItemTypes, matchesProfessorSubscription, type DevelopmentWorkItem, type ProfessorSubscription } from "./development-work-items";
import type { StateDatabase } from "./state-database";
import { canonicalBytes, digestBytes } from "./legacy/foundation";

const transactions = new WeakSet<ProfessorDevelopmentRepository>();
class RejectedResponse { constructor(readonly response: Response) {} }

/** SQLite's sync transaction cannot suspend. Track exact SQL reads during
 * planning, recheck them under the immediate writer lock and flush the queued
 * writes as a single unit. Promise providers use their native transaction. */
export async function withReviewTransaction<T>(repo: ProfessorDevelopmentRepository, work: (tx: ProfessorDevelopmentRepository) => Promise<T>): Promise<T> {
  if (transactions.has(repo) || typeof repo.stateDatabase !== "function") return work(repo);
  const db = repo.stateDatabase();
  const probe = db.query("SELECT 1 AS probe").get();
  if (probe instanceof Promise) {
    await probe;
    try {
      return await repo.transaction(async tx => {
        transactions.add(tx);
        // Serialize read-modify-write across controllers on remote engines.
        const d = tx.stateDatabase();
        if (d.dialect === "postgres" || d.dialect === "mysql") {
          await d.query("INSERT INTO professor_command_fence (id) VALUES (?) ON CONFLICT(id) DO NOTHING").run("review");
          await d.query("SELECT id FROM professor_command_fence WHERE id=? FOR UPDATE").get("review");
        }
        const result = await work(tx);
        if (result instanceof Response && result.status >= 400) throw new RejectedResponse(result);
        return result;
      });
    } catch (e) { if (e instanceof RejectedResponse) return e.response as T; throw e; }
  }
  const sync = db as StateDatabase;
  const checks: (() => boolean)[] = [];
  const writes: (() => unknown)[] = [];
  const seen = new Map<string,PersistedEntity>();
  const tracked: StateDatabase = {
    dialect: sync.dialect, close() { throw new Error("COMMAND_READ_ONLY"); },
    exec() { throw new Error("COMMAND_READ_ONLY"); }, transaction() { throw new Error("COMMAND_READ_ONLY"); },
    query<T>(sql: string) {
      if (!/^\s*SELECT\b/i.test(sql)) throw new Error("COMMAND_READ_ONLY");
      const query = sync.query<T>(sql);
      const read = <V>(load: () => V) => {
        const result = load();
        const snapshot = JSON.stringify(result);
        checks.push(() => JSON.stringify(load()) === snapshot);
        return result;
      };
      return { get: (...args: unknown[]) => read(() => query.get(...args)), all: (...args: unknown[]) => read(() => query.all(...args)), run() { throw new Error("COMMAND_READ_ONLY"); } };
    }
  };
  class Batch extends ProfessorDevelopmentRepository {
    override async save(table: string, value: PersistedEntity, extra: Record<string,unknown> = {}) {
      const copy = structuredClone(value);
      seen.set(JSON.stringify([table, value.id]), copy);
      writes.push(() => repo.saveImmediate(table, copy, extra));
      return value;
    }
    override async get<R extends Record<string,unknown> = Record<string,unknown>>(table: string, id: string) {
      const local = seen.get(JSON.stringify([table,id]));
      return local ? structuredClone(local) as PersistedEntity & R : super.get<R>(table,id);
    }
  }
  const batch = new Batch(tracked);
  transactions.add(batch);
  const result = await work(batch);
  if (result instanceof Response && result.status >= 400 || !writes.length) return result;
  sync.transaction(() => {
    if (!checks.every(check => check())) throw new Error("COMMAND_REVISION_CONFLICT");
    for (const write of writes) write();
  }).immediate();
  return result;
}

/** Rehydrates a work item stored by ProfessorDevelopmentRepository. */
export function persistedDevelopmentWorkItem(entity: PersistedEntity): DevelopmentWorkItem {
  const value = entity.payload;
  return {
    id: entity.id,
    projectId: String(value.projectId ?? value.project_id ?? ""),
    ...(value.parentId || value.parent_id ? { parentId: String(value.parentId ?? value.parent_id) } : {}),
    type: (String(value.type ?? value.itemType ?? value.item_type ?? "task") as DevelopmentWorkItem["type"]),
    title: String(value.title ?? ""),
    description: String(value.description ?? ""),
    status: String(value.status ?? entity.status ?? "suspend") as DevelopmentWorkItem["status"],
    labels: Array.isArray(value.labels) ? value.labels.map(String) : value.label ? [String(value.label)] : [],
    priority: Number.isFinite(Number(value.priority)) ? Number(value.priority) : 0,
    repositoryIds: Array.isArray(value.repositoryIds) ? value.repositoryIds.map(String)
      : value.repositoryId || value.repository_id ? [String(value.repositoryId ?? value.repository_id)] : [],
    domainType: (typeof value.domainType === "string" ? value.domainType : "business") as DevelopmentWorkItem["domainType"],
    ...(value.assigneeProfessorId ? { assigneeProfessorId: String(value.assigneeProfessorId) } : {}),
    ...(value.assigneeGroupId ? { assigneeGroupId: String(value.assigneeGroupId) } : {}),
    revision: Number(entity.revision ?? value.revision ?? 1),
    createdBy: String(value.createdBy ?? "system"),
    createdAt: String(value.createdAt ?? entity.createdAt ?? ""),
    updatedAt: String(value.updatedAt ?? entity.updatedAt ?? entity.createdAt ?? ""),
  };
}

type Subject = { projectId: string; subjectId: string; subjectType: string; subjectRevision: number; subscriptionId?: string };
type LockSources = {
  rules: HumanLock[];
  subscriptions: PersistedEntity[];
  lookup: (id: string) => Promise<DevelopmentWorkItem | undefined>;
  receipts: (subject: Subject) => Promise<PersistedEntity[]>;
};
const boardType = (type: string) => developmentWorkItemTypes.some(value => value === type);

// Older subject locks stored their selector fields at the top level. Keep
// their stable ID and derive a deterministic digest when one was not saved.
function storedRule(row: PersistedEntity): HumanLock {
  const rule = row.payload as HumanLock;
  const selector = rule.selector ?? { subjectType: rule.subjectType, subjectId: rule.subjectId, projectId: rule.projectId };
  return {
    ...rule, selector, lockId: row.id, revision: row.revision ?? rule.revision ?? 1,
    digest: rule.digest ?? digestBytes(canonicalBytes(row.payload)),
  };
}

async function resolveFromSources(sources: LockSources, subject: Subject, at: string, proposed?: DevelopmentWorkItem) {
  const { projectId, subjectId, subjectRevision } = subject;
  const contexts: HumanLockSubjectContext[] = [];
  const ids = new Set<string>();
  let currentRevision = subjectRevision;
  let id: string | undefined = proposed || boardType(subject.subjectType) || subject.subjectType === "other" ? subjectId : undefined;
  while (id) {
    if (ids.has(id) || ids.size >= 64) throw new Error("HUMAN_LOCK_INVALID_HIERARCHY");
    ids.add(id);
    const item = id === subjectId && proposed ? proposed : await sources.lookup(id);
    if (!item) {
      if (id !== subjectId) throw new Error("HUMAN_LOCK_ANCESTOR_UNAVAILABLE");
      break;
    }
    if (item.projectId !== projectId || item.id !== id) throw new Error("FORBIDDEN_SCOPE");
    if (id === subjectId) currentRevision = item.revision;
    const subIds = new Set(sources.subscriptions.filter(sub =>
      (!sub.status || sub.status === "active") && matchesProfessorSubscription(
        { ...item, labels: item.labels ?? [], repositoryIds: item.repositoryIds ?? [], status: "todo" },
        sub.payload as ProfessorSubscription, "work_item.todo",
      )).map(sub => sub.id));
    if (id === subjectId && subject.subscriptionId) subIds.add(subject.subscriptionId);
    contexts.push({
      projectId, subjectId: id, subjectType: item.type, itemType: item.type, platform: "mao",
      parentId: item.parentId, label: item.labels?.join(","), repositoryIds: item.repositoryIds, subscriptionIds: [...subIds],
    });
    id = item.parentId;
  }
  const current = contexts[0] ?? {
    projectId, subjectId, subjectType: subject.subjectType as HumanLockSubjectType, itemType: subject.subjectType, platform: "mao",
  };
  const context: HumanLockSubjectContext = {
    ...current, ancestorIds: contexts.slice(1).map(c => c.subjectId), ancestorContexts: contexts.slice(1),
  };
  const direct = resolveHumanLock(sources.rules, context, at);
  const receipts = direct.locked && currentRevision === subjectRevision ? (await sources.receipts(subject)).map(r => r.payload)
    .filter(r => r.projectId === projectId && r.subjectId === subjectId && r.subjectRevision === subjectRevision &&
      r.principalKind === "human" && r.subjectType === context.subjectType && r.snapshotDigest === direct.snapshotDigest)
    .sort((a, b) => Number(b.sequence) - Number(a.sequence)) : [];
  const override = receipts.find(r => r.decision === "override");
  const resolution = override ? resolveHumanLock(sources.rules, current, at) : direct;
  const last = receipts.find(r => r.decision !== "override");
  const approved = resolution.locked && last?.decision === "human_approved" && last.lockId === resolution.lock?.lockId;
  return {
    ...resolution, context, currentRevision, approved, approvalReceiptId: approved ? String(last!.receiptId) : undefined,
    snapshotDigest: direct.snapshotDigest, overrideReceiptId: override?.receiptId,
  };
}

export async function resolveStoredHumanLock(
  repo: ProfessorDevelopmentRepository, subject: Subject, at = repo.now().toISOString(), proposedItem?: DevelopmentWorkItem,
) {
  const rules = (await repo.list("human_locks", "project_id=? OR project_id IS NULL", [subject.projectId])).map(storedRule);
  const subscriptions = rules.some(r => r.selectorType === "subscription")
    ? await repo.list("professor_subscriptions", "project_id=? OR project_id IS NULL", [subject.projectId]) : [];
  return resolveFromSources({
    rules, subscriptions,
    lookup: async id => {
      const row = await repo.get("development_work_items", id);
      return row && persistedDevelopmentWorkItem(row);
    },
    receipts: s => repo.list("human_lock_receipts", "project_id=? AND subject_id=? AND subject_revision=?",
      [s.projectId, s.subjectId, s.subjectRevision]),
  }, subject, at, proposedItem);
}

/** Resolve projections from the project's already-loaded rows. Never use a UI
 * projection as proof in a write command. */
export async function projectHumanLocks(input: {
  projectId: string; workItems: PersistedEntity[]; subscriptions: PersistedEntity[]; rules: PersistedEntity[];
  receipts: PersistedEntity[]; cycles: PersistedEntity[]; at: string;
}) {
  const { projectId, cycles } = input;
  const items = new Map(input.workItems.map(row => [row.id, persistedDevelopmentWorkItem(row)]));
  const sources: LockSources = {
    rules: input.rules.map(storedRule),
    subscriptions: input.subscriptions, lookup: async id => items.get(id), receipts: async () => input.receipts,
  };
  const byKey = new Map<string, Subject & { reviewCycleId?: string }>();
  const key = (type: string, id: string) => JSON.stringify([type, id]);
  for (const item of items.values()) byKey.set(key(item.type, item.id), {
    projectId, subjectId: item.id, subjectType: item.type, subjectRevision: item.revision,
  });
  for (const row of cycles) {
    const cycle = row.payload as Subject;
    if (cycle.projectId !== projectId) continue;
    const id = key(cycle.subjectType, cycle.subjectId);
    const previous = byKey.get(id);
    if (previous && (previous.subjectRevision > cycle.subjectRevision ||
      (items.has(cycle.subjectId) && boardType(cycle.subjectType) && previous.subjectRevision !== cycle.subjectRevision))) continue;
    byKey.set(id, { projectId, subjectType: cycle.subjectType, subjectId: cycle.subjectId,
      subjectRevision: cycle.subjectRevision ?? previous?.subjectRevision ?? 1, reviewCycleId: row.id });
  }
  const snapshots = new Map<string, string>();
  const targets = [];
  for (const [id, subject] of byKey) {
    const lock = await resolveFromSources(sources, subject, input.at);
    snapshots.set(id, lock.snapshotDigest);
    if (lock.locked) targets.push({
      ...subject, lockId: lock.lock?.lockId, matchedLockIds: lock.matchedLocks.map(rule => rule.lockId),
      inherited: lock.inherited, approved: lock.approved, snapshotDigest: lock.snapshotDigest,
      approvalReceiptId: lock.approvalReceiptId,
    });
  }
  return {
    targets,
    cycles: cycles.map(row => ({
      ...row, payload: { ...row.payload, currentHumanLockSnapshotDigest: snapshots.get(key(String(row.payload.subjectType), String(row.payload.subjectId))) },
    })),
  };
}
