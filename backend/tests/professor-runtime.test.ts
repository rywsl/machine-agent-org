import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { ProfessorRuntime, ProfessorRuntimeWorker } from "../src/professor-runtime";
import type { PromptLayer } from "../src/professor-domain";
import { createApp } from "../src/server";
import { seedDefaultProfessorsSync } from "../src/professor-defaults";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { FakeClock } from "../src/legacy/foundation";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { resolve, promise };
}

const layer = (body = "Develop safely"): PromptLayer => ({ id: "global", scope: "global", body, digest: `digest-${body}`, revision: 1, enabled: true, updatedBy: "foreman", updatedAt: "2026-01-01T00:00:00Z" });
const input = { professorId: "prof:one", task: "task", projectId: "project:one", promptLayers: [layer()], skillDigests: ["skill:v1"], permissionDigest: "perm:v1", effort: "high", executionIntent: "complex_work" as const, executionSource: "work-item" as const, codeRevisions: { repo: "abc" }, input: { issue: "one" } };

test("Professor runtime persists immutable snapshots and terminal receipts", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db, { now: () => "2026-01-01T00:00:00Z" });
  const queued = await runtime.start(input);
  expect(queued.status).toBe("queued");
  expect(queued.snapshot.promptDigest).toBeTruthy();
  expect(queued.snapshot.promptLayerIds).toEqual(["global"]);
  expect(queued.snapshot.promptLayerRevisions).toEqual(["1"]);
  const done = await runtime.execute(queued.id!, async context => {
    expect(context.snapshot.snapshotDigest).toBe(queued.snapshot.snapshotDigest);
    return { output: { ok: true }, artifacts: ["artifact:one"] };
  });
  expect(done.status).toBe("completed");
  expect(done.receiptId).toMatch(/^receipt-/);
  const claim = store.db.query<{ payload: string }>("SELECT payload FROM professor_run_claims WHERE run_id=? AND generation=?").get(queued.id!, 1);
  const claimPayload = claim ? JSON.parse(claim.payload) as { status?: string; terminalReceipt?: string } : undefined;
  expect(claimPayload?.status).toBe("completed");
  expect(claimPayload?.terminalReceipt).toBe(done.receiptId);
  const reopened = await new ProfessorRuntime(store.db).get(queued.id!);
  expect(reopened?.snapshot.snapshotDigest).toBe(queued.snapshot.snapshotDigest);
  expect(reopened?.output).toEqual({ ok: true });
  store.db.close();
});

test("Professor runtime persists host-owned tool binding lineage in the snapshot", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db, { now: () => "2026-01-01T00:00:00Z" });
  const run = await runtime.start({ ...input, toolBindingIds: ["prof:one:code.read"], toolPackRevision: "sha256:tool-pack" });
  expect(run.snapshot.toolBindingIds).toEqual(["prof:one:code.read"]);
  expect(run.snapshot.toolPackRevision).toBe("sha256:tool-pack");
  const persisted = await runtime.get(run.id!);
  expect(persisted?.snapshot.toolBindingIds).toEqual(["prof:one:code.read"]);
  store.db.close();
});

test("Professor runtime resolves durable default and scoped prompt layers instead of caller layers", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  seedDefaultProfessorsSync(store.db, new FakeClock(new Date("2027-01-01T00:00:00Z")));
  const repo = store.db;
  const projectLayer = {
    id: "prompt:professor.research:project:project-1:1",
    scope: "project", scopeId: "project-1", body: "Project-specific evidence rule.",
    text: "Project-specific evidence rule.", digest: "sha256:project", version: "1.0.0", revision: 1,
    enabled: true, updatedBy: "human:owner", updatedAt: "2027-01-01T00:00:00Z", auditReceiptId: "receipt:project",
  };
  repo.query("INSERT INTO professor_prompt_revisions (id,scope,scope_id,revision,digest,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(projectLayer.id, projectLayer.scope, projectLayer.scopeId, projectLayer.revision, projectLayer.digest, JSON.stringify(projectLayer), projectLayer.updatedAt, projectLayer.updatedAt);
  const runtime = new ProfessorRuntime(store.db, { now: () => "2027-01-01T00:00:00Z" });
  const run = await runtime.start({
    professorId: "professor.research", projectId: "project-1", promptLayers: [{ id: "caller-forged", scope: "work-item", body: "Caller text must be ignored", digest: "caller", revision: 1, enabled: true, updatedBy: "caller", updatedAt: "2027-01-01T00:00:00Z" }],
    permissionDigest: "permission", effort: "low",
  });
  expect(run.prompt).toContain("Identity: Research Professor");
  expect(run.prompt).toContain("Project-specific evidence rule.");
  expect(run.prompt).not.toContain("Caller text must be ignored");
  expect(run.snapshot.promptLayerIds).toEqual(["prompt:professor.research:1", projectLayer.id]);
  expect(run.snapshot.promptLayerVersions).toEqual(["1.0.0", "1.0.0"]);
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

test("ordinary delegation starts without subagents and escalates through a new immutable run", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const parent = await runtime.start({ ...input, executionIntent: "ordinary_delegation", executionSource: "foreman", task: "advise on the design" });
  expect(parent.snapshot.subagentsEnabled).toBe(false);
  await expect(runtime.spawnSubagent(parent.id!, { task: "unexpected child" })).rejects.toThrow("PROFESSOR_SUBAGENTS_DISABLED");
  const child = await runtime.escalateToSubagents(parent.id!, "the design requires a multi-step implementation");
  expect(child.parentRunId).toBe(parent.id);
  expect(child.generation).toBe(parent.generation + 1);
  await expect(runtime.cancel(child.id!, parent.generation)).rejects.toThrow("DELEGATION_GENERATION_CONFLICT");
  expect(child.snapshot.subagentsEnabled).toBe(true);
  expect(child.snapshot.executionIntent).toBe("complex_work");
  expect(child.input.escalationReceiptId).toMatch(/^professor-escalation:/);
  const event = store.db.query<{ payload: string }>("SELECT payload FROM professor_run_events WHERE run_id=? AND payload LIKE ? LIMIT 1").get(parent.id!, "%execution.escalated%");
  expect(JSON.parse(event!.payload)).toMatchObject({ eventType: "execution.escalated", childRunId: child.id });
  store.db.close();
});

test("subagent escalation respects a disabled Professor binding", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repository = professorDevelopmentRepository(store.db);
  await repository.saveProfessorAgent({
    id: "professor.disabled-subagents", status: "active", revision: 1,
    payload: { id: "professor.disabled-subagents", name: "Disabled", kind: "developer", scope: "platform", status: "active", groupIds: [], defaultPromptRevision: "prompt:disabled:1", defaultSkillPackRevision: "skillpack:disabled:1", effort: "high", subagentsEnabled: false, permissionTemplate: "professor.standard", createdBy: "seed", createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" },
    createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z",
  });
  const runtime = new ProfessorRuntime(store.db);
  const parent = await runtime.start({ ...input, professorId: "professor.disabled-subagents", executionIntent: "ordinary_delegation", executionSource: "foreman", task: "advise on the design" });
  await expect(runtime.escalateToSubagents(parent.id!, "complexity discovered")).rejects.toThrow("PROFESSOR_SUBAGENTS_DISABLED");
  store.db.close();
});

test("Professor run routes enforce owner, project and generation and resume one frozen child on both stores", async () => {
  for (const prefix of ["/api/v1", "/api/async"] as const) {
    const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:").db
      : AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    if (prefix === "/api/async") await AsyncBusinessStore.open(db as AsyncProviderStateDatabase);
    try {
      const repo = professorDevelopmentRepository(db);
      const runtime = new ProfessorRuntime(db);
      const parent = await runtime.start({ ...input, executionSource: "professor", taskId: "consultation-issue" });
      const principal = { role: "professor", professorId: input.professorId, scoped: true, projects: new Set([input.projectId]) };
      const seen: string[] = [];
      const runtimeWorker = new ProfessorRuntimeWorker(runtime, { executor: async ctx => {
        seen.push(ctx.runId);
        return { output: { ok: true } };
      } });
      const post = async (path: string, body: Record<string, unknown>, actor = principal) => {
        const url = prefix + path;
        return (await handleProfessorDevelopmentHttp(new Request("http://localhost" + url, { method: "POST", body: JSON.stringify(body) }),
          url, actor, repo, (data, status = 200) => Response.json(data, { status }), prefix, runtime, { runtimeWorker }))!;
      };
      const canonical = `/professors/${parent.professorId}/runs/${parent.id}/escalate`;
      const alias = `/professor-runs/${parent.id}/escalate`;
      const command = { reason: "Several implementations are needed", generation: 1 };
      expect((await post(canonical.replace(input.professorId, "intruder"), command, { ...principal, professorId: "intruder" })).status).toBe(403);
      expect((await post(alias, command, { ...principal, projects: new Set(["elsewhere"]) })).status).toBe(403);
      expect((await post(canonical, { ...command, projectId: "other" })).status).toBe(400);
      expect((await post(alias, { ...command, generation: 9 })).status).toBe(409);
      const first = await post(canonical, command);
      expect(first.status).toBe(201);
      const child = await first.json() as { id: string; snapshot: { promptDigest: string } };
      expect(child.snapshot.promptDigest).toBe(parent.snapshot.promptDigest);
      const done = await runtimeWorker.dispatch(parent.id!);
      expect(done.status).toBe("completed");
      expect(done.id).toBe(child.id);
      expect(done.delegationId).toBe(parent.delegationId);
      const second = await post(alias, command);
      expect(await second.json()).toMatchObject({ id: child.id, receiptId: done.receiptId });
      expect(seen).toEqual([child.id]);
      expect(await runtime.list()).toHaveLength(2);
      runtimeWorker.stop();
    } finally { await db.close(); }
  }
});

test("Escalation rejects malformed, stale and recursive requests without executing another turn", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const runtime = new ProfessorRuntime(store.db);
    for (const patch of [{ generation: 0 }, { reason: "" }, { projectId: "other" }, { runId: "wrong" }, {}]) {
      const run = await runtime.start({ ...input, executionSource: Object.keys(patch).length ? "foreman" : "work-item" });
      const done = await runtime.execute(run.id!, async ctx => ({
        output: { kind: "professor.escalate", reason: "complex", runId: ctx.runId, generation: ctx.generation, ...patch },
      }));
      expect(done.status).toBe("failed");
      expect(done.receiptId).toBeTruthy();
    }
    expect(await runtime.list()).toHaveLength(5);
  } finally { store.db.close(); }
});

test("Professor runtime ignores caller-provided execution policy lineage", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const run = await runtime.start({
    ...input,
    executionIntent: undefined,
    executionSource: "foreman",
    task: "advise on the design",
    allowAutonomousEscalation: false,
    effortSelection: "configured",
    executionPolicyRevision: "forged-policy",
    executionPolicyReason: "forged reason",
  });
  expect(run.snapshot.executionIntent).toBe("ordinary_delegation");
  expect(run.snapshot.subagentsEnabled).toBe(false);
  expect(run.snapshot.allowAutonomousEscalation).toBe(true);
  expect(run.snapshot.effortSelection).toBe("highest_without_subagent_tier");
  expect(run.snapshot.executionPolicyRevision).toBe("professor-execution-policy/1");
  expect(run.snapshot.executionPolicyReason).not.toBe("forged reason");
  store.db.close();
});

test("Professor runtime derives intent from trusted task facts instead of caller intent", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const run = await runtime.start({
    ...input,
    task: "simple lookup",
    executionSource: "direct",
    executionIntent: "complex_work",
    subagentsEnabled: true,
  });
  expect(run.snapshot.executionIntent).toBe("simple_work");
  expect(run.snapshot.subagentsEnabled).toBe(false);
  expect(run.snapshot.effortSelection).toBe("configured");
  store.db.close();
});

test("Professor runtime worker schedules injected Harness executors and recovers fenced runs", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const first = await runtime.start({ ...input, task: "first" });
  const second = await runtime.start({ ...input, task: "second" });
  const seen: string[] = [];
  const worker = new ProfessorRuntimeWorker(runtime, {
    maxConcurrent: 1,
    executor: async context => {
      seen.push(context.runId);
      return { output: { runId: context.runId, harness: "injected" } };
    },
  });
  const results = await Promise.all([worker.dispatch(first.id!), worker.dispatch(second.id!)]);
  expect(results.every(result => result.status === "completed")).toBe(true);
  expect(seen).toEqual([first.id!, second.id!]);
  const stale = await runtime.start({ ...input, task: "stale" });
  await runtime.execute(stale.id!, async () => ({ output: "abandoned" }));
  const loaded = await runtime.get(stale.id!);
  expect(loaded?.status).toBe("completed");
  worker.stop();
  store.db.close();
});

test("Professor runtime worker turns a persisted running run into a new fenced generation", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const run = await runtime.start(input);
  const row = store.db.query<{ payload: string; status: string; revision: number }>("SELECT payload,status,revision FROM professor_runs WHERE id=?").get(run.id!);
  const payload = JSON.parse(row!.payload) as Record<string, unknown>;
  payload.status = "running";
  store.db.query("UPDATE professor_runs SET payload=?,status='running',revision=1 WHERE id=?").run(JSON.stringify(payload), run.id!);
  const worker = new ProfessorRuntimeWorker(runtime, { executor: async () => ({ output: "recovered" }) });
  const recovered = await worker.recover();
  expect(recovered).toHaveLength(1);
  expect(recovered[0]?.status).toBe("completed");
  expect(recovered[0]?.generation).toBe(3);
  worker.stop();
  store.db.close();
});

test("Professor runtime worker deduplicates concurrent dispatch for one run", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const run = await runtime.start(input);
  let calls = 0;
  const worker = new ProfessorRuntimeWorker(runtime, {
    executor: async () => { calls += 1; await new Promise(resolve => setTimeout(resolve, 10)); return { output: "once" }; },
  });
  const [left, right] = await Promise.all([worker.dispatch(run.id!), worker.dispatch(run.id!)]);
  expect(left.receiptId).toBe(right.receiptId);
  expect(calls).toBe(1);
  worker.stop();
  store.db.close();
});

test("a resume dispatched before the paused turn returns follows the new generation", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  const run = await runtime.start(input);
  const started = signal();
  const finish = signal();
  const generations: number[] = [];
  const worker = new ProfessorRuntimeWorker(runtime, { executor: async ctx => {
    generations.push(ctx.generation);
    started.resolve();
    await finish.promise;
    return { output: ctx.generation };
  } });
  try {
    const first = worker.dispatch(run.id!);
    await started.promise;
    await runtime.pause(run.id!);
    await runtime.resume(run.id!);
    const second = worker.dispatch(run.id!);
    finish.resolve();
    expect((await first).receiptId).toBe((await second).receiptId);
    expect(generations).toEqual([1, 3]);
    expect((await runtime.get(run.id!))?.output).toBe(3);
  } finally { worker.stop(); store.db.close(); }
});

test("live leases fence recovery, stale cancellation and competing escalation transitions", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const runtime = new ProfessorRuntime(store.db);
    const other = new ProfessorRuntime(store.db);
    const run = await runtime.start({ ...input, executionSource: "foreman" });
    const started = signal();
    const finish = signal();
    const worker = new ProfessorRuntimeWorker(runtime, { executor: async context => {
      started.resolve();
      await finish.promise;
      context.signal.throwIfAborted();
      return { output: "late" };
    } });
    const competing = new ProfessorRuntimeWorker(other, { executor: async () => ({ output: "unexpected replay" }) });
    const running = worker.dispatch(run.id!);
    await started.promise;
    expect(await competing.recover()).toEqual([]);
    await expect(other.cancel(run.id!, 2)).rejects.toThrow("DELEGATION_GENERATION_CONFLICT");
    const [first, second] = await Promise.all([
      runtime.escalateToSubagents(run.id!, "complex", { generation: 1 }),
      other.escalateToSubagents(run.id!, "complex", { generation: 1 }),
    ]);
    expect(first.id).toBe(second.id);
    finish.resolve();
    await worker.drain();
    expect((await running).id).toBe(first.id);
    expect((await runtime.get(run.id!))?.status).toBe("escalated");
    expect(await runtime.list()).toHaveLength(2);
    worker.stop();
    competing.stop();
  } finally { store.db.close(); }
});

test("default sync application fails a Professor run closed when no Harness is configured", async () => {
  const app = createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false });
  try {
    const response = await app.fetch(new Request("http://localhost/api/v1/professors/prof:default/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptLayers: [], permissionDigest: "permission:default", effort: "medium" }),
    }));
    expect(response.status).toBe(201);
    const queued = await response.json() as { id: string; status: string };
    expect(queued.status).toBe("queued");
    const deadline = Date.now() + 2_000;
    let status = "queued";
    while (Date.now() < deadline && status === "queued") {
      await new Promise(resolve => setTimeout(resolve, 10));
      status = String(app.store.db.query<{ status: string }>("SELECT status FROM professor_runs WHERE id=?").get(queued.id)?.status ?? "");
    }
    expect(status).toBe("failed");
    const payload = app.store.db.query<{ payload: string }>("SELECT payload FROM professor_runs WHERE id=?").get(queued.id);
    expect(JSON.parse(payload!.payload)).toMatchObject({ error: "PROFESSOR_EXECUTOR_UNAVAILABLE", receiptId: expect.stringMatching(/^receipt-.+/) });
  } finally {
    await app.shutdown();
  }
});
