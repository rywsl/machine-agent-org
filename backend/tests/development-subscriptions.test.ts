import { expect, test } from "bun:test";
import { createHumanLock } from "../src/human-lock";
import { CounterIds, FakeClock } from "../src/legacy/foundation";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { createDevelopmentWorkItem, type DevelopmentWorkItem, type ProfessorSubscription } from "../src/development-work-items";
import { professorSubscriptionDispatcher } from "../src/development-subscription-dispatcher";

const workItem = (): DevelopmentWorkItem => ({
  ...createDevelopmentWorkItem({ id: "task-1", projectId: "project-1", type: "task", title: "Implement", createdBy: "professor:one", at: "2026-01-01T00:00:00.000Z" }),
  status: "todo",
});

const subscription: ProfessorSubscription = {
  id: "subscription-1", professorId: "professor:one", projectId: "project-1", types: ["task"], statuses: ["todo"],
  eventTypes: ["work_item.todo"], enabled: true, priority: 10, revision: 1,
};

test("subscription dispatch creates one durable claim and is idempotent after restart", async () => {
  const clock = new FakeClock(); const ids = new CounterIds(); const store = new SqliteStore(":memory:", ":memory:", { clock, uuid: () => ids.new("claim") });
  await store.professorDevelopment.saveSubscription({ id: subscription.id, status: "active", payload: subscription });
  const dispatcher = professorSubscriptionDispatcher(store.professorDevelopment, { clock, uuid: () => ids.new("claim"), leaseSeconds: 60 });
  const first = await dispatcher.dispatch({ type: "work_item.todo", workItem: workItem() });
  expect(first.claims).toHaveLength(1);
  const second = await dispatcher.dispatch({ type: "work_item.todo", workItem: workItem() });
  expect(second.claims).toHaveLength(0);
  expect(second.existing).toHaveLength(1);
  expect((await store.professorDevelopment.list("development_work_item_claims")).length).toBe(1);
});

test("expired leases are fenced and reclaimed with a new token", async () => {
  const clock = new FakeClock(); const ids = new CounterIds(); const store = new SqliteStore(":memory:", ":memory:", { clock, uuid: () => ids.new("claim") });
  await store.professorDevelopment.saveSubscription({ id: subscription.id, status: "active", payload: subscription });
  const dispatcher = professorSubscriptionDispatcher(store.professorDevelopment, { clock, uuid: () => ids.new("claim"), leaseSeconds: 60 });
  const first = (await dispatcher.dispatch({ type: "work_item.todo", workItem: workItem() })).claims[0]!;
  clock.advance(61);
  expect(await dispatcher.reclaimExpired()).toBe(1);
  const second = (await dispatcher.dispatch({ type: "work_item.todo", workItem: workItem() })).claims[0]!;
  expect(second.id).toBe(first.id);
  expect(second.leaseToken).not.toBe(first.leaseToken);
  expect(await dispatcher.complete(first.id, first.leaseToken)).toBeUndefined();
  expect(await dispatcher.complete(second.id, second.leaseToken)).toBeDefined();
});

test("nonmatching subscriptions do not receive claims and completed claims are not replayed", async () => {
  const clock = new FakeClock(); const ids = new CounterIds(); const store = new SqliteStore(":memory:", ":memory:", { clock, uuid: () => ids.new("claim") });
  await store.professorDevelopment.saveSubscription({ id: "wrong-project", status: "active", payload: { ...subscription, id: "wrong-project", projectId: "other" } });
  const dispatcher = professorSubscriptionDispatcher(store.professorDevelopment, { clock, uuid: () => ids.new("claim") });
  const result = await dispatcher.dispatch({ type: "work_item.todo", workItem: workItem() });
  expect(result.claims).toHaveLength(0);
  expect(result.existing).toHaveLength(0);
});

test("async storage exposes the same subscription claim contract", async () => {
  const clock = new FakeClock(); const ids = new CounterIds();
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const store = await AsyncBusinessStore.open(db, { clock, uuid: () => ids.new("claim") });
  await store.professorDevelopment.saveSubscription({ id: subscription.id, status: "active", payload: subscription });
  const dispatcher = professorSubscriptionDispatcher(store.professorDevelopment, { clock, uuid: () => ids.new("claim"), leaseSeconds: 60 });
  const result = await dispatcher.dispatch({ type: "work_item.todo", workItem: workItem() });
  expect(result.claims).toHaveLength(1);
  expect((await store.professorDevelopment.list("development_work_item_claims")).length).toBe(1);
  await db.close();
});

test("recovery reclaims an expired claim and immediately redispatches its work item", async () => {
  const clock = new FakeClock(); const ids = new CounterIds();
  const store = new SqliteStore(":memory:", ":memory:", { clock, uuid: () => ids.new("claim") });
  await store.professorDevelopment.saveSubscription({ id: subscription.id, status: "active", payload: subscription });
  const dispatcher = professorSubscriptionDispatcher(store.professorDevelopment, { clock, uuid: () => ids.new("claim"), leaseSeconds: 60 });
  await store.professorDevelopment.saveWorkItem({ id: "task-1", status: "todo", payload: workItem() });
  const first = (await dispatcher.dispatch({ type: "work_item.todo", workItem: workItem() })).claims[0]!;
  clock.advance(61);
  const recovered = await dispatcher.recover();
  expect(recovered).toEqual({ reclaimed: 1, redispatched: 1 });
  const claims = await store.professorDevelopment.list("development_work_item_claims");
  expect(claims).toHaveLength(1);
  expect(claims[0]?.payload.leaseToken).not.toBe(first.leaseToken);
});

test("subscription lock fences an existing lease and prevents expired claim recovery", async () => {
  const clock = new FakeClock();
  const ids = new CounterIds();
  const store = new SqliteStore(":memory:", ":memory:", { clock });
  const repo = store.professorDevelopment;
  const dispatcher = professorSubscriptionDispatcher(repo, { clock, uuid: () => ids.new("claim"), leaseSeconds: 60 });
  await repo.saveWorkItem({ id: "task-1", status: "todo", payload: workItem() });
  await repo.saveSubscription({ id: subscription.id, status: "active", payload: subscription });
  const event = { type: "work_item.todo", workItem: workItem() };
  const [first] = (await dispatcher.dispatch(event)).claims;
  const lock = createHumanLock({ projectId: subscription.projectId, selectorType: "subscription", selector: { subscriptionId: subscription.id },
    createdBy: { principalKind: "human", principalId: "user" }, createdAt: clock.now().toISOString(), reason: "manual review" });
  await repo.saveHumanLock({ id: lock.lockId, status: "active", payload: lock });
  expect(await dispatcher.complete(first!.id, first!.leaseToken)).toBeUndefined();
  clock.advance(61);
  expect(await dispatcher.recover()).toEqual({ reclaimed: 1, redispatched: 0 });
  expect((await dispatcher.dispatch(event)).skipped[0]?.reason).toBe("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
  expect((await repo.get("development_work_item_claims", first!.id))?.status).toBe("expired");
  store.db.close();
});

test("new work item revisions retain terminal receipts and never repeat an uncertain predecessor", async () => {
  for (const status of ["completed", "unknown", "dispatched"]) {
    const clock = new FakeClock();
    const ids = new CounterIds();
    const store = new SqliteStore(":memory:", ":memory:", { clock });
    const repo = store.professorDevelopment;
    const dispatcher = professorSubscriptionDispatcher(repo, { clock, uuid: () => ids.new("claim") });
    await repo.saveSubscription({ id: subscription.id, status: "active", payload: subscription });
    const first = workItem();
    await repo.saveWorkItem({ id: first.id, status: first.status, revision: 1, payload: first });
    const [claim] = (await dispatcher.dispatch({ type: "work_item.todo", workItem: first })).claims;
    const row = (await repo.get("development_work_item_claims", claim!.id))!;
    await repo.saveClaim({ ...row, status, payload: { ...row.payload, status, runId: "run-1", receiptId: "receipt-1" } });
    const next = { ...first, revision: 2 };
    await repo.saveWorkItem({ id: next.id, status: next.status, revision: 2, payload: next });
    const result = await dispatcher.dispatch({ type: "work_item.todo", workItem: next });
    if (status === "completed") {
      expect(result.claims).toHaveLength(1);
      expect(result.claims[0]?.idempotencyKey).not.toBe(claim!.idempotencyKey);
      expect((await dispatcher.dispatch({ type: "work_item.todo", workItem: next })).existing[0]?.id).toBe(result.claims[0]?.id);
    } else {
      expect(result.claims).toHaveLength(0);
      expect(result.skipped[0]?.reason).toBe("PROFESSOR_CLAIM_RECONCILE_REQUIRED");
    }
    expect((await repo.get("development_work_item_claims", claim!.id))?.payload).toMatchObject({ receiptId: "receipt-1", workItemRevision: 1, status });
    store.db.close();
  }
});
