import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { GitRepository } from "../src/git-core/repository";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { createDevelopmentWorkItem } from "../src/development-work-items";
import { createHumanLock } from "../src/human-lock";
import { compareBenchmarks, measureBenchmark, verifyImplementations, type BenchmarkRun } from "../src/performance-benchmark";
import { assertNoBlockingPerformanceReview, evaluatePerformanceBudget, reviewPerformance, type PerformanceReviewInput } from "../src/performance-review";
import { savePerformanceRecord } from "../src/performance-store";
import type { ProfessorDevelopmentRepository as Repository } from "../src/professor-development-store";
import { handleUnifiedReviewHttp } from "../src/unified-review-http";

const projectId = "project-perf";
const capabilityId = "pairs.distance";
const repositoryId = "pairs";
const subjectId = "pr:42";
const publisherId = "professor.backend_developer";
const now = () => new Date().toISOString();
const sha = (source: string) => digestBytes(new TextEncoder().encode(source));
const actor = { principalId: "professor.perf", principalKind: "professor" };
const budget = { enabled: true, mandatory: true, maxP95Ms: 25 };
const def = { projectId, repositoryId, environmentRevision: "dev:1", workload: "distance of all unordered pairs",
  inputs: [12000], samples: 9, iterations: 1, warmup: 2, actorPrincipalId: actor.principalId };
const original = (size: number) => {
  let total = 0;
  for (let step = 1; step < size; step++) total += step * (size - step);
  return total;
};
const slower = (size: number) => {
  let total = 0;
  for (let i = 0; i < size; i++) for (let j = i + 1; j < size; j++) total += j - i;
  return total;
};
const fixed = (size: number) => size * (size - 1) * (size + 1) / 6;
const implementation = (execute: typeof original, revision: number, sourceRevision: string) => ({
  implementationId: "pairs.bun", capabilityId, revision, execute, sourceRevision, effect: "pure",
  sourceDigest: sha(execute.toString()), artifactDigest: sha("bun:" + execute.toString()),
});
async function persist(repo: Repository, run: BenchmarkRun) {
  return savePerformanceRecord(repo, { ...run, kind: "run", subjectId: run.implementationId, id: run.runId, generation: 1,
    measurement: run, implementationRevision: run.revision, revision: 1, requestId: run.runId, updatedAt: run.createdAt });
}
async function storeFor(asyncMode: boolean) {
  if (!asyncMode) return new SqliteStore(":memory:", ":memory:");
  return AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
}
test("budget boundaries are inclusive and missing or invalid metrics cannot create a pass", () => {
  const limits = { maxP95Ms: 10, maxP99Ms: 20, minThroughput: 3, maxMemoryBytes: 80, maxPeakMemoryBytes: 150,
    maxCpuMs: 300, maxGpuMs: 9, maxColdStartMs: 180, maxExecutionCost: 2, maxTokens: 10, maxErrorRate: 0, maxRegressionPct: 12 };
  const metrics = { p95Ms: 10, p99Ms: 20, throughput: 3, memoryBytes: 80, peakMemoryBytes: 150, cpuMs: 300, gpuMs: 9,
    coldStartMs: 180, executionCost: 2, tokens: 10, errorRate: 0 };
  const policy = { limits, enabled: true, mandatory: true };
  expect(evaluatePerformanceBudget(policy, { metrics, improvementPct: -12 })).toMatchObject({ passed: true, blocking: false });
  const failure = evaluatePerformanceBudget(policy, { metrics: { ...metrics, throughput: 2 }, improvementPct: -13 });
  expect(failure.violations.map(v => v.metric)).toEqual(["throughput", "regressionPct"]);
  expect(failure.blocking).toBe(true);
  expect(evaluatePerformanceBudget(policy, { ...metrics, gpuMs: undefined })).toMatchObject({ status: "inconclusive", blocking: true, missing: ["gpuMs", "regressionPct"] });
  expect(evaluatePerformanceBudget({ ...policy, enabled: false }, {})).toMatchObject({ status: "advisory", blocking: false });
  expect(evaluatePerformanceBudget(undefined, {})).toMatchObject({ status: "advisory", blocking: false });
  expect(() => evaluatePerformanceBudget({ ...budget, maxP95Ms: NaN }, metrics)).toThrow("PERFORMANCE_BUDGET_INVALID");
  expect(() => evaluatePerformanceBudget({ mandatory: true }, metrics)).toThrow("PERFORMANCE_BUDGET_EMPTY");
});

test("local Git PR with equivalent quadratic code breaches budget, returns to its author and passes a measured replacement revision", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-perf-pr-"));
  const store = await storeFor(false);
  const repo = store.professorDevelopment;
  try {
    const git = await GitRepository.init(join(root, ".git"));
    const branch = "refs/pull/42/head";
    const commit = async (fn: typeof original, parent: string | undefined, revision: number) => {
      const blob = await git.objects.write({ kind: "blob", body: Buffer.from(fn.toString()) });
      const tree = await git.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 pairs.js\0"), Buffer.from(blob, "hex")]) });
      const oid = await git.commit({ tree, author: "Developer <developer@mao.invalid> 1 +0000", message: "perf(pairs): revision " + revision, parents: parent ? [parent] : [] });
      await git.refs.update(parent ? branch : "refs/heads/main", oid, revision === 3 ? parent! : null);
      const actual = (await git.files(oid)).get("pairs.js")!.data!.toString();
      expect(actual).toBe(fn.toString());
      return implementation(fn, revision, oid);
    };
    const baseline = await commit(original, undefined, 1);
    const proposed = await commit(slower, baseline.sourceRevision, 2);
    const item = createDevelopmentWorkItem({ projectId, id: "task-pairs", type: "task", repositoryIds: [repositoryId],
      title: "Compute pair distance", description: "Return exact sums for all inputs", createdBy: publisherId, at: now() });
    item.assigneeProfessorId = publisherId;
    await repo.saveWorkItem({ ...item, payload: item });
    const publishHead = async (revision: number) => {
      const headCommit = await git.resolve(branch);
      const diff = await git.diffTree(baseline.sourceRevision, headCommit);
      expect(diff.map(change => change.path)).toEqual(["pairs.js"]);
      const diffDigest = digestBytes(canonicalBytes(diff.map(d => [d.path, d.before?.oid, d.after?.oid])));
      await repo.saveRepository({ id: repositoryId, revision, status: "verified", payload: { projectId, currentRevision: headCommit } });
      await repo.saveQaReviewerSnapshot({ id: "pr-head", revision, status: "review", payload: {
        taskId: item.id, projectId, prId: subjectId, repositoryId, headCommit, branch, workItemRevision: "1", diffDigest,
      } });
      return headCommit;
    };
    const before = await measureBenchmark(baseline, { ...def, commit: baseline.sourceRevision });
    const slow = await measureBenchmark(proposed, { ...def, commit: await publishHead(1) });
    const verification = await verifyImplementations(baseline, proposed, def);
    const comparison = compareBenchmarks(before, slow, { verification });
    expect(verification.passed).toBe(true);
    expect(before.outputDigest).toBe(slow.outputDigest);
    expect(comparison.outcome).toBe("regression");
    expect(before.metrics.p95Ms).toBeLessThan(budget.maxP95Ms);
    expect(slow.metrics.p95Ms).toBeGreaterThan(budget.maxP95Ms);
    await savePerformanceRecord(repo, {
      id: "budget:distance", kind: "budget", projectId, subjectId: capabilityId, capabilityId, enabled: true, mandatory: true,
      limits: { maxP95Ms: budget.maxP95Ms }, requestId: "configure", revision: 1, generation: 1, status: "active",
      createdAt: now(), updatedAt: now(),
    });
    await persist(repo, before);
    await persist(repo, slow);
    const request: PerformanceReviewInput = { ...actor, subjectId, projectId, subjectType: "pr", subjectRevision: 1,
      requestId: "review-slow", run: slow, comparison, verification, budget };
    await expect(reviewPerformance(repo, { ...request, budget: { ...budget, mandatory: false } }, now())).rejects.toThrow("PERFORMANCE_BUDGET_STALE");
    const result = await reviewPerformance(repo, request, now());
    expect(result).toMatchObject({ decision: "changes_requested", blocking: true, status: "regression" });
    const recommendation = (await repo.get("review_comments", result.commentId))!.payload;
    expect(recommendation).toMatchObject({ authorPrincipalId: actor.principalId, subjectId, performance: { reason: "PERFORMANCE_BUDGET_EXCEEDED" } });
    expect(recommendation.body).toContain("p95Ms");
    const task = (await repo.get("review_rework_tasks", result.reworkTaskId!))!.payload;
    expect(task).toMatchObject({ assignedPrincipalId: publisherId, reviewId: result.reviewId, recommendationCommentIds: [result.commentId] });
    expect((await repo.get("delegations", String(task.delegationId)))?.payload.recipientPrincipalId).toBe(publisherId);
    await expect(assertNoBlockingPerformanceReview(repo, projectId, subjectId, proposed.sourceRevision, item.id)).rejects.toThrow("QA_PERFORMANCE_REVIEW_REQUIRED");
    expect((await reviewPerformance(repo, request, now())).reviewReceiptId).toBe(result.reviewReceiptId);
    expect((await reviewPerformance(repo, { ...request, requestId: "duplicate" }, now())).reviewReceiptId).toBe(result.reviewReceiptId);
    expect(await repo.list("review_comments")).toHaveLength(1);

    const repair = await commit(fixed, proposed.sourceRevision, 3);
    const replacement = await measureBenchmark(repair, { ...def, commit: await publishHead(2) });
    const equivalent = await verifyImplementations(baseline, repair, def);
    expect(equivalent.passed).toBe(true);
    expect(replacement.outputDigest).toBe(before.outputDigest);
    expect(replacement.metrics.p95Ms).toBeLessThan(budget.maxP95Ms);
    await persist(repo, replacement);
    await expect(assertNoBlockingPerformanceReview(repo, projectId, subjectId, repair.sourceRevision, item.id)).rejects.toThrow("QA_PERFORMANCE_REVIEW_REQUIRED");
    await expect(reviewPerformance(repo, request, now())).rejects.toThrow("PERFORMANCE_PR_STALE");
    const next = { ...request, requestId: "review-repaired", subjectRevision: 2, run: replacement, verification: equivalent,
      comparison: compareBenchmarks(before, replacement, { verification: equivalent }) };
    await expect(reviewPerformance(repo, next, now())).rejects.toThrow("PERFORMANCE_REWORK_RESUBMIT_REQUIRED");
    const path = "/api/v1/review/rework/" + result.reworkTaskId + "/resubmit";
    const response = await handleUnifiedReviewHttp(new Request("http://localhost" + path, {
      method: "POST", body: JSON.stringify({ subjectRevision: 2, requestId: "repair", artifactDigest: replacement.artifactDigest }),
    }), path, { role: "professor", principalId: publisherId, professorId: publisherId }, repo,
    (data, status = 200) => new Response(JSON.stringify(data), { status }), "/api/v1");
    expect(response?.status).toBe(201);
    const fixedReview = await reviewPerformance(repo, next, now());
    expect(fixedReview).toMatchObject({ decision: "accepted", blocking: false, status: "passed" });
    await assertNoBlockingPerformanceReview(repo, projectId, subjectId, repair.sourceRevision, item.id);
    await expect(assertNoBlockingPerformanceReview(repo, projectId, subjectId, "later-head", item.id)).rejects.toThrow("QA_PERFORMANCE_REVIEW_REQUIRED");
    expect((await repo.get("review_cycles", fixedReview.reviewCycleId))?.payload.previousCycleId).toBe(result.reviewCycleId);
    expect((await repo.get("review_records", fixedReview.reviewId))?.payload.previousReviewId).toBe(result.reviewId);
    expect((await repo.get("review_rework_tasks", result.reworkTaskId!))?.payload.status).toBe("revised");
    expect(await repo.list("review_records")).toHaveLength(2);
    expect(await repo.list("qa_acceptances")).toHaveLength(0);
    expect(await repo.list("human_lock_receipts")).toHaveLength(0);
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
		});

for (const asyncMode of [false, true]) {
  const prefix = asyncMode ? "async" : "sync";
  test(prefix + " non-mandatory regression is advisory and cannot fabricate QA, forge an actor or alter stored measurements", async () => {
    const store = await storeFor(asyncMode);
    const repo = store.professorDevelopment;
    try {
      const candidate = implementation(original, 1, "real-source");
      const run = await measureBenchmark(candidate, { ...def, commit: candidate.sourceRevision });
      const request: PerformanceReviewInput = { projectId, subjectType: "pr", subjectId, subjectRevision: 1,
        requestId: "review", ...actor, run, budget: { enabled: true, mandatory: false, maxP95Ms: 0 } };
      await expect(reviewPerformance(repo, request, now())).rejects.toThrow("PERFORMANCE_RUN_INTEGRITY");
      await persist(repo, run);
      await expect(reviewPerformance(repo, { ...request, principalKind: "human" }, now())).rejects.toThrow("PERFORMANCE_REVIEW_FORBIDDEN");
      await expect(reviewPerformance(repo, { ...request, principalId: "professor.qa_verification" }, now())).rejects.toThrow("PERFORMANCE_REVIEW_FORBIDDEN");
      await expect(reviewPerformance(repo, { ...request, projectId: "foreign" }, now())).rejects.toThrow("PERFORMANCE_RUN_INVALID");
      await expect(reviewPerformance(repo, { ...request, run: { ...run, metrics: { ...run.metrics, p95Ms: 0 } } }, now())).rejects.toThrow("PERFORMANCE_RUN_INVALID");
      await expect(reviewPerformance(repo, { ...request, budget: { ...budget, projectId: "foreign" } }, now())).rejects.toThrow("PERFORMANCE_BUDGET_SCOPE_MISMATCH");
      const opinion = await reviewPerformance(repo, request, now());
      expect(opinion).toMatchObject({ advisory: true, decision: "in_review", status: "advisory", blocking: false });
      expect(opinion.evaluation.violations).toHaveLength(1);
      expect((await repo.get("review_cycles", opinion.reviewCycleId))?.payload.status).toBe("submitted");
      expect((await repo.get("review_records", opinion.reviewId))?.payload).toMatchObject({ source: "performance", advisory: true });
      expect((await repo.get("review_receipts", opinion.reviewReceiptId))?.payload).toMatchObject({
        requestId: request.requestId, reviewId: opinion.reviewId, principalId: actor.principalId,
      });
      await expect(reviewPerformance(repo, { ...request, budget }, now())).rejects.toThrow("PERFORMANCE_REVIEW_CONFLICT");
      const unknown = await reviewPerformance(repo, { ...request, requestId: "missing-gpu", budget: { mandatory: true, maxGpuMs: 3 } }, now());
      expect(unknown).toMatchObject({ status: "inconclusive", blocking: true, decision: "blocked", evaluation: { missing: ["gpuMs"] } });
      expect(await repo.list("qa_acceptances")).toHaveLength(0);
      expect(await repo.list("review_rework_tasks")).toHaveLength(0);
      expect(await repo.list("human_lock_receipts")).toHaveLength(0);
    } finally { await store.close(); }
  });

  test(prefix + " a PR inherits its linked task's Human Lock and a passing budget cannot resolve an unanswered QA question", async () => {
    const store = await storeFor(asyncMode);
    const repo = store.professorDevelopment;
    try {
      const reference = implementation(original, 1, "ref");
      const candidate = implementation(fixed, 2, "replacement");
      const run = await measureBenchmark(candidate, { ...def, commit: candidate.sourceRevision });
      const verification = await verifyImplementations(reference, candidate, def);
      await persist(repo, run);
      const task = createDevelopmentWorkItem({ id: "locked-task", type: "task", title: "Restricted", projectId, createdBy: publisherId, at: now() });
      await repo.saveWorkItem({ ...task, payload: task });
      const lock = createHumanLock({ projectId, selectorType: "subject", selector: { subjectType: task.type, subjectId: task.id },
        createdBy: { principalId: "principal:human", principalKind: "human" }, reason: "Approval required" });
      await repo.saveHumanLock({ id: lock.lockId, revision: lock.revision, payload: lock, status: "active", createdAt: lock.createdAt, updatedAt: lock.updatedAt });
      const request: PerformanceReviewInput = { projectId, subjectType: "pr", subjectId, subjectRevision: 1, workItemId: task.id,
        requestId: "locked-review", ...actor, run, verification, budget };
      const opinion = await reviewPerformance(repo, request, now());
      expect(opinion).toMatchObject({ advisory: true, decision: "human_approval_pending", reason: "HUMAN_APPROVAL_PENDING" });
      expect((await repo.get("review_cycles", opinion.reviewCycleId))?.payload.status).toBe("human_approval_pending");
      expect(await repo.list("human_lock_receipts")).toHaveLength(0);
      await repo.saveQaQuestion({ id: "q", status: "open", payload: { projectId, taskId: task.id, prId: "pr:43", blocking: true, status: "open" } });
      const blocked = await reviewPerformance(repo, { ...request, requestId: "unanswered", subjectId: "pr:43" }, now());
      expect(blocked).toMatchObject({ blocking: true, decision: "blocked", reason: "QA_QUESTION_UNANSWERED" });
      expect(await repo.list("qa_acceptances")).toHaveLength(0);
      expect(await repo.list("review_rework_tasks")).toHaveLength(0);
      const unverified = await reviewPerformance(repo, { ...request, requestId: "unverified", subjectId: "pr:44", verification: undefined }, now());
      expect(unverified).toMatchObject({ blocking: true, status: "inconclusive", decision: "blocked", reason: "CORRECTNESS_EVIDENCE_REQUIRED" });
    } finally { await store.close(); }
  });
}
