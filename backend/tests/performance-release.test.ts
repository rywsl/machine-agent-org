import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { FactoryReleasePipeline, createProductionCandidate } from "../src/factory-release-pipeline";
import { handleUnifiedReviewHttp } from "../src/unified-review-http";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { compareBenchmarks, measureBenchmark, verifyImplementations, type BenchmarkImplementation } from "../src/performance-benchmark";
import { assertActivePerformanceRelease, assertPerformanceRelease, governPerformanceRelease, requestPerformanceExtension, type PerformanceExtensionMachine, type PerformanceReleaseProof } from "../src/performance-release";
import type { PerformanceHost, PerformanceVariant } from "../src/performance-selection";
import { performanceRoute } from "../src/performance-routing";
import { savePerformanceRecord, type PerformanceRecord } from "../src/performance-store";

const digest = (data: unknown) => digestBytes(canonicalBytes(data));
const at = "2027-01-01T01:00:00.000Z";
const projectId = "perf-release-project";
const capabilityId = "fibonacci";
const machineId = "machine.local";
const sourceRevision = "commit:a";
const contract = { capabilityId, sourceRevision, revision: 1, effectContract: "pure" as const, inputContract: "integer", outputContract: "integer" };
const reference: BenchmarkImplementation = {
  ...contract, implementationId: "reference", sourceDigest: digest("recursive"), artifactDigest: digest("reference"),
  execute: function fibonacci(n: number): number {
    function recur(k: number): number { return k < 2 ? k : recur(k - 1) + recur(k - 2); }
    return recur(n);
  },
};
const host: PerformanceHost = {
  hostId: "test-node", os: "linux", arch: "x64", instructions: ["avx2"], dependencies: [], abi: "test-v1",
  memoryBytes: 2 ** 27, load: 0.3, concurrency: 0, bindings: [{
    machineId, generation: 7, leaseToken: "never-expose", leaseUntilMs: Date.parse(at) + 100_000, authorized: true,
    health: "healthy", available: true, artifactDigests: [digest("a"), digest("b")],
  }],
};
const machine: PerformanceExtensionMachine = {
  async apply({ requestId, operation, machineId, generation, artifactDigest }) {
    return { requestId, operation, machineId, generation, artifactDigest, status: "completed", effectState: "applied", receiptId: "ext:" + requestId };
  },
};

test("measured optimization must pass review, current QA and publication before activation, fenced extension load, rollback and revocation", async () => {
  const db = new SqliteStore(":memory:", ":memory:");
  const repo = db.professorDevelopment;
  const definition = { projectId, inputs: [27, 28], workload: "fibonacci", environment: "test", environmentRevision: "test:v1",
    repositoryId: "app", samples: 9, warmup: 2, commit: sourceRevision };
  const store = (id: string, kind: string, status: string, fields: Record<string, unknown>) => savePerformanceRecord(repo, {
    id, projectId, kind, subjectId: capabilityId, status, revision: 1, generation: 1, createdAt: at, updatedAt: at, requestId: "save:" + id, ...fields,
  });
  const principal = { role: "admin", principalId: "admin:1", principalKind: "human" };
  const interact = async (path: string, data: Record<string, unknown>) => {
    const url = "/api/v1" + path;
    const request = new Request("http://localhost" + url, { method: "POST", body: JSON.stringify({ ...data, projectId, requestId: path + ":" + String(data.subjectId ?? "") }) });
    const handler = path.startsWith("/review") ? handleUnifiedReviewHttp : handleHumanLockHttp;
    const response = await handler(request, url, principal, repo, (body, status = 200) => Response.json(body, { status }), "/api/v1");
    const result = await response!.json();
    expect([response?.status, result.code]).toEqual([201, undefined]);
    return result;
  };
  let accepted = true;
  const publishCalls: string[] = [];
  const qa = { qaReceiptId: "host:qa", qaReceiptDigest: digest("qa"), acceptanceCriteriaDigest: digest("criteria"), configurationDigest: digest("config"),
    permissionScopeDigest: digest("scope"), sourceEnvironmentRevision: definition.environmentRevision, repositoryRevision: { app: sourceRevision } };
  const pipeline = new FactoryReleasePipeline(repo, {
    resolveEvidence: async candidate => ({ ...qa, qaStatus: "accepted", qaReceiptDigest: accepted ? qa.qaReceiptDigest : digest("obsolete"),
      candidateDigest: candidate.candidateDigest, experimentReceiptIds: candidate.experimentReceiptIds, testReceiptIds: candidate.testReceiptIds,
      unresolvedBlockers: 0, unknownEffects: 0 }),
    authorizeLease: async fence => fence.leaseToken === "fenced" && fence.generation === 1,
    publish: async candidate => { publishCalls.push(candidate.id); return { receiptId: "published:" + candidate.id, receiptDigest: digest(candidate.id) }; },
    rollback: async previous => ({ receiptId: "back:" + previous.id, receiptDigest: digest(previous.id) }),
  }, () => at);
  const foreman = { approverId: "foreman", approverRole: "foreman", at };
  try {
    const slow = await measureBenchmark(reference, definition);
    await store(slow.runId, "run", slow.status, { measurement: slow });
    await store("base", "baseline", "active", { runId: slow.runId });
    const stage = async (version: string) => {
      const impl: BenchmarkImplementation = {
        ...contract, implementationId: "fast:" + version, sourceDigest: digest("iterative:" + version), artifactDigest: digest(version),
        execute(n: number) {
          let a = 0, b = 1;
          for (let i = 0; i < n; i++) [a, b] = [b, a + b];
          return a;
        },
      };
      const verification = await verifyImplementations(reference, impl, definition);
      const fast = await measureBenchmark(impl, definition);
      const comparison = compareBenchmarks(slow, fast, { verification });
      expect(comparison.outcome).toBe("confirmed_improvement");
      const identity = { implementationId: impl.implementationId, implementationRevision: 1, artifactDigest: impl.artifactDigest, capabilityId, machineId };
      const checked = await store("verify:" + version, "verification", "completed", { ...identity, passed: verification.passed, verification });
      await store(fast.runId, "run", fast.status, { measurement: fast });
      const compared = await store("compare:" + version, "comparison", comparison.outcome, {
        baselineId: "base", baselineRunId: slow.runId, runId: fast.runId, verificationId: checked.id, comparison, outcome: comparison.outcome, improvementPct: comparison.improvementPct,
      });
      const variant: PerformanceVariant = {
        ...contract, projectId, machineId, implementationId: impl.implementationId, sourceDigest: impl.sourceDigest, artifactDigest: impl.artifactDigest,
        environment: "test", scope: "environment", hostId: host.hostId, compatibility: { os: host.os, arch: host.arch, abi: "test-v1" },
        resources: { memoryBytes: 1024, timeoutMs: 1_000 }, benchmark: { evidenceDigest: fast.digest, startupMs: fast.metrics.coldStartMs, msPerUnit: fast.metrics.p50Ms },
        correctnessDigest: verification.digest, approvalStatus: "verified",
      };
      const saved = await store("variant:" + version, "variant", "verified", { ...identity, variant });
      const proposal = await store("proposal:" + version, "proposal", "proposed", { ...identity, comparisonId: compared.id, verificationId: checked.id });
      const candidate = createProductionCandidate({
        id: "candidate:" + version, projectId, sourceEnvironment: "test", sourceEnvironmentRevision: qa.sourceEnvironmentRevision,
        repositoryRevision: qa.repositoryRevision, configurationDigest: qa.configurationDigest, permissionScopeDigest: qa.permissionScopeDigest,
        acceptanceCriteriaDigest: qa.acceptanceCriteriaDigest, productionUnitDigest: digest("unit"), productionLineDigest: digest("line"),
        experimentReceiptIds: [fast.runId], testReceiptIds: [checked.id], qaVerificationReceiptId: qa.qaReceiptId,
        qaVerificationDigest: qa.qaReceiptDigest, createdBy: "foreman", createdAt: at, performance: {
          proposalId: proposal.id, proposalDigest: proposal.digest, implementationId: variant.implementationId, revision: variant.revision,
          capabilityId, machineId, artifactDigest: variant.artifactDigest,
        },
      });
      await pipeline.create(candidate);
      await pipeline.verify(candidate.id);
      const publish = () => pipeline.approveAndPublish(candidate.id, foreman, undefined, version, "fenced");
      await expect(publish()).rejects.toThrow("PERFORMANCE_REVIEW_STALE");
      const target = { subjectType: "other", subjectId: proposal.id, subjectRevision: 1 };
      const created = await interact("/review/cycles", { ...target, criteria: { artifact: variant.artifactDigest, proposal: proposal.digest } });
      await interact("/review/cycles/" + created.cycle.reviewCycleId + "/submit", { decision: "accepted" });
      accepted = false;
      await expect(publish()).rejects.toThrow();
      accepted = true;
      const { publication } = await publish();
      const args = { proposalId: proposal.id, publicationId: publication.id, expectedRevision: 1, generation: 1 };
      const context = { projectId, host, variant, record: saved, actorId: "foreman", requestId: "activate:" + version };
      const input = { projectId, host, variant, publicationId: publication.id, proposal };
      const select = () => performanceRoute(repo, "perf.select", { projectId, capabilityId, inputSize: 1,
        environment: "production", requestId: "select:" + version }, {
        environmentRevision: definition.environmentRevision, host,
        implementations: [{ ...impl, ...contract, machineId, compatibility: variant.compatibility, resources: variant.resources,
          scope: variant.scope, inputs: () => definition.inputs }],
        machine: { execute: async () => { throw new Error("selection must never run the implementation"); } },
      }, at);
      expect((await select()).status).toBe("blocked");
      await expect(assertPerformanceRelease(repo, { ...input, host: { ...host, abi: "other" } }, at)).rejects.toThrow("PERFORMANCE_HOST_INCOMPATIBLE");
      await expect(assertPerformanceRelease(repo, { ...input, variant: { ...variant, sourceDigest: digest("changed") } }, at)).rejects.toThrow();
      await expect(governPerformanceRelease(repo, "perf.activate", args, context, at)).rejects.toThrow("PERFORMANCE_EXTENSION_MACHINE_REQUIRED");
      const delta = await governPerformanceRelease(repo, "perf.activate", args, { ...context, extensionMachine: machine }, at);
      const proof = delta.proof as PerformanceReleaseProof;
      expect(proof.artifactDigest).toBe(variant.artifactDigest);
      expect(JSON.stringify(proof)).not.toContain("never-expose");
      const load = { operation: "load" as const, proof, variant, host, requestId: context.requestId };
      const extension = await requestPerformanceExtension(machine, load, at);
      expect(extension.status).toBe("completed");
      expect((await requestPerformanceExtension({ apply: async () => { throw new Error("lost response"); } },
        { ...load, requestId: "uncertain" }, at)).status).toBe("unknown");
      const active = await savePerformanceRecord(repo, { ...saved, ...delta, extension, revision: 2 } as PerformanceRecord);
      expect(active.variant).toMatchObject({ environment: "production", approvalStatus: "approved" });
      expect((await assertActivePerformanceRelease(repo, active, host, new Date(Date.parse(at) + 500).toISOString())).digest).toBe(proof.digest);
      await expect(assertActivePerformanceRelease(repo, { ...active, proof: { ...proof, generation: 100 } }, host, at)).rejects.toThrow();
      expect(await select()).toMatchObject({ status: "selected", artifactDigest: proof.artifactDigest, implementationId: variant.implementationId });
      return { input, proof, active, select, context: { ...context, record: active, variant: active.variant as PerformanceVariant, extensionMachine: machine } };
    };
    const first = await stage("a");
    const budget = await store("perf-budget-" + digest([projectId, capabilityId]).slice(7), "budget", "active",
      { capabilityId, enabled: true, mandatory: true, limits: { maxGpuMs: 1 } });
    await expect(assertActivePerformanceRelease(repo, first.active, host, at)).rejects.toThrow("PERFORMANCE_BUDGET_BLOCKED");
    expect((await first.select()).status).toBe("blocked");
    await savePerformanceRecord(repo, { ...budget, mandatory: false, revision: 2 });
    expect((await assertActivePerformanceRelease(repo, first.active, host, at)).artifactDigest).toBe(first.proof.artifactDigest);
    const second = await stage("b");
    expect(publishCalls).toEqual(["candidate:a", "candidate:b"]);
    const args = { reason: "regression", expectedRevision: 2, generation: 1 };
    const rollback = () => governPerformanceRelease(repo, "perf.rollback", args, second.context, at);
    await expect(rollback()).rejects.toThrow("PERFORMANCE_ROLLBACK_REQUIRED");
    await pipeline.emergency({ action: "rollback", actorId: "foreman", actorRole: "foreman", projectId, id: "rollback",
      targetId: second.proof.publicationId, leaseToken: "fenced", targetGeneration: 1, evidenceDigest: digest("risk"), reason: "regression",
      createdAt: at, updatedAt: at, status: "requested" });
    expect((await rollback()).rollbackProof).toMatchObject({ publicationId: first.proof.publicationId });
    await expect(assertPerformanceRelease(repo, second.input, at)).rejects.toThrow();
    expect((await second.select()).status).toBe("blocked");
    expect((await first.select()).status).toBe("selected");
    const stale = { ...host, bindings: host.bindings.map(m => ({ ...m, generation: m.generation + 1 })) };
    await expect(assertActivePerformanceRelease(repo, first.active, stale, at)).rejects.toThrow("PERFORMANCE_ACTIVATION_STALE");
    const unload = { operation: "unload" as const, variant: first.context.variant, proof: first.proof, host, requestId: "unload" };
    await expect(requestPerformanceExtension(machine, { ...unload, host: stale }, at)).rejects.toThrow("PERFORMANCE_EXTENSION_LEASE_STALE");
    const subject = { subjectType: "other", subjectId: first.input.proposal.id };
    await interact("/human-locks", { ...subject, selectorType: "subject", selector: subject, reason: "wait for a human" });
    await expect(assertPerformanceRelease(repo, first.input, at)).rejects.toThrow("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
    const retired = await governPerformanceRelease(repo, "perf.revoke", args, first.context, at);
    expect((await requestPerformanceExtension(machine, unload, at)).status).toBe("completed");
    await savePerformanceRecord(repo, { ...first.active, ...retired, revision: 3 } as PerformanceRecord);
    await expect(assertPerformanceRelease(repo, first.input, at)).rejects.toThrow("PERFORMANCE_VARIANT_NOT_VERIFIED");
    expect((await first.select()).status).toBe("blocked");
  } finally { db.close(); }
});
