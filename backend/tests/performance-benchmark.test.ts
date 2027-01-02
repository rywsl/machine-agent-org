import { describe, expect, test } from "bun:test";
import { digestBytes } from "../src/legacy/foundation";
import {
  compareBenchmarks, isBenchmarkRun, measureBenchmark, verifyImplementations,
  type BenchmarkImplementation, type BenchmarkDefinition,
} from "../src/performance-benchmark";

const sha = (value: string) => digestBytes(new TextEncoder().encode(value));
const def: BenchmarkDefinition = {
  projectId: "project:frames", repositoryId: "repo:codec", commit: "c1", environmentRevision: "test-v1",
  environment: "test", workload: "unique frames", inputs: [4096], warmup: 2, iterations: 1, samples: 13,
  actorPrincipalId: "professor.perf", runSnapshotDigest: sha("professor.perf"),
};
function implementation(revision: number, execute: BenchmarkImplementation["execute"]): BenchmarkImplementation {
  return { implementationId: "dedup-v" + revision, capabilityId: "frames.deduplicate", revision, sourceRevision: "c" + revision,
    sourceDigest: sha(String(execute)), artifactDigest: sha("bun:" + execute), effectContract: "pure", execute };
}
const sequence = (length: number) => Array.from({ length }, (_, i) => i % 8000);
const fast = implementation(1, (size: number) => new Set(sequence(size)).size);
const regression = implementation(2, (size: number) => {
  const ids = sequence(size);
  return ids.filter((value, index) => ids.indexOf(value) === index).length;
});

describe("host performance evidence", () => {
  test("case 5 detects a real quadratic PR regression despite exact functional equivalence", { timeout: 20_000 }, async () => {
    const verification = await verifyImplementations(fast, regression, def);
    expect(verification.passed).toBe(true);
    const before = await measureBenchmark(fast, def);
    const after = await measureBenchmark(regression, { ...def, commit: "c2" });
    expect(isBenchmarkRun(JSON.parse(JSON.stringify(after)))).toBe(true);
    expect(before.status).toBe("completed");
    expect(after.status).toBe("completed");
    expect(before.outputDigest).toBe(after.outputDigest);
    expect(before.profile.samples.length).toBe(def.samples!);
    expect(before.profile.stages.find(s => s.name === "execute")?.calls).toBe(def.samples!);
    expect(after.metrics.p99Ms).toBeGreaterThanOrEqual(after.metrics.p95Ms);
    expect(after.metrics.p95Ms).toBeGreaterThanOrEqual(after.metrics.p50Ms);
    expect(after.metrics.peakMemoryBytes).toBeGreaterThan(0);
    expect(after.metrics.throughput).toBeGreaterThan(0);
    expect(after.metrics.errorRate).toBe(0);
    expect(compareBenchmarks(before, after, { verification })).toMatchObject({ outcome: "regression", reasons: ["SUSTAINED_SLOWDOWN"] });
    const corrected = await verifyImplementations(regression, fast, def);
    expect(compareBenchmarks(after, before, { verification: corrected }).outcome).toBe("confirmed_improvement");
    expect(compareBenchmarks(after, before).outcome).toBe("inconclusive");
    expect(() => compareBenchmarks(before, { ...after, metrics: { ...after.metrics, elapsedMs: 0 } })).toThrow("PERFORMANCE_EVIDENCE_INVALID");
    expect(compareBenchmarks(before, after, { verification: corrected }).outcome).toBe("incompatible");
    const wrong = await measureBenchmark(implementation(3, () => 1), def);
    expect(compareBenchmarks(before, wrong).outcome).toBe("failed");
    const smaller = await measureBenchmark(fast, { ...def, inputs: [64] });
    expect(compareBenchmarks(before, smaller).outcome).toBe("incompatible");
  });

  test("case 6 retains the incumbent when a faster kernel introduces expensive end-to-end serialization", { timeout: 30_000 }, async () => {
    const micro = { ...def, inputs: [2048], scope: "micro" as const };
    const local = compareBenchmarks(await measureBenchmark(regression, micro), await measureBenchmark(fast, micro), {
      verification: await verifyImplementations(regression, fast, micro),
    });
    expect(local.improvementPct).toBeGreaterThan(10);
    expect(local.reasons).toContain("END_TO_END_EVIDENCE_REQUIRED");
    type Batch = { frame: string; count: number };
    const workload = { ...def, inputs: [{ frame: "abcdefgh".repeat(32 * 1024), count: 2048 }], workload: "frame transfer + dedup" };
    const old = implementation(1, (data: Batch, signal) => ({ count: regression.execute(data.count, signal), digest: sha(data.frame) }));
    const replacement = implementation(2, (data: Batch, signal) => {
      // A byte array projected through JSON, as in an unoptimized RPC adapter.
      const wire = JSON.stringify({ frame: Array.from(new TextEncoder().encode(data.frame)), count: data.count });
      const decoded = JSON.parse(wire);
      return { count: fast.execute(decoded.count, signal), digest: digestBytes(Uint8Array.from(decoded.frame)) };
    });
    const verification = await verifyImplementations(old, replacement, workload);
    expect(verification.passed).toBe(true);
    const compare = compareBenchmarks(await measureBenchmark(old, workload), await measureBenchmark(replacement, workload), { verification });
    expect(compare.improvementPct).toBeLessThan(0);
    expect(compare.outcome).not.toBe("confirmed_improvement");
    expect(compare.reasons.length).toBeGreaterThan(0);
  });

  test("differential, golden, generated, property, range, error and repeatability checks use host oracles", async () => {
    const root = (x: number) => {
      if (x < 0) throw new RangeError("negative");
      return { root: Math.sqrt(x) };
    };
    const source: BenchmarkImplementation = {
      ...implementation(1, root), property: (x, y) => Math.abs(y.root ** 2 - x) < 0.001,
      boundaries: [0, -1], generateInput: seed => seed % 1024, golden: [{ input: 4, output: { root: 2 } }],
    };
    const candidate = implementation(2, x => ({ root: root(x).root + 1e-8 }));
    const workload = { ...def, absoluteTolerance: 1e-7, inputs: [1, 2, 3], concurrency: 3 };
    const good = await verifyImplementations(source, candidate, workload);
    expect(good).toMatchObject({ passed: true, checks: { golden: 1, randomized: 32, boundary: 2, errors: 1, concurrent: 38, property: 37 } });
    const strict = await verifyImplementations(source, candidate, { ...workload, absoluteTolerance: 0 });
    expect(strict.error).toBe("PERFORMANCE_PRECISION_MISMATCH");
    const missing = await verifyImplementations(source, implementation(2, () => ({})), workload);
    expect(missing.error).toBe("PERFORMANCE_STRUCTURE_MISMATCH");
    const errors = await verifyImplementations(source, implementation(2, x => {
      if (x < 0) throw new TypeError("negative");
      return root(x);
    }), workload);
    expect(errors.error).toBe("PERFORMANCE_ERROR_MISMATCH");
    const stateful = { calls: 0 };
    const invalid = await verifyImplementations(source, implementation(2, x => ({ root: root(x).root + stateful.calls++ })), workload);
    expect(invalid.error).toBe("PERFORMANCE_REPEATABILITY_MISMATCH");
    const mutation = await measureBenchmark(implementation(2, data => data.pop()), { ...def, inputs: [[1,2,3]] });
    expect(mutation.error).toBe("PERFORMANCE_INPUT_MUTATED");
  });

  test("bounded host execution rejects effects and production, observes cancellation, caps memory and omits error secrets", async () => {
    let executed = 0;
    const never = implementation(1, () => { executed++; return new Promise(() => {}); });
    expect((await measureBenchmark({ ...never, effectContract: "external" }, def)).status).toBe("incompatible");
    await expect(measureBenchmark(never, { ...def, environment: "production" })).rejects.toThrow("PERFORMANCE_ENVIRONMENT_FORBIDDEN");
    await expect(measureBenchmark(never, { ...def, samples: 100_000 })).rejects.toThrow("PERFORMANCE_COUNT_INVALID");
    expect((await measureBenchmark(never, { ...def, resourceBudget: { maxMemoryBytes: 1 } })).error).toBe("PERFORMANCE_MEMORY_LIMIT");
    expect(executed).toBe(0);
    const cancelled = new AbortController();
    const pending = measureBenchmark(never, { ...def, signal: cancelled.signal });
    cancelled.abort();
    expect((await pending).error).toBe("PERFORMANCE_CANCELLED");
    const timeout = await measureBenchmark(never, { ...def, timeoutMs: 25 });
    expect(timeout).toMatchObject({ status: "blocked", error: "PERFORMANCE_TIMEOUT" });
    expect(compareBenchmarks(timeout, timeout).outcome).toBe("blocked");
    let effects = 0;
    const uncertain = implementation(7, () => { effects++; return { effectState: "unknown" }; });
    const stopped = await measureBenchmark(uncertain, def);
    expect(stopped.status).toBe("unknown_effect");
    expect((await verifyImplementations(fast, uncertain, def)).status).toBe("unknown_effect");
    expect(effects).toBe(2);
    const fail = await measureBenchmark(implementation(1, () => { throw new Error("secret=not_exposed"); }), def);
    expect(fail).toMatchObject({ status: "failed", metrics: { errorRate: 1 } });
    expect(JSON.stringify(fail)).not.toContain("not_exposed");
    const short = await measureBenchmark(fast, { ...def, samples: 2 });
    expect(compareBenchmarks(short, short).outcome).toBe("inconclusive");
  });
});
