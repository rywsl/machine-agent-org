import { expect, test } from "bun:test";
import { recoverProfessorWork } from "../src/development-subscription-dispatcher";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchive } from "../src/professor-development-archive";
import { AsyncBusinessStore } from "../src/async-db";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { createHumanLock } from "../src/human-lock";
import { FakeClock } from "../src/legacy/foundation";
import { SqliteStore } from "../src/db";
import { ProfessorRuntime, ProfessorRuntimeWorker } from "../src/professor-runtime";
import { ProfessorClaimWorker } from "../src/professor-claim-worker";
import { professorSubscriptionDispatcher } from "../src/development-subscription-dispatcher";
import { createDevelopmentWorkItem, type ProfessorSubscription } from "../src/development-work-items";

const subscription: ProfessorSubscription = {
  id: "sub-claim-worker", professorId: "professor-claim", projectId: "project-claim", types: ["task"], statuses: ["todo"], eventTypes: ["work_item.todo"], enabled: true, priority: 1, revision: 1,
};

test("ProfessorClaimWorker binds a durable claim to one Professor run and terminal receipt", async () => {
  const clock = new FakeClock();
  const store = new SqliteStore(":memory:", ":memory:", { clock });
  const item = { ...createDevelopmentWorkItem({ id: "task-claim", projectId: "project-claim", type: "task", title: "Implement claim worker", createdBy: "user", at: clock.now().toISOString() }), status: "todo" as const };
  await store.professorDevelopment.saveWorkItem({ id: item.id, status: item.status, revision: item.revision, payload: item });
  await store.professorDevelopment.saveSubscription({ id: subscription.id, status: "active", revision: 1, payload: subscription });
  const dispatcher = professorSubscriptionDispatcher(store.professorDevelopment, { clock, uuid: () => "claim-token", leaseSeconds: 60 });
  const claim = (await dispatcher.dispatch({ type: "work_item.todo", workItem: item })).claims[0]!;
  const runtime = new ProfessorRuntime(store.db, { now: () => clock.now().toISOString() });
  const worker = new ProfessorRuntimeWorker(runtime, { executor: async context => ({ output: { ok: true, runId: context.runId } }) });
  const claimWorker = new ProfessorClaimWorker(store.professorDevelopment, runtime, worker, { clock, uuid: () => "receipt-token" });
  const result = await claimWorker.dispatchClaim(claim.id);
  expect(result.status).toBe("completed");
  expect(result.runId).toMatch(/^prun-/);
  const stored = await store.professorDevelopment.get("development_work_item_claims", claim.id);
  expect(stored?.status).toBe("completed");
  expect(stored?.payload.runId).toBe(result.runId);
  const run = await runtime.get(result.runId!);
  expect(run?.snapshot.executionIntent).toBe("complex_work");
  expect(run?.snapshot.subagentsEnabled).toBe(true);
  const delivery = await store.professorDevelopment.get("development_subscription_deliveries", stored?.payload.dispatchReceiptId as string);
  expect(delivery?.payload.runId).toBe(result.runId);
  worker.stop();
  store.db.close();
});

test("ProfessorClaimWorker preserves blocked and unknown terminal outputs", async () => {
  const clock = new FakeClock();
  for (const output of [{ kind: "blocked", blockerId: "blocker-1" }, { kind: "unknown", effectId: "effect-1" }]) {
    const store = new SqliteStore(":memory:", ":memory:", { clock });
    const item = { ...createDevelopmentWorkItem({ id: `task-${output.kind}`, projectId: "project-claim", type: "task", title: "Recover", createdBy: "user", at: clock.now().toISOString() }), status: "todo" as const };
    await store.professorDevelopment.saveWorkItem({ id: item.id, status: item.status, revision: item.revision, payload: item });
    await store.professorDevelopment.saveSubscription({ id: subscription.id, status: "active", revision: 1, payload: subscription });
    const claim = (await professorSubscriptionDispatcher(store.professorDevelopment, { clock, uuid: () => `claim-${output.kind}`, leaseSeconds: 60 }).dispatch({ type: "work_item.todo", workItem: item })).claims[0]!;
    const runtime = new ProfessorRuntime(store.db, { now: () => clock.now().toISOString() });
    const worker = new ProfessorRuntimeWorker(runtime, { executor: async () => ({ output }) });
    const result = await new ProfessorClaimWorker(store.professorDevelopment, runtime, worker, { clock, uuid: () => `receipt-${output.kind}` }).dispatchClaim(claim.id);
    expect(result.status).toBe(output.kind);
    worker.stop();
    store.db.close();
  }
});

test("startup fences abandoned running claims instead of replaying uncertain effects", async () => {
  const clock = new FakeClock();
  const store = new SqliteStore(":memory:", ":memory:", { clock });
  const repo = store.professorDevelopment;
  const item = { ...createDevelopmentWorkItem({ id: "lost", projectId: "project-claim", type: "task", title: "lost", createdBy: "user", at: clock.now().toISOString() }), status: "todo" as const };
  await repo.saveWorkItem({ id: item.id, status: item.status, revision: 1, payload: item });
  await repo.saveSubscription({ id: subscription.id, status: "active", revision: 1, payload: subscription });
  const options = { clock, uuid: () => "lost-claim" };
  const [claim] = (await professorSubscriptionDispatcher(repo, options).dispatch({ type: "work_item.todo", workItem: item })).claims;
  const runtime = new ProfessorRuntime(store.db, { now: () => clock.now().toISOString() });
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const original = new ProfessorRuntimeWorker(runtime, { executor: async () => {
    start();
    await pending;
    return { output: "late" };
  } });
  const originalClaims = new ProfessorClaimWorker(repo, runtime, original, options);
  const interrupted = originalClaims.dispatchClaim(claim!.id).catch((error: Error) => error.message);
  await started;
  const runId = String((await repo.get("development_work_item_claims", claim!.id))!.payload.runId);
  const next = new ProfessorRuntime(store.db, { now: () => clock.now().toISOString() });
  let replays = 0;
  const runtimeWorker = new ProfessorRuntimeWorker(next, { executor: async () => ({ output: ++replays }) });
  const claimWorker = new ProfessorClaimWorker(repo, next, runtimeWorker, options);
  try {
    expect(await claimWorker.recover()).toEqual([]);
    clock.advance(301);
    await recoverProfessorWork(repo, { ...options, claimWorker, runtimeWorker });
    expect((await next.get(runId))).toMatchObject({ status: "paused", error: "PROFESSOR_CLAIM_RECONCILE_REQUIRED" });
    await expect(next.resume(runId)).rejects.toThrow("PROFESSOR_CLAIM_RECONCILE_REQUIRED");
    expect((await repo.get("development_work_item_claims", claim!.id))?.status).toBe("unknown");
    expect(replays).toBe(0);
  } finally {
    release();
    await interrupted;
    expect((await repo.get("development_work_item_claims", claim!.id))?.status).toBe("unknown");
    original.stop();
    runtimeWorker.stop();
    store.db.close();
  }
});

test("archive restore fences pending human approval deliveries and claims on sync and async startup", async () => {
  const clock = new FakeClock();
  const at = clock.now().toISOString();
  const source = new SqliteStore(":memory:", ":memory:", { clock });
  const projectId = "project-claim";
  const item = { ...createDevelopmentWorkItem({ id: "archived", projectId, type: "task", title: "archived", createdBy: "user", at }), status: "todo" as const };
  const options = { clock, uuid: () => "restore-claim" };
  await source.professorDevelopment.saveWorkItem({ id: item.id, status: item.status, revision: 1, payload: item });
  await source.professorDevelopment.saveSubscription({ id: subscription.id, status: "active", payload: subscription });
  const [claim] = (await professorSubscriptionDispatcher(source.professorDevelopment, options).dispatch({ type: "work_item.todo", workItem: item })).claims;
  await source.professorDevelopment.saveProfessorDevelopmentOutbox({ id: "event", payload: { projectId, aggregateId: item.id,
    subjectRevision: 1, subjectType: "task", subjectId: item.id, status: "pending", eventType: "work_item.human_approved" } });
  const archive = captureProfessorDevelopmentArchiveSync(source.db, [projectId], at);
  source.db.close();
  clock.advance(1800);
  const ids = new Map([[projectId, "restored"]]);
  const sync = new SqliteStore(":memory:", ":memory:", { clock });
  const asyncStore = await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })), { clock });
  restoreProfessorDevelopmentArchiveSync(sync.db, archive, ids);
  await restoreProfessorDevelopmentArchive(asyncStore.db, archive, ids, at);
  for (const store of [sync, asyncStore]) {
    const repo = store.professorDevelopment;
    const runtime = new ProfessorRuntime(store.db, { now: () => clock.now().toISOString() });
    let executions = 0;
    const runtimeWorker = new ProfessorRuntimeWorker(runtime, { executor: async () => ({ output: ++executions }) });
    const claimWorker = new ProfessorClaimWorker(repo, runtime, runtimeWorker, options);
    await recoverProfessorWork(repo, { ...options, runtimeWorker, claimWorker });
    expect((await repo.get("development_work_item_claims", claim!.id))?.payload).toMatchObject({
      projectId: "restored", status: "blocked", archiveRestore: { originalStatus: "claimed", replayed: false },
    });
    expect((await repo.get("professor_development_outbox", "event"))?.payload).toMatchObject({
      projectId: "restored", status: "blocked", archiveRestore: { originalStatus: "pending", replayed: false },
    });
    expect(await repo.list("professor_runs")).toHaveLength(0);
    expect(executions).toBe(0);
    runtimeWorker.stop();
    await store.db.close();
  }
});

test("worker recovery rechecks live locks, blockers and revisions before starting a run", async () => {
  for (const mode of ["lock", "blocker", "stale", "open"]) {
    const clock = new FakeClock();
    const store = new SqliteStore(":memory:", ":memory:", { clock });
    const repo = store.professorDevelopment;
    const item = { ...createDevelopmentWorkItem({ id: "w", projectId: "project-claim", type: "task", title: "verify", createdBy: "user", at: clock.now().toISOString() }), status: "todo" as const };
    await repo.saveWorkItem({ id: item.id, status: item.status, revision: 1, payload: item });
    await repo.saveSubscription({ id: subscription.id, status: "active", revision: 1, payload: subscription });
    const options = { clock, uuid: () => "claim-token" };
    const [claim] = (await professorSubscriptionDispatcher(repo, options).dispatch({ type: "work_item.todo", workItem: item })).claims;
    const runtime = new ProfessorRuntime(store.db, { now: () => clock.now().toISOString() });
    let executions = 0;
    const worker = new ProfessorRuntimeWorker(runtime, { executor: async () => ({ output: { sequence: ++executions } }) });
    const claimWorker = new ProfessorClaimWorker(repo, runtime, worker, options);
    const lock = createHumanLock({ projectId: item.projectId, selectorType: "item_type", selector: { itemType: "task" },
      createdBy: { principalKind: "human", principalId: "user" }, createdAt: clock.now().toISOString(), reason: "manual review" });
    if (mode === "lock") await repo.saveHumanLock({ id: lock.lockId, status: "active", payload: lock });
    if (mode === "blocker") await repo.saveHumanReviewBlocker({ id: "block", payload: { projectId: item.projectId, subjectType: "task", subjectId: item.id, reviewCycleId: "c", state: "pending" } });
    if (mode === "stale") await repo.saveWorkItem({ id: item.id, status: item.status, revision: 2, payload: item });
    const [result] = await claimWorker.recover();
    expect(result?.status).toBe(mode === "open" ? "completed" : "blocked");
    expect(executions).toBe(mode === "open" ? 1 : 0);
    expect(await repo.list("professor_runs")).toHaveLength(executions);
    if (mode === "lock") {
      expect(result?.blockerId).toBe("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
      await repo.saveHumanLock({ id: lock.lockId, status: "disabled", payload: { ...lock, enabled: false } });
      await professorSubscriptionDispatcher(repo, options).dispatch({ type: "work_item.todo", workItem: item });
      const [a, b] = await Promise.all([claimWorker.dispatchClaim(claim!.id), claimWorker.dispatchClaim(claim!.id)]);
      expect(a.status).toBe("completed");
      expect(a.runId).toBe(b.runId);
      expect(executions).toBe(1);
    }
    if (mode === "blocker") expect(result?.blockerId).toBe("HUMAN_REVIEW_REQUIRED");
    worker.stop();
    store.db.close();
  }
});
