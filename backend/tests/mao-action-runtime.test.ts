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
