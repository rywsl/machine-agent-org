import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { ProfessorDevelopmentRepository } from "../src/professor-development-store";
import { ProfessorRuntime, ProfessorRuntimeWorker, type ProfessorExecutor } from "../src/professor-runtime";

const projectId = "video";
const foreman = { role: "foreman", principalId: "foreman", scoped: true, projects: new Set([projectId]) };
const professor = { ...foreman, role: "professor", principalId: "account:research", professorId: "professor.research" };
const request = { recipientPrincipalId: "professor.research", body: "  Investigate codecs.\r\n", requestId: "codec%_1" };
const originalBody = "\n  # Video\r\nTest evidence 📹  \n";
const respond = (body: unknown, status = 200) => Response.json(body, { status });

async function fixture(prefix: "/api/v1" | "/api/async", executor?: ProfessorExecutor) {
  const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:").db
    : (await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })))).db;
  const store = new ProfessorDevelopmentRepository(db);
  const runtime = new ProfessorRuntime(db);
  const calls: string[] = [];
  const worker = new ProfessorRuntimeWorker(runtime, { executor: async context => {
    calls.push(context.task!);
    if (executor) return executor(context);
    return { originalBody, output: { report: "Video", sources: ["https://example.test/codecs"] }, artifacts: ["artifact:codecs"] };
  } });
  const call = async (method: "GET" | "POST", operation: string, data: Record<string, unknown> = {}, actor: typeof foreman & { principalKind?: string } = foreman) => {
    const path = `${prefix}/delegations/${operation}`;
    const url = new URL(path, "http://localhost");
    const args = { projectId, ...data };
    if (method === "GET") for (const [key, value] of Object.entries(args)) url.searchParams.set(key, String(value));
    const response = await handleProfessorDevelopmentHttp(new Request(url, {
      method, body: method === "POST" ? JSON.stringify(args) : undefined,
    }), path, actor, store, respond, prefix, runtime, { runtimeWorker: worker });
    if (!response) throw new Error("DELEGATION_HTTP_UNHANDLED");
    return response;
  };
  const ok = async (method: "GET" | "POST", operation: string, data: Record<string, unknown> = {}, actor = foreman) => {
    const response = await call(method, operation, data, actor);
    const result = JSON.parse(await response.text());
    if (!response.ok) throw new Error(`${operation}: ${response.status} ${result.code}`);
    expect(response.headers.get("cache-control")).toContain("no-store");
    return result;
  };
  return { db, store, runtime, worker, calls, call, ok };
}

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`${prefix} cancellation fences an active run and discards a late reply`, async () => {
    let started!: () => void;
    let release!: () => void;
    let signal!: AbortSignal;
    const start = new Promise<void>(resolve => { started = resolve; });
    const finish = new Promise<void>(resolve => { release = resolve; });
    const { db, store, runtime, worker, ok, call } = await fixture(prefix, async context => {
      signal = context.signal;
      started();
      await finish;
      return { originalBody: "late", output: "late" };
    });
    try {
      const { delegation } = await ok("POST", "create", { ...request, dispatch: true });
      await start;
      const { delegationId } = delegation;
      const current = (await ok("GET", "get", { delegationId })).delegation;
      expect(current.status).toBe("running");
      const command = { delegationId, generation: current.generation, requestId: "cancel-active" };
      expect((await call("POST", "cancel", { ...command, generation: current.generation + 1 })).status).toBe(409);
      expect(signal.aborted).toBe(false);
      const stopped = await ok("POST", "cancel", command);
      expect(stopped.delegation.status).toBe("cancelled");
      expect(signal.aborted).toBe(true);
      expect((await ok("POST", "cancel", command)).receiptId).toBe(stopped.receiptId);
      release();
      await worker.drain();
      expect((await runtime.get(current.recipientRunId))?.status).toBe("cancelled");
      expect(await store.list("delegation_replies")).toHaveLength(0);
    } finally { release(); worker.stop(); await db.close(); }
  });

  test(`${prefix} legacy message API links a single project request and preserves exact message keys`, async () => {
    const { db, store, runtime, worker, calls, ok } = await fixture(prefix);
    const path = `${prefix}/professors/professor.research/messages`;
    const message = async (input?: Record<string, unknown>, actor = foreman) => {
      const url = new URL(path, "http://localhost");
      if (!input) url.searchParams.set("projectId", projectId);
      const response = await handleProfessorDevelopmentHttp(new Request(url, {
        method: input ? "POST" : "GET", body: input && JSON.stringify({ projectId, ...input }),
      }), path, actor, store, respond, prefix, runtime, { runtimeWorker: worker });
      if (!response) throw new Error("MESSAGE_ROUTE_UNHANDLED");
      return { status: response.status, value: JSON.parse(await response.text()) };
    };
    try {
      const input = { body: { text: "What about codecAA1?", token: "sensitive" }, idempotencyKey: "codec%_1" };
      expect((await message({ ...input, senderId: "professor.other" })).status).toBe(403);
      expect((await message({ ...input, projectId: "other" })).status).toBe(403);
      const first = await message(input);
      expect(first.status).toBe(201);
      expect(first.value.body).toEqual({ text: "What about codecAA1?", token: "[redacted]" });
      const repeat = await message({ ...input, body: "changed" });
      expect(repeat).toEqual(first);
      const { messageId, delegationId } = first.value;
      expect((await store.get("professor_messages", messageId))?.payload.body).toBeUndefined();
      expect((await ok("GET", "search")).items).toHaveLength(1);
      expect((await ok("GET", "context", { delegationId })).items[0].messageId).toBe(messageId);
      expect((await ok("GET", "get", { delegationId })).body).toBe(JSON.stringify(first.value.body));
      const different = await message({ body: "new", idempotencyKey: "codecAA1" });
      expect(different.value.messageId).not.toBe(messageId);
      expect((await message(undefined, professor)).value).toHaveLength(2);
      const linked = await runtime.sendMessage("professor.factory_systems", "professor.research", "Check VRAM", { projectId, idempotencyKey: "codecAA1" });
      expect(linked.delegationId).not.toBe(different.value.delegationId);
      expect((await ok("GET", "get", { delegationId: linked.delegationId })).body).toBe("Check VRAM");
      await store.saveProfessorMessage({ id: "old", status: "delivered", payload: {
        senderId: "foreman", recipientId: "professor.research", projectId, body: "old answer", idempotencyKey: "existing",
      } });
      expect((await message({ body: "retry", idempotencyKey: "existing" })).value.body).toBe("old answer");
      expect((await ok("GET", "get", { delegationId: "old" })).delegation.kind).toBe("legacy_unlinked");
      expect(await store.list("delegations")).toHaveLength(3);
      await db.exec("CREATE TRIGGER fail_message BEFORE INSERT ON professor_messages BEGIN SELECT RAISE(ABORT, 'sensitive rollback detail'); END");
      const failure = await message({ body: "test fault", idempotencyKey: "fault" });
      expect(failure.status).toBe(500);
      expect(JSON.stringify(failure.value)).not.toContain("sensitive");
      expect(await store.list("delegations")).toHaveLength(3);
      expect(await store.list("delegation_receipts")).toHaveLength(3);
      expect(calls).toHaveLength(0);
    } finally { worker.stop(); await db.close(); }
  });

  test(`${prefix} queues, dispatches once and serves the original request, reply, lineage and followup`, async () => {
    const { db, worker, calls, ok, call } = await fixture(prefix);
    try {
      const { delegation } = await ok("POST", "create", request);
      const { delegationId, generation } = delegation;
      expect(delegation).toMatchObject({ projectId, senderPrincipalId: foreman.principalId, recipientPrincipalId: professor.professorId });
      expect((await ok("POST", "create", request)).delegation.delegationId).toBe(delegationId);
      expect((await ok("GET", "get", { delegationId })).body).toBe(request.body);
      for (const action of ["outbox", "search", "inbox"]) {
        const page = await ok("GET", action, { limit: 1 }, action === "inbox" ? professor : foreman);
        expect(page.items[0]).toMatchObject({ delegationId });
        expect(JSON.stringify(page)).not.toContain("Investigate codecs");
      }
      expect(calls).toHaveLength(0);
      const dispatch = { delegationId, generation, requestId: "run" };
      expect((await call("POST", "dispatch", { ...dispatch, generation: generation + 1 })).status).toBe(409);
      const started = await ok("POST", "dispatch", dispatch);
      await worker.drain();
      expect((await ok("POST", "dispatch", dispatch)).receiptId).toBe(started.receiptId);
      expect((await ok("POST", "create", request)).receiptId).toBe(delegation.receiptId);
      const reply = await ok("GET", "reply", { delegationId });
      expect(reply.body).toBe(originalBody);
      expect(reply.structuredResult).toMatchObject({ report: "Video" });
      expect(reply.reply.runSnapshotDigest).toBeTruthy();
      const { replyId, receiptId } = reply.reply;
      expect(replyId).toBeTruthy();
      expect(receiptId).toBeTruthy();
      const followup = { delegationId, replyId, requestId: "gpu", question: "Does it run with 8 GB?", dispatch: true };
      const asked = await ok("POST", "followup", followup);
      await worker.drain();
      expect((await ok("POST", "followup", followup)).receiptId).toBe(asked.receiptId);
      await worker.drain();
      const next = asked.delegation.delegationId;
      expect(next).not.toBe(delegationId);
      expect(calls).toHaveLength(2);
      expect((await ok("GET", "reply", { delegationId: next })).reply.replyId).not.toBe(replyId);
      expect((await ok("GET", "reply", { delegationId, replyId })).body).toBe(originalBody);
      for (const action of ["context", "evidence", "history", "receipt"]) {
        const page = await ok("GET", action, action === "receipt" ? { receiptId } : { delegationId, replyId });
        expect(page.items.length).toBeGreaterThan(0);
      }
      const lineage = await ok("GET", "lineage", { delegationId: next, direction: "upstream", depth: 2 });
      expect(JSON.stringify(lineage.items)).toContain(delegationId);
      expect(JSON.stringify(lineage)).not.toContain("Test evidence");
      await ok("GET", "stale", { delegationId: next });
      expect(calls).toHaveLength(2);
    } finally { worker.stop(); await db.close(); }
  });

  test(`${prefix} rejects identity, scope, generation and reply forgery and honors binding revocation`, async () => {
    const { db, store, worker, calls, ok, call } = await fixture(prefix);
    try {
      for (const forged of [{ senderId: "fake" }, { senderPrincipalId: "fake" }, { recipientId: "fake" },
        { runId: "forged" }, { senderRunId: "fake" }, { projectId: "other" }, { generation: 1 }, { leaseToken: "fake" }]) {
        expect((await call("POST", "create", { ...request, ...forged })).status).toBe(403);
      }
      expect((await call("POST", "reply", { originalBody })).status).toBe(405);
      expect((await call("GET", "search", {}, { ...foreman, role: "operator" })).status).toBe(403);
      expect((await call("GET", "inbox", { professorId: "other" }, professor)).status).toBe(403);
      expect(await store.list("delegations")).toHaveLength(0);
      const first = (await ok("POST", "create", request)).delegation;
      for (const role of ["viewer", "user"]) {
        const reader = { ...foreman, role, principalKind: "human", principalId: "user:reader" };
        expect((await call("GET", "search", {}, reader)).status).toBe(200);
        expect((await call("GET", "search", { projectId: "other" }, reader)).status).toBe(403);
        expect((await call("POST", "create", request, reader)).status).toBe(403);
      }
      const second = (await ok("POST", "create", { ...request, requestId: "codecAA1" })).delegation;
      expect(second.delegationId).not.toBe(first.delegationId);
      const { delegationId, generation } = first;
      const other = { ...foreman, projects: new Set(["other"]) };
      for (const action of ["get", "lineage", "history", "evidence"]) {
        const response = await call("GET", action, { projectId: "other", delegationId }, other);
        expect([403, 404]).toContain(response.status);
        expect(await response.text()).not.toContain("Investigate codecs");
      }
      expect((await ok("GET", "get", { delegationId }, professor)).body).toBe(request.body);
      await db.query("UPDATE professor_tool_bindings SET status='disabled' WHERE professor_id=? AND tool_id=?").run(professor.professorId, "delegation.get");
      expect((await call("GET", "get", { delegationId }, professor)).status).toBe(403);
      const cancel = { requestId: "stop", delegationId, generation };
      expect((await call("POST", "cancel", { ...cancel, generation: generation + 1 })).status).toBe(409);
      await ok("POST", "cancel", cancel);
      expect((await ok("GET", "get", { delegationId })).delegation.status).toBe("cancelled");
      expect(calls).toHaveLength(0);
    } finally { worker.stop(); await db.close(); }
  });
}
