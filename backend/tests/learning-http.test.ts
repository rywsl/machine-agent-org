import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";
import { professorDevelopmentRepository } from "../src/professor-development-store";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const principal = { role: "professor", professorId: "professor.research", principalId: "professor.research", scoped: true, projects: new Set(["p"]) };

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`learning records sync/async scope, idempotency, revision and cursor ${prefix}`, async () => {
    const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:") : await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repo = db.professorDevelopment;
    const call = async (path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(new Request("http://localhost" + prefix + path, { method, body: body === undefined ? undefined : JSON.stringify(body) }), prefix + path.split("?", 1)[0], principal, repo, response, prefix);
    try {
      const first = await call("/learning/records", "POST", { id: "l1", projectId: "p", kind: "reflect", subjectType: "task", subjectId: "task-1", requestId: "r1", content: { outcome: "ok" } });
      expect(first?.status).toBe(201);
      const payload = await first!.json(); expect(payload.record.digest).toMatch(/^sha256:/); expect(payload.receipt.requestId).toBe("r1");
      const replay = await call("/learning/records", "POST", { id: "l1", projectId: "p", kind: "reflect", subjectType: "task", subjectId: "task-1", requestId: "r1", content: { outcome: "ok" } });
      expect(replay?.status).toBe(200); expect((await replay!.json()).record.digest).toBe(payload.record.digest);
      const edit = await call("/learning/records/l1", "PUT", { projectId: "p", kind: "reflect", subjectType: "task", subjectId: "task-1", requestId: "r2", expectedRevision: 1, content: { outcome: "changed" } });
      expect(edit?.status).toBe(200); expect((await edit!.json()).record.revision).toBe(2);
      const forbidden = await call("/learning/records", "POST", { projectId: "other", kind: "knowledge", subjectId: "x", content: "secret" });
      expect(forbidden?.status).toBe(403);
      for (let i = 0; i < 3; i++) await call("/learning/records", "POST", { id: `k${i}`, projectId: "p", kind: i === 0 ? "ruminate" : i === 1 ? "meditate" : "knowledge", subjectType: "task", subjectId: "task-1", requestId: `k${i}`, content: `entry-${i}` });
      const listed = await call("/learning/scan?projectId=p&limit=2", "GET"); const page = await listed!.json(); expect(page.records).toHaveLength(2); expect(page.nextCursor).toBeTruthy();
      const next = await call(`/learning/scan?projectId=p&limit=10&cursor=${encodeURIComponent(page.nextCursor)}`, "GET"); expect((await next!.json()).records.length).toBeGreaterThan(0);
      const since = await call(`/learning/scan?projectId=p&since=${encodeURIComponent(new Date(0).toISOString())}`, "GET"); expect((await since!.json()).records.length).toBe(4);
      const reflection = await call("/learning/reflect", "POST", { projectId: "p", subjectType: "task", subjectId: "task-1", requestId: "reflect-1", id: "reflect-1", content: { note: "measured" } });
      expect(reflection?.status).toBe(201);
      const rumination = await call("/learning/ruminate", "POST", { projectId: "p", subjectType: "task", subjectId: "task-1", requestId: "ruminate-1", id: "ruminate-1", sourceIds: ["reflect-1", "l1"] });
      expect(rumination?.status).toBe(201); expect((await rumination!.json()).record.content.synthesisDigest).toMatch(/^sha256:/);
      const meditation = await call("/learning/meditate", "POST", { projectId: "p", subjectType: "task", subjectId: "task-1", requestId: "meditate-1", id: "meditate-1", sourceIds: ["ruminate-1", "reflect-1"] });
      expect(meditation?.status).toBe(201); expect((await meditation!.json()).record.content.knowledgeDigest).toMatch(/^sha256:/);
    } finally { await db.close(); }
  });
}

test("learning archive remaps project and never resumes queued reflection", async () => {
  const source = new SqliteStore(":memory:", ":memory:"); const target = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(source.db); const at = "2027-01-02T12:00:00.000Z";
  await repo.saveLearningRecord({ id: "queued", status: "queued", revision: 1, payload: { id: "queued", projectId: "source", kind: "ruminate", subjectType: "task", subjectId: "task", requestId: "r", status: "queued", revision: 1, generation: 1, content: "reason", createdAt: at, updatedAt: at } });
  await repo.saveLearningRecord({ id: "done", status: "completed", revision: 1, payload: { id: "done", projectId: "source", kind: "knowledge", subjectType: "task", subjectId: "task", requestId: "d", status: "completed", revision: 1, generation: 1, content: { fact: "fact", log: "Bearer secret-value vault://learning/credential" }, createdAt: at, updatedAt: at } });
  const archive = captureProfessorDevelopmentArchiveSync(source.db, ["source"], at)!; expect(JSON.stringify(archive)).not.toContain("secret-value"); expect(JSON.stringify(archive)).not.toContain("vault://learning/credential"); restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["source", "target"]]));
  const restored = professorDevelopmentRepository(target.db); expect((await restored.get("learning_records", "queued"))?.payload).toMatchObject({ projectId: "target", status: "needs_review", generation: 2, archiveRestore: { replayed: false } });
  expect((await restored.get("learning_records", "done"))?.payload).toMatchObject({ projectId: "target", status: "completed", content: { fact: "fact" } }); source.db.close(); target.db.close();
});
