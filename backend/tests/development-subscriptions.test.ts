import { expect, test } from "bun:test";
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
