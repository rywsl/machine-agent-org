// @external-acceptance-file
import { test, expect } from "bun:test";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { compareBenchmarks, isBenchmarkRun } from "../src/performance-benchmark";

const digest = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Keep the native dependency entirely inside the external development host.
// The ordinary test harness and installed control plane do not compile or load it.
test.skipIf(process.env.MAO_PERF_NATIVE_ACCEPTANCE !== "1")(
  "Python and Bun execute a pinned Rust frame kernel and reject per-request isolation overhead",
  { timeout: 180_000 }, () => {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../../examples/performance/run.ts")],
      { windowsHide: true, timeout: 150_000, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw Error(Buffer.from(result.stderr).toString());
    const { receipt, ...evidence } = JSON.parse(Buffer.from(result.stdout).toString());
    expect(receipt).toEqual({ status: "completed", runSnapshotDigest: digest(evidence.snapshot),
      evidenceDigest: digest(evidence), workspaceRemoved: true });
    expect(evidence.snapshot.datasetDigest).toBe("sha256:bd00ae30410bc3371d3ea8f2d55cd424d3e118b86d2ccbeee6322be2891ceefa");
    expect(evidence.snapshot.artifactBytes).toBeGreaterThan(0);
    expect(evidence.snapshot.sourceDigest).toBe(digest(evidence.snapshot.sources));
    expect(evidence.compilationMs).toBeGreaterThan(0);
    for (const host of [evidence.experiments.python, evidence.experiments.bun]) {
      expect(host.checks).toMatchObject({ golden: 3, differential: 257, maxScore: 4278190080 });
      expect(host.pinRejected).toBe(true);
      expect(host.result).toBe('{"pixels":262144,"sad":22363481,"changed":true}');
      expect(host.profile.cumulativeMs).toBeGreaterThan(0);
      expect(host.peakRssBytes).toBeGreaterThan(0);
      for (const op of ["baselineKernel", "rustKernel", "baseline", "candidate", "coldBaseline", "coldCandidate"]) {
        expect(host.samplesMs[op].length).toBeGreaterThanOrEqual(11);
        expect(host.stats[op].p50Ms).toBeGreaterThan(0);
        expect(host.stats[op].p95Ms).toBeGreaterThanOrEqual(host.stats[op].p50Ms);
      }
    }
    expect(evidence.experiments.python.checks.workers).toBe(4);
    for (const op of ["emptyCall", "copied", "serialized", "worker"]) {
      expect(evidence.experiments.bun.stats[op].p50Ms).toBeGreaterThan(0);
    }
    const { baseline, direct, isolated } = evidence.managed;
    expect(isBenchmarkRun(baseline)).toBe(true);
    for (const variant of [direct, isolated]) {
      expect(isBenchmarkRun(variant.run)).toBe(true);
      expect(variant.run.outputDigest).toBe(baseline.outputDigest);
      expect(variant.run.artifactDigest).toBe(evidence.snapshot.artifactDigest);
      expect(variant.run.runSnapshotDigest).toBe(receipt.runSnapshotDigest);
      expect(variant.verification.passed).toBe(true);
      const checked = compareBenchmarks(baseline, variant.run, {
        minimumImprovementPct: 15, verification: variant.verification,
      });
      expect(variant.comparison).toEqual(checked);
      expect(variant.retainBaseline).toBe(checked.outcome !== "confirmed_improvement");
    }
    // The outcome for the loaded library is intentionally unconstrained.
    // Here the same kernel must also pay for a real fresh process on every job.
    expect(isolated.run.metrics.p50Ms).toBeGreaterThan(baseline.metrics.p50Ms);
    expect(isolated.retainBaseline).toBe(true);
    expect(isolated.comparison.reasons.length).toBeGreaterThan(0);
  },
);
