import { expect, test } from "bun:test";
import { classifyDiagnostic, canAutoRetryDiagnostic, persistDiagnostic } from "../src/diagnostic";
import { handleDiagnosticHttp } from "../src/diagnostic-http";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";

test("diagnostic envelope classifies unknown effects and refuses blind retry", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const repo = professorDevelopmentRepository(store.db);
    const classified = classifyDiagnostic(new Error("SSH_DISCONNECTED_UNKNOWN_EFFECT"));
    expect(classified).toMatchObject({ category: "execution", unknownEffect: true, recovery: "reconcile_only" });
    expect(canAutoRetryDiagnostic(classified as never)).toBe(false);
    const first = await persistDiagnostic(repo, { ...classified, projectId: "p", source: "machine", operation: "ssh.exec", requestId: "r1", status: "needs_reconcile", recovery: "reconcile_only", context: { token: "secret-value", host: "server" } });
    const second = await persistDiagnostic(repo, { ...classified, projectId: "p", source: "machine", operation: "ssh.exec", requestId: "r1", status: "needs_reconcile", recovery: "reconcile_only", context: { token: "changed" } });
    expect(second).toEqual(first);
    expect(first.status).toBe("needs_reconcile");
    expect(JSON.stringify(first)).not.toContain("secret-value");
    expect(await repo.list("diagnostic_envelopes", "project_id=?", ["p"])).toHaveLength(1);
    expect(await repo.list("mao_action_receipts", "project_id=?", ["p"])).toHaveLength(1);
    expect(await repo.list("professor_audit_events", "project_id=?", ["p"])).toHaveLength(1);
  } finally { store.db.close(); }
});

test("diagnostic HTTP sync route enforces project scope and idempotent request IDs", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const repo = professorDevelopmentRepository(store.db);
    const principal = { role: "foreman", principalId: "foreman", principalKind: "agent", scoped: true, projects: new Set(["p"]) };
    const respond = (body: unknown, status = 200) => Response.json(body, { status });
    const post = (projectId: string, requestId: string) => handleDiagnosticHttp(new Request("http://localhost/api/v1/diagnostics", { method: "POST", body: JSON.stringify({ projectId, category: "provider", code: "PROVIDER_TIMEOUT", message: "provider timeout", source: "forged", requestId }) }), "/api/v1/diagnostics", principal, repo, respond, "/api/v1");
    expect((await post("outside", "r0"))?.status).toBe(403);
    const first = await post("p", "r1");
    expect(first?.status).toBe(201);
    const second = await post("p", "r1");
    expect(second?.status).toBe(201);
    expect((await (await handleDiagnosticHttp(new Request("http://localhost/api/v1/diagnostics?projectId=p"), "/api/v1/diagnostics", principal, repo, respond, "/api/v1"))?.json())?.items).toHaveLength(1);
  } finally { store.db.close(); }
});

test("diagnostic async persistence and archive restore retain reconcile state", async () => {
  const sourceDb = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const target = new SqliteStore(":memory:", ":memory:");
  try {
    const source = await AsyncBusinessStore.open(sourceDb);
    const envelope = await persistDiagnostic(source.professorDevelopment, { projectId: "p", category: "human_action", code: "PAYMENT_REQUIRED", message: "Scan QR", source: "foreman", requestId: "pay-1", unknownEffect: true, humanActionRequired: true, status: "needs_reconcile", recovery: "reconcile_only", context: { url: "https://example.test" } });
    expect(envelope.status).toBe("needs_reconcile");
    const rows = await source.professorDevelopment.list("diagnostic_envelopes", "project_id=?", ["p"]);
    expect(rows).toHaveLength(1);
    const archive = captureProfessorDevelopmentArchiveSync(target.db, [], new Date().toISOString());
    expect(archive).toBeUndefined();
    const syncSource = new SqliteStore(":memory:", ":memory:");
    const syncRepo = professorDevelopmentRepository(syncSource.db);
    await persistDiagnostic(syncRepo, { ...envelope, source: "foreman", requestId: "pay-archive" });
    const portable = captureProfessorDevelopmentArchiveSync(syncSource.db, ["p"], new Date().toISOString())!;
    expect(portable.rows.some(row => row.table === "diagnostic_envelopes")).toBe(true);
    const restored = restoreProfessorDevelopmentArchiveSync(target.db, portable, new Map([["p", "p2"]]));
    expect(restored.restored).toBeGreaterThan(0);
    expect((target.db.query("SELECT payload FROM diagnostic_envelopes WHERE project_id=?").get("p2") as { payload: string }).payload).toContain("needs_reconcile");
    syncSource.db.close();
  } finally { await sourceDb.close(); target.db.close(); }
});

test("diagnostic async HTTP route has the same idempotent scope contract", async () => {
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  try {
    const store = await AsyncBusinessStore.open(db);
    const repo = store.professorDevelopment;
    const principal = { role: "service", principalId: "mao.service", scoped: true, projects: new Set(["async-p"]) };
    const respond = (body: unknown, status = 200) => Response.json(body, { status });
    const request = () => new Request("http://localhost/api/async/diagnostics", { method: "POST", body: JSON.stringify({ projectId: "async-p", category: "dependency", code: "DEPENDENCY_MISSING", message: "dependency unavailable", source: "ignored", requestId: "async-1" }) });
    expect((await handleDiagnosticHttp(request(), "/api/async/diagnostics", principal, repo, respond, "/api/async"))?.status).toBe(201);
    expect((await handleDiagnosticHttp(request(), "/api/async/diagnostics", principal, repo, respond, "/api/async"))?.status).toBe(201);
    const get = await handleDiagnosticHttp(new Request("http://localhost/api/async/diagnostics?projectId=async-p"), "/api/async/diagnostics", principal, repo, respond, "/api/async");
    expect((await get?.json()).items).toHaveLength(1);
  } finally { await db.close(); }
});
