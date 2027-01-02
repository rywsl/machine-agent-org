import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { seedDefaultProfessorsAsync, seedDefaultProfessorsSync } from "../src/professor-defaults";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { handleUnifiedReviewHttp } from "../src/unified-review-http";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`Idea-bound creative advisory preserves subject revision and is idempotent ${prefix}`, async () => {
    const db = prefix === "/api/v1"
      ? new SqliteStore(":memory:", ":memory:")
      : await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repo = db.professorDevelopment;
    const principal = { role: "professor", professorId: "professor.research", principalId: "professor.research", scoped: true, projects: new Set(["p"]) };
    const call = (path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(
      new Request(`http://localhost${prefix}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      `${prefix}${path.split("?", 1)[0]}`, principal, repo, response, prefix,
    );
    try {
      if (prefix === "/api/v1") await seedDefaultProfessorsSync((db as SqliteStore).db);
      else await seedDefaultProfessorsAsync((db as AsyncBusinessStore).db);
      const created = await call("/learning/ideas", "POST", { id: "idea-advisory", projectId: "p", requestId: "idea-1", subjectType: "epic", subjectId: "epic-1", domainType: "business", title: "Video pipeline", body: "Build a video pipeline" });
      expect(created?.status).toBe(201);
      const advisory = await call("/learning/ideas/idea-advisory/advisory", "POST", { requestId: "advisory-1", question: "What should users notice first?", context: { audience: "editor" }, source: [{ title: "User interview", digest: "sha256:source" }], assumptions: ["Editors value fast feedback"], uncertainties: ["Team size is unknown"], counterEvidence: ["Existing workflow may already be sufficient"] });
      expect(advisory?.status).toBe(201);
      const body = await advisory!.json();
      expect(body).toMatchObject({ advisoryOnly: true, creativePerspective: true, executionAllowed: false, epistemicStatus: "unverified_hypothesis", subjectType: "idea", subjectId: "idea-advisory", ideaRevision: 1, validation: { status: "unverified", sourceCount: 1, assumptionCount: 1, uncertaintyCount: 1, counterEvidenceCount: 1 } });
      expect(body.originalBody).toContain("Idea: idea-advisory");
      const replay = await call("/learning/ideas/idea-advisory/advisory", "POST", { requestId: "advisory-1", question: "What should users notice first?", context: { audience: "editor" }, source: [{ title: "User interview", digest: "sha256:source" }], assumptions: ["Editors value fast feedback"], uncertainties: ["Team size is unknown"], counterEvidence: ["Existing workflow may already be sufficient"] });
      expect(replay?.status).toBe(200);
      const invalid = await call("/learning/ideas/idea-advisory/advisory", "POST", { requestId: "advisory-invalid", question: "bad", assumptions: ["vault://secret"] });
      expect(invalid?.status).toBe(400);
      for (const [requestId, field, value] of [
        ["advisory-empty", "uncertainties", [""]],
        ["advisory-shape", "assumptions", [{ unsupported: true }]],
        ["advisory-source", "source", [{ title: "Unpinned source" }]],
        ["advisory-null", "counterEvidence", [null]],
      ] as const) {
        const rejected = await call("/learning/ideas/idea-advisory/advisory", "POST", { requestId, question: "bad", [field]: value });
        expect(rejected?.status).toBe(400);
      }
      const list = await call("/learning/ideas/idea-advisory/advisories?projectId=p", "GET");
      expect((await list!.json()).advisories).toHaveLength(1);
      const projection = await call("/development/projects/p", "GET");
      const projectionBody = await projection!.json();
      expect(projectionBody.ideas).toHaveLength(1);
      expect(projectionBody.creativeAdvisories).toHaveLength(1);
      expect((await repo.list("delegations", "project_id=? AND recipient_id=?", ["p", "professor.creative_vision"]))).toHaveLength(1);
    } finally { await db.close(); }
  });

  test(`Idea is a first-class unified review subject ${prefix}`, async () => {
    const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:") : await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repo = db.professorDevelopment;
    const principal = { role: "professor", professorId: "professor.qa_verification", principalId: "professor.qa_verification", scoped: true, projects: new Set(["p"]) };
    try {
      if (prefix === "/api/v1") await seedDefaultProfessorsSync((db as SqliteStore).db);
      else await seedDefaultProfessorsAsync((db as AsyncBusinessStore).db);
      await repo.save("ideas", { id: "idea-review", status: "proposed", revision: 1, payload: { id: "idea-review", projectId: "p", subjectType: "epic", subjectId: "epic-1", domainType: "business", requestId: "idea", status: "proposed", revision: 1, generation: 0, title: "Review me", originalBody: "Body", body: "Body", createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z", digest: "sha256:idea" }, createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" }, { project_id: "p", subject_type: "epic", subject_id: "epic-1", request_id: "idea", generation: 0, digest: "sha256:idea" });
      const result = await handleUnifiedReviewHttp(new Request(`http://localhost${prefix}/review/cycles`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "p", subjectType: "idea", subjectId: "idea-review", subjectRevision: 1, requestId: "cycle-1", criteria: { kind: "creative-advisory" } }) }), `${prefix}/review/cycles`, principal, repo, response, prefix);
      expect(result?.status).toBe(201);
      expect((await result!.json()).cycle.subjectType).toBe("idea");
    } finally { await db.close(); }
  });
}

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`Human Lock keeps Idea advisory reviews out of final acceptance ${prefix}`, async () => {
    const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:") : await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repo = db.professorDevelopment;
    const research = { role: "professor", professorId: "professor.research", principalId: "professor.research", scoped: true, projects: new Set(["p"]) };
    const qa = { role: "professor", professorId: "professor.qa_verification", principalId: "professor.qa_verification", scoped: true, projects: new Set(["p"]) };
    const human = { role: "user", principalId: "human-1", principalKind: "human", scoped: true, projects: new Set(["p"]) };
    const callDev = (principal: typeof research, path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(new Request(`http://localhost${prefix}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), `${prefix}${path.split("?", 1)[0]}`, principal, repo, response, prefix);
    try {
      if (prefix === "/api/v1") await seedDefaultProfessorsSync((db as SqliteStore).db);
      else await seedDefaultProfessorsAsync((db as AsyncBusinessStore).db);
      await callDev(research, "/learning/ideas", "POST", { id: "idea-locked", projectId: "p", requestId: "idea-lock", subjectType: "epic", subjectId: "epic-lock", domainType: "business", title: "Locked idea", body: "Locked body" });
      const lock = await handleHumanLockHttp(new Request(`http://localhost${prefix}/human-locks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "p", selectorType: "subject", subjectType: "idea", subjectId: "idea-locked", selector: { subjectType: "idea", subjectId: "idea-locked" }, reason: "human review" }) }), `${prefix}/human-locks`, human, repo, response, prefix);
      expect(lock?.status).toBe(201);
      const cycle = await handleUnifiedReviewHttp(new Request(`http://localhost${prefix}/review/cycles`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "p", subjectType: "idea", subjectId: "idea-locked", subjectRevision: 1, requestId: "cycle-lock", criteria: { kind: "creative" } }) }), `${prefix}/review/cycles`, qa, repo, response, prefix);
      expect(cycle?.status).toBe(201);
      const cycleBody = await cycle!.json();
      const submit = await handleUnifiedReviewHttp(new Request(`http://localhost${prefix}/review/cycles/${cycleBody.cycle.reviewCycleId}/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "p", requestId: "submit-lock", decision: "accepted", subjectRevision: 1, workItemRevision: 1 }) }), `${prefix}/review/cycles/${cycleBody.cycle.reviewCycleId}/submit`, qa, repo, response, prefix);
      expect(submit?.status).toBe(201);
      expect((await submit!.json()).cycle.status).toBe("human_approval_pending");
    } finally { await db.close(); }
  });
}

test("creative advisory archive preserves the Idea subject and redacts secrets", async () => {
  const source = new SqliteStore(":memory:", ":memory:");
  const target = new SqliteStore(":memory:", ":memory:");
  try {
    await seedDefaultProfessorsSync(source.db);
    const repo = source.professorDevelopment;
    await repo.save("creative_advisories", { id: "creative-advisory:archive", status: "completed", revision: 1, payload: {
      projectId: "source", callerId: "professor.research", callerKind: "professor", requestId: "archive", subjectId: "idea-archive", subjectType: "idea",
      originalBody: "Creative advisory request\n\nContext: vault://secret", requestDigest: "sha256:req", receiptId: "creative-receipt:archive", digest: "sha256:advisory",
      result: { advisoryOnly: true, epistemicStatus: "unverified_hypothesis" }, createdAt: "2027-01-01T00:00:00.000Z",
    }, createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" }, { project_id: "source", caller_id: "professor.research", request_id: "archive", subject_id: "idea-archive", run_id: null, delegation_id: null, receipt_id: "creative-receipt:archive", digest: "sha256:advisory" });
    const archive = captureProfessorDevelopmentArchiveSync(source.db, ["source"], "2027-01-01T00:00:00.000Z")!;
    expect(JSON.stringify(archive)).not.toContain("vault://secret");
    restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["source", "target"]]));
    const restored = await target.professorDevelopment.get("creative_advisories", "creative-advisory:archive");
    expect(restored?.payload).toMatchObject({ projectId: "target", subjectType: "idea", subjectId: "idea-archive", result: { advisoryOnly: true } });
  } finally { source.db.close(); target.db.close(); }
});
