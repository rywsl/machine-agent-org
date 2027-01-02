import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { FactoryReleasePipeline, type ReleaseEvidence } from "../src/factory-release-pipeline";
import { createHttpReleaseAdapter } from "../src/factory-release-pipeline-adapter";
import { VaultStore } from "../src/vault";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { createDevelopmentWorkItem } from "../src/development-work-items";

const digest = (payload: unknown) => digestBytes(canonicalBytes(payload));
const projectId = "p-injected";
const source = {
  sourceEnvironment: "test", sourceEnvironmentRevision: "env1", repositoryRevision: { app: "abc" }, configurationDigest: digest("config"),
  permissionScopeDigest: digest("permission"), productionUnitDigest: digest("unit"), productionLineDigest: digest("line"),
  acceptanceCriteriaDigest: digest("criteria"), experimentReceiptIds: ["experiment"], testReceiptIds: ["test"],
  qaVerificationReceiptId: "qa-external", qaVerificationDigest: digest("qa"),
};
const authority = {
  qaReceiptId: source.qaVerificationReceiptId, qaStatus: "accepted" as const, qaReceiptDigest: source.qaVerificationDigest,
  acceptanceCriteriaDigest: source.acceptanceCriteriaDigest, sourceEnvironmentRevision: "env1", repositoryRevision: { app: "abc" },
  configurationDigest: source.configurationDigest, permissionScopeDigest: source.permissionScopeDigest,
  experimentReceiptIds: ["experiment"], testReceiptIds: ["test"], unknownEffects: 0, unresolvedBlockers: 0,
};
const secretRef = "vault://test/disposable-publisher";
const leaseToken = "private-fence";

for (const mode of ["v1", "async"] as const) test(`${mode} injected publication uses Vault, human receipt, durable replay, reconciliation and approved rollback`, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-release-injection-"));
  const before = { MAO_AUTH_SCOPES_JSON: process.env.MAO_AUTH_SCOPES_JSON, MAO_CSRF_TOKEN: process.env.MAO_CSRF_TOKEN };
  const vaultPath = join(root, "vault.json");
  const vault = new VaultStore(vaultPath, join(root, "vault.key"), undefined, {});
  const secret = crypto.randomUUID();
  vault.put(secretRef, secret);
  expect(readFileSync(vaultPath, "utf8")).not.toContain(secret);
  const calls: string[] = [];
  const remote = new Map<string, Record<string, unknown>>();
  let active: string | undefined;
  let mismatch = false;
  const endpoint = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== "Bearer " + secret) return new Response(null, { status: 401 });
      const url = new URL(req.url);
      if (req.method === "GET" && ["/status", "/emergency/status"].includes(url.pathname)) {
        const stored = remote.get(url.searchParams.get("requestId")!);
        if (!stored) return new Response(null, { status: 404 });
        return Response.json({ ...stored, ...(mismatch ? { candidateDigest: digest("other") } : {}) });
      }
      const body = await req.json() as any;
      const action = body.action;
      const requestId = body.requestId ?? action?.id;
      const generation = body.generation ?? action?.targetGeneration;
      if ((body.leaseToken ?? action?.leaseToken) !== leaseToken || generation !== 1) return new Response(null, { status: 409 });
      calls.push(url.pathname + "/" + requestId);
      const receipt = { requestId, generation, receiptId: "remote:" + requestId, receiptDigest: digest(body) };
      if (url.pathname === "/publish") {
        const failed = requestId === "not-applied";
        const result = { ...receipt, outcome: failed ? "failed" : "published", candidateDigest: body.candidate.candidateDigest };
        remote.set(requestId, result);
        if (!failed) active = body.candidate.id;
        // The host must never infer whether the remote committed from a failed response.
        if (requestId === "lost" || failed) return new Response(null, { status: 503 });
        return Response.json(result);
      }
      if (url.pathname === "/rollback") {
        active = body.previous.id;
        const result = { ...receipt, candidateDigest: body.previous.candidateDigest, outcome: "rolled_back" };
        remote.set(requestId, result);
        if (requestId === "back-2") return new Response(null, { status: 503 });
        return Response.json(result);
      }
      if (url.pathname === "/emergency") return Response.json({ ...receipt, outcome: "applied" });
      return new Response(null, { status: 404 });
    },
  });
  const options = {
    root, dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false,
    env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" },
    releasePipeline: undefined as FactoryReleasePipeline | undefined,
  };
  const app = mode === "v1" ? createApp(options) : createAsyncApp(options);
  try {
    const repository = (await app.store).professorDevelopment;
    const projects = [projectId];
    process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({
      foreman: { role: "foreman", principal_id: "foreman:1", projects },
      factory: { role: "professor", professor_id: "professor.factory_systems", principal_id: "factory:1", projects },
      outsider: { role: "foreman", projects: ["other"] },
      qa: { role: "professor", professor_id: "professor.qa_verification", projects },
      human: { role: "admin", principal_id: "human:1", principal_kind: "human" },
    });
    process.env.MAO_CSRF_TOKEN = "release-csrf";
    const invoke = async (path: string, body: unknown, expected: number, token = "foreman") => {
      const response = await app.fetch(new Request(`http://remote.example/api/${mode}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer " + token, "x-mao-csrf": "release-csrf", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const raw = await response.text();
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain(leaseToken);
      expect(raw).not.toContain(secretRef);
      expect({ path, status: response.status, error: response.status !== expected ? raw.slice(0, 220) : "" })
        .toEqual({ path, status: expected, error: "" });
      return JSON.parse(raw);
    };
    const mutable: Partial<ReleaseEvidence> = {};
    const recognized = new Map<string, { candidateDigest: string; workItemId?: string; factoryCandidateId?: string }>();
    const connect = () => options.releasePipeline = new FactoryReleasePipeline(repository, createHttpReleaseAdapter({
      endpoint: endpoint.url.toString(), vault, credentialRef: secretRef,
      authorizeLease: async fence => fence.projectId === projectId && fence.generation === 1 && fence.leaseToken === leaseToken &&
        (recognized.has(fence.targetId) || fence.targetId.startsWith("publication:") || fence.targetId === "line1"),
      resolveEvidence: async candidate => ({ ...authority, ...recognized.get(candidate.id)!, ...mutable }),
    }));
    connect();
    const base = "/development/release";
    const submit = async (id: string, workItemId?: string, factory?: { id: string; candidateDigest: string; units: unknown[]; line: { digest: string } }) => {
      const { candidate } = await invoke(`/development/projects/${projectId}/release/candidates`,
        { ...source, id, status: "verified", ...(factory ? { factoryCandidateId: factory.id, factoryCandidateDigest: factory.candidateDigest,
          productionUnitDigest: digest(factory.units), productionLineDigest: factory.line.digest } : {}),
          ...(workItemId ? { workItemId, workItemRevision: 1 } : {}) }, 201, "factory");
      expect(candidate.status).toBe("draft");
      recognized.set(id, { candidateDigest: candidate.candidateDigest, workItemId, factoryCandidateId: factory?.id });
      await invoke(`${base}/candidates/${id}/verify`, {}, 200, "qa");
    };
    const approve = (id: string, requestId: string, status = 202, token = "foreman", extras = {}) =>
      invoke(`${base}/candidates/${id}/approve`, { requestId, leaseToken, evidence: authority, humanApproved: true, ...extras }, status, token);
    const task = createDevelopmentWorkItem({ projectId, id: "task-1", type: "task", title: "Release", createdBy: "human:1", at: new Date().toISOString() });
    await repository.saveWorkItem({ id: task.id, revision: task.revision, payload: task, status: task.status, createdAt: task.createdAt, updatedAt: task.updatedAt });
    const factoryPath = `/development/projects/${projectId}/factory`;
    const make = async (path: string, body: Record<string, unknown>) =>
      (await invoke(factoryPath + "/" + path, body, 201, "factory")).payload;
    const sandboxId = "sandbox";
    const sandbox = await make("sandboxes", { id: sandboxId, sourceRevision: "env1", repositoryRevisions: source.repositoryRevision,
      configDigest: source.configurationDigest, requirement: "Video processing" });
    expect(sandbox.delegationId).toBeTruthy();
    await invoke(factoryPath + "/sandboxes", { id: "forged", parentDelegationId: sandbox.delegationId }, 400, "factory");
    const units = [];
    for (const id of ["cut", "compress"]) units.push(await make("units", { id, sandboxId, machineIds: ["m:" + id], operatorIds: ["o:" + id] }));
    const line = await make("lines", { id: "line1", sandboxId, unitIds: units.map(unit => unit.id),
      edges: [{ sourceUnitId: "cut", targetUnitId: "compress" }] });
    const experiment = await make("experiments", { id: "run", sandboxId, lineId: line.id, inputDigest: digest("video") });
    const action = "/development/factory/experiments/" + experiment.id;
    await invoke(action + "/start", {}, 200, "factory");
    await invoke(action + "/unknown", { error: "timeout" }, 200, "factory");
    const factoryCandidate = { id: "fc", sandboxId, line, units, sourceEnvironmentRevision: "env1", configurationDigest: source.configurationDigest,
      repositoryRevisions: source.repositoryRevision, evidence: [{ id: "experiment", status: "passed", kind: "experiment", digest: digest("output"), summary: "replay" }] };
    await invoke(factoryPath + "/candidates", factoryCandidate, 400, "factory");
    await invoke(action + "/reconcile", { receiptId: "experiment", outputDigest: digest("output") }, 200, "factory");
    await invoke(factoryPath + "/candidates", factoryCandidate, 400, "foreman");
    const linked = await make("candidates", factoryCandidate);
    expect(linked.delegationId).toBe(sandbox.delegationId);
    expect((await repository.get("delegation_replies", linked.replyId))?.payload.delegationId).toBe(sandbox.delegationId);
    await submit("first", task.id, linked);
    const { lock } = await invoke("/human-locks", { projectId, selectorType: "subject", subjectType: "task", subjectId: task.id,
      selector: { subjectType: "task", subjectId: task.id }, requestId: "lock:1", reason: "explicit decision" }, 201, "human");
    expect((await approve("first", "r1", 403)).code).toBe("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
    const human = await invoke("/human-locks/" + lock.lockId + "/decide", { projectId, subjectType: "task", subjectId: task.id, subjectRevision: 1,
      decision: "human_approved", reason: "QA reviewed", requestId: "decision:1" }, 201, "human");
    await approve("first", "r1", 403, "outsider");
    await approve("first", "r1", 403, "factory");
    await approve("first", "r1", 409, "foreman", { leaseToken: "wrong" });
    vault.delete(secretRef);
    await approve("first", "r1", 409);
    vault.put(secretRef, secret);
    for (const drift of [{ sourceEnvironmentRevision: "stale" }, { testReceiptIds: [] }, { unresolvedBlockers: 1 }, { unknownEffects: 1 }, { repositoryRevision: { app: "old" } }]) {
      Object.assign(mutable, drift);
      await approve("first", "r1", 409);
      for (const key of Object.keys(drift)) delete mutable[key as keyof ReleaseEvidence];
    }
    expect(calls).toEqual([]);
    expect(await repository.list("candidate_approvals")).toHaveLength(0);
    const first = await approve("first", "r1", 202, "foreman", { autoPublish: false });
    expect(first.publication.status).toBe("published");
    expect(first.publication.humanApprovalReceiptIds).toEqual([human.receipt.receiptId]);
    expect(first.publication.humanLockSnapshotDigest).toMatch(/^sha256:/);
    expect(first.approval.approverId).toBe("foreman:1");
    expect(active).toBe("first");
    await submit("second");
    const secondLock = await invoke("/human-locks", { projectId, selectorType: "subject", subjectType: "release_candidate", subjectId: "second",
      selector: { subjectType: "release_candidate", subjectId: "second" }, requestId: "lock:second", reason: "candidate decision" }, 201, "human");
    expect((await approve("second", "lost", 403)).code).toBe("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
    await invoke("/human-locks/" + secondLock.lock.lockId + "/decide", { projectId, subjectType: "release_candidate", subjectId: "second",
      subjectRevision: 1, decision: "human_approved", reason: "candidate reviewed", requestId: "decision:second" }, 201, "human");
    const lost = await approve("second", "lost");
    expect(lost.publication.status).toBe("unknown");
    expect(active).toBe("second");
    const restarted = connect();
    expect((await approve("second", "lost")).publication.status).toBe("unknown");
    await approve("first", "lost", 409);
    await invoke(base + "/candidates/second/publish", { requestId: "duplicate", leaseToken }, 409);
    const status = base + "/publications/" + lost.publication.id;
    expect((await invoke(status, undefined, 200)).publication.status).toBe("unknown");
    mismatch = true;
    await invoke(status + "/reconcile", { receiptId: "forged" }, 409);
    mismatch = false;
    const done = await invoke(status + "/reconcile", { receiptId: "forged", leaseToken, generation: 1 }, 200, "factory");
    expect(done.publication).toMatchObject({ status: "reconciled", reconcileReceiptId: "remote:lost", previousPublicationId: first.publication.id });
    expect((await restarted.getCandidate("second"))?.status).toBe("published");
    expect(await restarted.recoverPending()).toHaveLength(0);
    expect(calls).toEqual(["/publish/r1", "/publish/lost"]);
    const emergency = (actor: string, action: string, targetId: string, id: string, expected = 202, targetGeneration = 1) =>
      invoke(base + "/emergency", { id, projectId, action, targetId, targetGeneration, leaseToken, actorRole: "foreman", reason: "regression", evidenceDigest: digest("risk"), approvedCandidateId: "forged" }, expected, actor);
    await emergency("qa", "stop_line", "line1", "unauthorized", 403);
    await emergency("factory", "stop_line", "line1", "stale", 409, 2);
    expect((await emergency("factory", "stop_line", "line1", "stop")).action.actorRole).toBe("factory_systems");
    await emergency("foreman", "rollback", first.publication.id, "bad", 400);
    const rollback = await emergency("factory", "rollback", lost.publication.id, "back");
    expect(rollback.action.status).toBe("applied");
    expect(active).toBe("first");
    expect((await restarted.getPublication(lost.publication.id))?.status).toBe("rolled_back");
    await emergency("factory", "rollback", lost.publication.id, "back");
    expect(calls.filter(call => call.startsWith("/rollback"))).toHaveLength(1);
    await submit("failure");
    expect((await approve("failure", "not-applied")).publication.status).toBe("unknown");
    expect((await connect().recoverPending())[0]?.status).toBe("fulfilled");
    expect((await restarted.getCandidate("failure"))?.status).toBe("failed");
    expect(active).toBe("first");
    await submit("third");
    const superseding = await make("candidates", { ...factoryCandidate, id: "fc:2" });
    expect(superseding.replyId).not.toBe(linked.replyId);
    await submit("obsolete", undefined, linked);
    expect((await approve("obsolete", "obsolete", 409)).code).toBe("FACTORY_CANDIDATE_DELEGATION_STALE");
    const third = await approve("third", "r3");
    await emergency("foreman", "stop_line", "line1", "stop-2");
    expect((await emergency("foreman", "rollback", third.publication.id, "back-2")).action.status).toBe("unknown");
    connect();
    const checkRollback = base + "/emergency/back-2";
    await invoke(checkRollback, undefined, 403, "outsider");
    expect((await invoke(checkRollback, undefined, 200)).action.status).toBe("unknown");
    await invoke(checkRollback + "/reconcile", { generation: 1, leaseToken }, 403, "qa");
    await invoke(checkRollback + "/reconcile", { generation: 2, leaseToken }, 409, "factory");
    expect((await invoke(checkRollback + "/reconcile", { generation: 1, leaseToken }, 200, "factory")).action.status).toBe("reconciled");
    expect(await restarted.recoverPending()).toHaveLength(0);
    expect((await restarted.getPublication(third.publication.id))?.status).toBe("rolled_back");
    expect(active).toBe("first");
    await emergency("foreman", "pause_publication", "line1", "pause");
    await submit("paused");
    expect((await approve("paused", "paused", 409)).code).toBe("RELEASE_PUBLICATION_PAUSED");
    const actions = await repository.list("production_emergency_actions");
    expect(actions.filter(row => row.status === "applied")).toHaveLength(4);
    expect(actions.filter(row => row.status === "reconciled")).toHaveLength(1);
    const audits = await repository.list("professor_audit_events");
    expect(audits.some(row => row.payload.action === "release.reconciled")).toBe(true);
    expect(audits.some(row => row.payload.action === "release.emergency.applied")).toBe(true);
    expect(JSON.stringify([actions, audits])).not.toContain(secret);
  } finally {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await endpoint.stop(true);
    await app.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
