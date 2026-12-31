import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { ProfessorRuntime } from "../src/professor-runtime";
import type { PromptLayer } from "../src/professor-domain";

const layer = (body = "Develop safely"): PromptLayer => ({ id: "global", scope: "global", body, digest: `digest-${body}`, revision: 1, enabled: true, updatedBy: "foreman", updatedAt: "2026-01-01T00:00:00Z" });
const input = { professorId: "prof:one", task: "task", projectId: "project:one", promptLayers: [layer()], skillDigests: ["skill:v1"], permissionDigest: "perm:v1", effort: "high", codeRevisions: { repo: "abc" }, input: { issue: "one" } };

test("Professor runtime persists immutable snapshots and terminal receipts", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db, { now: () => "2026-01-01T00:00:00Z" });
  const queued = await runtime.start(input);
  expect(queued.status).toBe("queued");
  expect(queued.snapshot.promptDigest).toBeTruthy();
  const done = await runtime.execute(queued.id!, async context => {
    expect(context.snapshot.snapshotDigest).toBe(queued.snapshot.snapshotDigest);
    return { output: { ok: true }, artifacts: ["artifact:one"] };
  });
  expect(done.status).toBe("completed");
  expect(done.receiptId).toMatch(/^receipt-/);
  const reopened = await new ProfessorRuntime(store.db).get(queued.id!);
  expect(reopened?.snapshot.snapshotDigest).toBe(queued.snapshot.snapshotDigest);
  expect(reopened?.output).toEqual({ ok: true });
  store.db.close();
});

test("pause and resume fence a running generation", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const run = await runtime.start(input);
  const started = runtime.execute(run.id!, async context => {
    await new Promise(resolve => setTimeout(resolve, 25));
    context.signal.throwIfAborted();
    return { output: "late" };
  });
  await runtime.pause(run.id!);
  const result = await started;
  expect(result.status).toBe("paused");
  const resumed = await runtime.resume(run.id!);
  expect(resumed.status).toBe("queued");
  const done = await runtime.execute(run.id!, async () => ({ output: "ok" }));
  expect(done.status).toBe("completed");
  store.db.close();
});

test("subagents inherit the parent snapshot and direct messages are idempotent", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const parent = await runtime.start(input);
  const child = await runtime.spawnSubagent(parent.id!, { task: "research" });
  expect(child.parentRunId).toBe(parent.id);
  expect(child.snapshot.permissionDigest).toBe(parent.snapshot.permissionDigest);
  const first = await runtime.sendMessage("prof:one", "prof:two", { text: "hello" }, { idempotencyKey: "msg-1" });
  const second = await runtime.sendMessage("prof:one", "prof:two", { text: "changed" }, { idempotencyKey: "msg-1" });
  expect(second).toEqual(first);
  store.db.close();
});
