import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { ideaRecordDigest } from "../src/idea-store";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const principal = { role: "professor", professorId: "professor.research", principalId: "professor.research", scoped: true, projects: new Set(["p"]) };

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`ideas preserve immutable original and expose revisions ${prefix}`, async () => {
    const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:") : await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repo = db.professorDevelopment;
    const call = async (path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(new Request("http://localhost" + prefix + path, { method, body: body === undefined ? undefined : JSON.stringify(body) }), prefix + path.split("?", 1)[0], principal, repo, response, prefix);
    try {
      const created = await call("/learning/ideas", "POST", { id: "idea-1", projectId: "p", requestId: "i1", subjectType: "epic", subjectId: "e1", kind: "hypothesis", title: "Video pipeline", body: "Original proposal", sourceType: "research", sourcePrincipalId: "spoofed", sourcePrincipalKind: "human", source: ["paper"], evidence: [{ url: "https://example.test" }], evidenceRefs: ["evidence-1"], counterEvidenceRefs: ["counter-1"], relatedIdeaIds: ["idea-0"], assumptions: ["GPU available"], confidence: 0.7, generatedByProfessor: "spoofed", sourceRunId: "run-1" });
      expect(created?.status).toBe(201); const first = await created!.json(); expect(first.idea.originalBody).toBe("Original proposal"); expect(first.idea.domainType).toBe("unknown"); expect(first.idea.digest).toMatch(/^sha256:/); expect(first.receipt.receiptId).toBeTruthy(); expect(first.idea.sourcePrincipalId).toBe("professor.research"); expect(first.idea.generatedByProfessor).toBe("professor.research"); expect(first.idea.evidenceRefs).toEqual(["evidence-1"]);
      const replay = await call("/learning/ideas", "POST", { id: "idea-1", projectId: "p", requestId: "i1", title: "Video pipeline", body: "Original proposal" }); expect(replay?.status).toBe(200);
      const requestReplay = await call("/learning/ideas", "POST", { projectId: "p", requestId: "i1", title: "Different", body: "Different" }); expect(requestReplay?.status).toBe(200); expect((await requestReplay!.json()).idea.id).toBe("idea-1");
      const update = await call("/learning/ideas/idea-1", "PUT", { projectId: "p", requestId: "i2", expectedRevision: 1, title: "Video pipeline v2", body: "Revised proposal" }); expect(update?.status).toBe(200); const second = await update!.json(); expect(second.idea.revision).toBe(2); expect(second.idea.originalBody).toBe("Original proposal");
      const history = await call("/learning/ideas/idea-1/revisions?projectId=p", "GET"); expect((await history!.json()).revisions).toHaveLength(2);
      const derived = await call("/learning/ideas/idea-1/derive", "POST", { projectId: "p", requestId: "i3", title: "Derived", body: "Derived body", sourceRevision: 2 }); expect(derived?.status).toBe(201); const child = await derived!.json(); expect(child.idea.derivedFromIdeaId).toBe("idea-1"); expect(child.idea.derivedFromRevision).toBe(2);
      const forbidden = await call("/learning/ideas", "POST", { projectId: "other", requestId: "x", title: "x", body: "x" }); expect(forbidden?.status).toBe(403);
      const listed = await call("/learning/ideas?projectId=p&limit=1", "GET"); const page = await listed!.json(); expect(page.ideas).toHaveLength(1); expect(page.nextCursor).toBeTruthy();
    } finally { await db.close(); }
  });
}

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`ideas persist host-classified domainType ${prefix}`, async () => {
    const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:") : await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repo = db.professorDevelopment;
    const call = async (id: string, domainType: string) => handleProfessorDevelopmentHttp(new Request(`http://localhost${prefix}/learning/ideas`, { method: "POST", body: JSON.stringify({ id, projectId: "p", requestId: id, subjectType: "epic", subjectId: id, title: id, body: "body", domainType }) }), prefix + "/learning/ideas", principal, repo, response, prefix);
    try {
      for (const domainType of ["technical", "mixed", "unknown"] as const) {
        const created = await call(`idea-${domainType}`, domainType); expect(created?.status).toBe(201);
        expect((await created!.json()).idea.domainType).toBe(domainType);
      }
      const revised = await handleProfessorDevelopmentHttp(new Request(`http://localhost${prefix}/learning/ideas/idea-technical`, { method: "PUT", body: JSON.stringify({ projectId: "p", requestId: "rev-technical", expectedRevision: 1, body: "body 2", title: "idea-technical v2" }) }), prefix + "/learning/ideas/idea-technical", principal, repo, response, prefix);
      expect((await revised!.json()).idea.domainType).toBe("technical");
    } finally { await db.close(); }
  });
}

test("idea archive remaps project and redacts source secrets while retaining revisions", async () => {
  const source = new SqliteStore(":memory:", ":memory:"); const target = new SqliteStore(":memory:", ":memory:"); const at = "2027-01-02T12:00:00.000Z";
  const repo = professorDevelopmentRepository(source.db);
  const payload = { id: "idea-archive", projectId: "source", subjectType: "task", subjectId: "task", requestId: "r", status: "active", revision: 1, generation: 0, title: "Archive", originalBody: "Original", body: "Original", source: { note: "vault://idea/secret" }, createdAt: at, updatedAt: at } as any;
  const digest = ideaRecordDigest(payload); payload.digest = digest;
  await repo.save("ideas", { id: payload.id, status: payload.status, revision: 1, payload, createdAt: at, updatedAt: at }, { project_id: "source", subject_type: "task", subject_id: "task", request_id: "r", generation: 0, digest });
  await repo.save("idea_revisions", { id: "idea-revision:idea-archive:1", status: payload.status, revision: 1, payload, createdAt: at, updatedAt: at }, { idea_id: payload.id, project_id: "source", idea_revision: 1, subject_type: "task", subject_id: "task", digest });
  const archive = captureProfessorDevelopmentArchiveSync(source.db, ["source"], at)!; expect(JSON.stringify(archive)).not.toContain("vault://idea/secret"); restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["source", "target"]]));
  const restored = professorDevelopmentRepository(target.db); expect((await restored.get("ideas", "idea-archive"))?.payload).toMatchObject({ projectId: "target", originalBody: "Original" }); expect((await restored.get("idea_revisions", "idea-revision:idea-archive:1"))?.payload).toMatchObject({ projectId: "target", revision: 1 }); source.db.close(); target.db.close();
});
