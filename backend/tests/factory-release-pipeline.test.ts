import { expect, test } from "bun:test";
import { approveProductionCandidate, assertCandidateEvidence, assertEmergencyAction, createProductionCandidate, FactoryReleasePipeline, transitionPublication, verifyProductionCandidate, type PublicationAttempt } from "../src/factory-release-pipeline";
import { handleFactoryReleasePipelineHttp } from "../src/factory-release-pipeline-http";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const candidateInput = () => ({ id: "candidate-1", projectId: "project-1", sourceEnvironment: "test" as const, sourceEnvironmentRevision: "test-rev", repositoryRevision: { app: "commit-1" }, configurationDigest: digest("a"), permissionScopeDigest: digest("b"), productionUnitDigest: digest("c"), productionLineDigest: digest("d"), acceptanceCriteriaDigest: digest("e"), experimentReceiptIds: ["experiment-1"], testReceiptIds: ["test-1"], qaVerificationReceiptId: "qa-1", qaVerificationDigest: digest("f"), createdBy: "factory", createdAt: "2027-01-01T00:00:00.000Z" });
const evidence = () => ({ qaReceiptId: "qa-1", qaReceiptDigest: digest("f"), qaStatus: "accepted" as const, acceptanceCriteriaDigest: digest("e"), sourceEnvironmentRevision: "test-rev", repositoryRevision: { app: "commit-1" }, configurationDigest: digest("a"), permissionScopeDigest: digest("b") });

test("candidate requires QA evidence and Foreman approval before publication", () => {
  const draft = createProductionCandidate(candidateInput());
  expect(() => assertCandidateEvidence(draft, { ...evidence(), qaStatus: "accepted", sourceEnvironmentRevision: "stale" })).toThrow();
  const verified = verifyProductionCandidate(draft, evidence());
  expect(verified.status).toBe("verified");
  expect(() => approveProductionCandidate(verified, { approverId: "professor.factory_systems", approverRole: "factory_systems", at: "2027-01-01T00:01:00.000Z" }, evidence())).toThrow();
  const approved = approveProductionCandidate(verified, { approverId: "foreman", approverRole: "foreman", at: "2027-01-01T00:01:00.000Z" }, evidence());
  expect(approved.candidate.status).toBe("approved");
  expect(approved.approval.candidateDigest).toBe(verified.candidateDigest);
});

test("publication unknown requires reconciliation and cannot be retried blindly", () => {
  const base: PublicationAttempt = { id: "publication:req-1", candidateId: "candidate-1", projectId: "project-1", requestId: "req-1", status: "queued", candidateDigest: digest("a"), expectedGeneration: 1, leaseToken: "lease", createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" };
  const running = transitionPublication(base, { type: "start" });
  const unknown = transitionPublication(running, { type: "unknown", error: "lost host" });
  expect(unknown.status).toBe("unknown");
  expect(() => transitionPublication(unknown, { type: "start" })).toThrow();
  const reconciled = transitionPublication(unknown, { type: "reconcile", receiptId: "reconcile-1" });
  expect(reconciled.status).toBe("reconciled");
});

test("emergency actions are fenced and limited to predefined operations", () => {
  expect(() => assertEmergencyAction({ action: "stop_line", actorRole: "factory_systems", reason: "safety", targetGeneration: 2, leaseToken: "lease" })).not.toThrow();
  expect(() => assertEmergencyAction({ action: "stop_line", actorRole: "professor" as never, reason: "safety", targetGeneration: 2, leaseToken: "lease" })).toThrow();
  expect(() => assertEmergencyAction({ action: "arbitrary" as never, actorRole: "foreman", reason: "safety", targetGeneration: 2, leaseToken: "lease" })).toThrow();
});

test("release routes fail closed when the host publication adapter is not configured", async () => {
  const request = new Request("http://localhost/api/v1/development/projects/project-1/release/candidates", { method: "GET" });
  const result = await handleFactoryReleasePipelineHttp(request, "/api/v1/development/projects/project-1/release/candidates", { role: "foreman", principalId: "foreman-1" }, undefined, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1");
  expect(result?.status).toBe(503);
  expect(await result?.json()).toMatchObject({ code: "RELEASE_PIPELINE_UNAVAILABLE" });
});

test("release HTTP fences governance writes and project scope", async () => {
  const candidate = createProductionCandidate(candidateInput());
  const publication = { id: "publication:foreign", candidateId: candidate.id, projectId: candidate.projectId, requestId: "foreign", status: "unknown", candidateDigest: candidate.candidateDigest, expectedGeneration: 1, leaseToken: "lease", createdAt: candidate.createdAt, updatedAt: candidate.createdAt };
  const pipeline = {
    getCandidate: async () => candidate,
    getPublication: async () => publication,
    verify: async () => candidate,
    approve: async () => ({ candidate, approval: {} }),
    approveAndPublish: async () => ({ candidate, approval: {}, publication }),
    publish: async () => publication,
    reconcile: async () => publication,
    listCandidates: async () => [candidate],
    create: async () => candidate,
    emergency: async (action: unknown) => action,
    humanLockResolution: async () => ({ locked: false }),
    humanLockApproved: async () => false,
  } as any;
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const request = (path: string, principal: Record<string, unknown>, body: unknown) => handleFactoryReleasePipelineHttp(
    new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    path, principal, pipeline, respond, "/api/v1",
  );
  const evidenceBody = { evidence: evidence(), leaseToken: "lease", requestId: "request" };
  const professor = await request(`/api/v1/development/release/candidates/${candidate.id}/approve`, { role: "professor", professorId: "professor.factory_systems", scoped: false }, evidenceBody);
  expect(professor?.status).toBe(403);
  expect(await professor!.json()).toMatchObject({ code: "RELEASE_FOREMAN_APPROVAL_REQUIRED" });
  const foreign = await request(`/api/v1/development/release/candidates/${candidate.id}/publish`, { role: "foreman", principalId: "foreman", scoped: true, projects: new Set(["other-project"]) }, { leaseToken: "lease" });
  expect(foreign?.status).toBe(403);
  expect(await foreign!.json()).toMatchObject({ code: "FORBIDDEN_SCOPE" });
  const reconcile = await request(`/api/v1/development/release/publications/${publication.id}/reconcile`, { role: "professor", professorId: "professor.factory_systems" }, { receiptId: "receipt" });
  expect(reconcile?.status).toBe(403);
});

test("release HTTP requires a lease token for direct publication", async () => {
  const candidate = createProductionCandidate(candidateInput());
  const pipeline = { getCandidate: async () => candidate, publish: async () => ({}), humanLockResolution: async () => ({ locked: false }), humanLockApproved: async () => false } as any;
  const request = new Request(`http://localhost/api/v1/development/release/candidates/${candidate.id}/publish`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ evidence: evidence() }) });
  const result = await handleFactoryReleasePipelineHttp(request, new URL(request.url).pathname, { role: "foreman", principalId: "foreman" }, pipeline, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1");
  expect(result?.status).toBe(400);
  expect(await result!.json()).toMatchObject({ code: "RELEASE_LEASE_REQUIRED" });
});

test("direct publication uses the durable approved candidate and does not require replayed QA evidence", async () => {
  const verified = verifyProductionCandidate(createProductionCandidate(candidateInput()), evidence());
  const approved = approveProductionCandidate(verified, { approverId: "foreman", approverRole: "foreman", at: "2027-01-01T00:01:00.000Z" }, evidence()).candidate;
  let called = false;
  const pipeline = { getCandidate: async () => approved, publish: async (_id: string, _requestId: string, lease: string) => { called = lease === "lease"; return { id: "publication:request", status: "running" }; }, humanLockResolution: async () => ({ locked: false }), humanLockApproved: async () => false } as any;
  const request = new Request(`http://localhost/api/v1/development/release/candidates/${approved.id}/publish`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "request", leaseToken: "lease" }) });
  const result = await handleFactoryReleasePipelineHttp(request, new URL(request.url).pathname, { role: "foreman", principalId: "foreman" }, pipeline, (body, status = 200) => new Response(JSON.stringify(body), { status }), "/api/v1");
  expect(result?.status).toBe(202);
  expect(called).toBe(true);
});

test("Foreman approval command can atomically continue into automatic publication", async () => {
  const rows = new Map<string, any>();
  const repository = { get: async (_table: string, id: string) => rows.get(id), saveProductionCandidate: async (row: any) => rows.set(row.id, row), saveCandidateApproval: async (row: any) => rows.set(row.id, row), saveProductionPublication: async (row: any) => rows.set(row.id, row), saveEmergencyAction: async (row: any) => rows.set(row.id, row) } as any;
  const pipeline = new FactoryReleasePipeline(repository, { publish: async () => ({ receiptId: "publish-1", receiptDigest: digest("9") }), rollback: async () => ({ receiptId: "rollback-1", receiptDigest: digest("8") }) }, () => "2027-01-01T00:02:00.000Z", () => "uuid-1");
  const draft = createProductionCandidate(candidateInput()); await pipeline.create(draft); const verified = await pipeline.verify(draft.id, evidence());
  const result = await pipeline.approveAndPublish(draft.id, { approverId: "foreman", approverRole: "foreman", at: "2027-01-01T00:03:00.000Z" }, evidence(), "request-1", "lease-1");
  expect(result.candidate.status).toBe("approved"); expect(result.publication.status).toBe("published"); expect(verified.candidateDigest).toBe(result.candidate.candidateDigest);
});

test("sync approval and publication intent commit in one repository transaction", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repository = professorDevelopmentRepository(store.db);
  const pipeline = new FactoryReleasePipeline(repository, {
    publish: async () => { throw new Error("publication host unavailable"); },
    rollback: async () => ({ receiptId: "rollback-1", receiptDigest: digest("8") }),
  }, () => "2027-01-01T00:02:00.000Z", () => "sync-atomic");
  const draft = createProductionCandidate(candidateInput());
  await pipeline.create(draft);
  await pipeline.verify(draft.id, evidence());
  const result = await pipeline.approveAndPublish(draft.id, { approverId: "foreman", approverRole: "foreman", at: "2027-01-01T00:03:00.000Z" }, evidence(), "request-atomic", "lease-atomic");
  expect(result.candidate.status).toBe("approved");
  expect(result.publication.status).toBe("unknown");
  expect((await repository.get("candidate_approvals", result.approval.id))?.payload).toMatchObject({ candidateId: draft.id });
  expect((await repository.get("production_publications_pipeline", result.publication.id))?.status).toBe("unknown");
  expect((await repository.get("production_candidates", draft.id))?.status).toBe("approved");
});
