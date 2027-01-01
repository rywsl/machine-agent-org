import { expect, test } from "bun:test";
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
