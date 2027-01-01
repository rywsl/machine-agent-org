import { expect, test } from "bun:test";
import { MaoActionRuntime } from "../src/mao-action-runtime";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { validateActionDefinition } from "../src/mao-actions";

const definition = validateActionDefinition({ id: "action-1", projectId: "project-1", name: "build", revision: "rev-1", environment: "development", enabled: true,
  inputSchema: { type: "object" }, outputSchema: { type: "object" }, steps: [
    { id: "one", argv: ["fixture", "one"] },
    { id: "two", argv: ["fixture", "two"], allowFailure: true },
  ] });

test("MAO Action runtime persists receipts and executes typed argv steps", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const seen: string[][] = [];
  const runtime = new MaoActionRuntime(store.db, { runner: async (step) => { seen.push(step.argv); return { stepId: step.id, exitCode: 0, stdout: step.id, stderr: "", durationMs: 1 }; } });
  const queued = await runtime.start(definition, { actor: "professor", input: { branch: "main" } });
  expect(queued.status).toBe("queued");
  const done = await runtime.execute(queued.id, definition);
  expect(done.status).toBe("succeeded");
  expect(done.receiptId).toMatch(/^action-receipt-/);
  expect(seen).toEqual([["fixture", "one"], ["fixture", "two"]]);
  expect((await store.professorDevelopment.list("mao_action_events", "run_id=?", [queued.id])).length).toBeGreaterThanOrEqual(3);
  expect((await store.professorDevelopment.get("mao_action_runs", queued.id))?.revision).toBe(3);
});

test("unknown Action remains blocked until reconcile", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new MaoActionRuntime(store.db, { runner: async () => { throw Object.assign(new Error("lost worker"), { unknownEffect: true }); } });
  const queued = await runtime.start(definition, { actor: "professor" });
  const unknown = await runtime.execute(queued.id, definition);
  expect(unknown.status).toBe("unknown");
  const done = await runtime.reconcile(queued.id, "succeeded", { receiptId: "external-receipt", output: { ok: true } });
  expect(done.status).toBe("succeeded");
});

test("production Action remains forbidden to Professor and async storage is equivalent", async () => {
  const production = validateActionDefinition({ ...definition, id: "action-prod", environment: "production" });
  const sync = new SqliteStore(":memory:", ":memory:");
  const runtime = new MaoActionRuntime(sync.db);
  await expect(runtime.start(production, { actor: "professor" })).rejects.toThrow();
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const store = await AsyncBusinessStore.open(db);
  const asyncRuntime = new MaoActionRuntime(store.db, { runner: async step => ({ stepId: step.id, exitCode: 0, stdout: "ok", stderr: "", durationMs: 0 }) });
  const queued = await asyncRuntime.start(definition, { actor: "professor" });
  const done = await asyncRuntime.execute(queued.id, definition);
  expect(done.status).toBe("succeeded");
  await db.close();
});

test("disabled Action cannot create a run", async () => {
  const store = new SqliteStore(":memory:");
  const runtime = new MaoActionRuntime(store.db);
  const disabled = validateActionDefinition({ ...definition, id: "action-disabled", enabled: false });
  await expect(runtime.start(disabled, { actor: "professor" })).rejects.toThrow("MAO_ACTION_DISABLED");
});

test("output schema drift fails the run and stores only artifact digests", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const strict = validateActionDefinition({ ...definition, id: "action-schema", outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } }, steps: [{ id: "secret-step", argv: ["fixture"], env: { API_TOKEN: "super-secret" } }] });
  const runtime = new MaoActionRuntime(store.db, { runner: async () => ({ stepId: "secret-step", exitCode: 0, stdout: "super-secret output", stderr: "", durationMs: 1 }) });
  const queued = await runtime.start(strict, { actor: "professor" });
  const failed = await runtime.execute(queued.id, strict);
  expect(failed.status).toBe("failed");
  expect(failed.error).toContain("MAO_ACTION_SCHEMA_DRIFT");
  const receipts = await store.professorDevelopment.list("mao_action_receipts", "run_id=?", [queued.id]);
  expect(receipts[0]?.payload.effectState).toBe("schema_drift");
  expect(JSON.stringify(receipts[0]?.payload)).not.toContain("super-secret");
  const events = await store.professorDevelopment.list("mao_action_events", "run_id=?", [queued.id]);
  expect(JSON.stringify(events)).not.toContain("super-secret");
});

test("cancel aborts an active runner and drain waits for terminal state", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  let runnerStarted: (() => void) | undefined;
  const started = new Promise<void>(resolve => { runnerStarted = resolve; });
  const runtime = new MaoActionRuntime(store.db, { runner: async (_step, context) => {
    runnerStarted?.();
    await new Promise<void>((_resolve, reject) => context.signal?.addEventListener("abort", () => reject(Object.assign(new Error("MAO_ACTION_CANCELLED"), { cancelled: true })), { once: true }));
    return { stepId: "one", exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
  } });
  const queued = await runtime.start(definition, { actor: "professor" });
  const executing = runtime.execute(queued.id, definition);
  await started;
  const cancelled = await runtime.cancel(queued.id);
  await runtime.drain();
  expect(cancelled.status).toBe("cancelled");
  expect((await executing).status).toBe("cancelled");
});

test("rollback creates a durable child run and recoverPending resumes queued work", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new MaoActionRuntime(store.db, { runner: async step => ({ stepId: step.id, exitCode: 0, stdout: "ok", stderr: "", durationMs: 0 }) });
  const queued = await runtime.start(definition, { actor: "professor" });
  const done = await runtime.execute(queued.id, definition);
  const rollbackDefinition = validateActionDefinition({ ...definition, id: "action-rollback", name: "rollback" });
  const rolled = await runtime.rollback(done.id, rollbackDefinition, { actor: "professor" });
  expect(rolled.rollbackTarget).toMatch(/^action-run-/);
  expect((await runtime.get(rolled.rollbackTarget!))?.status).toBe("succeeded");

  const pending = await runtime.start(definition, { actor: "professor", runId: "action-run-recover" });
  expect(pending.status).toBe("queued");
  const recovered = await runtime.recoverPending(async id => id === definition.id ? definition : undefined);
  expect(recovered.some(run => run.id === pending.id && run.status === "succeeded")).toBe(true);
});

test("concurrent execution is fenced at the queued-to-running transition", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  let release!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const runtime = new MaoActionRuntime(store.db, { runner: async step => { entered(); await gate; return { stepId: step.id, exitCode: 0, stdout: "ok", stderr: "", durationMs: 0 }; } });
  const queued = await runtime.start(definition, { actor: "professor" });
  const first = runtime.execute(queued.id, definition);
  await enteredPromise;
  const second = runtime.execute(queued.id, definition);
  release();
  const results = await Promise.allSettled([first, second]);
  expect(results.filter(item => item.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(item => item.status === "rejected").map(item => String((item as PromiseRejectedResult).reason))).toEqual(["FactoryError: 只有 queued Action 可以启动"]);
});
