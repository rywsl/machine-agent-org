// This development host consumes the portable MAO benchmark library. The
// control plane never imports this file or loads the Rust dynamic library.
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  measureBenchmark, verifyImplementations, compareBenchmarks,
  type BenchmarkDefinition, type BenchmarkImplementation,
} from "../../backend/src/performance-benchmark";
import { load, pipeline, typescriptSad } from "./bun_host";

const [, , pin, meta] = process.argv;
const { snapshot, environment, runSnapshotDigest } = JSON.parse(meta);
const digest = new Bun.CryptoHasher("sha256").update(readFileSync("first.gray")).update(readFileSync("second.gray")).digest("hex");
assert.equal(snapshot.datasetDigest, "sha256:" + digest);
assert.equal(snapshot.artifactDigest, "sha256:" + pin);
const { projectId, environmentRevision, repositoryId, machineRevision, workload, actorPrincipalId } = snapshot;
const definition: BenchmarkDefinition = {
  projectId, repositoryId, environmentRevision, machineRevision, actorPrincipalId, workload, runSnapshotDigest,
  hostId: environment.hostId, commit: snapshot.baseCommit ?? undefined,
  inputs: [{ datasetDigest: snapshot.datasetDigest }], environment: "development", scope: "end_to_end",
  concurrency: 1, warmup: 4, samples: 17, iterations: 5, timeoutMs: 45_000,
  resourceBudget: { maxCpuMs: 20_000, maxMemoryBytes: 512 * 1024 * 1024 },
};
const reference: BenchmarkImplementation = {
  capabilityId: snapshot.capabilityId, implementationId: "typescript", revision: 1,
  sourceRevision: snapshot.sourceDigest, sourceDigest: snapshot.sourceDigest,
  artifactDigest: "sha256:" + snapshot.sources["bun_host.ts"], effect: "pure",
  inputContract: "pinned-gray-pair-v1", outputContract: "motion-json-v1",
  execute: () => pipeline(typescriptSad),
  property: (_, output) => output === '{"pixels":262144,"sad":22363481,"changed":true}',
};
const baseline = await measureBenchmark(reference, definition);
assert.equal(baseline.status, "completed");
const extension = load(pin);
try {
  async function trial(implementationId: string, execute: BenchmarkImplementation["execute"]) {
    const candidate = { ...reference, implementationId, artifactDigest: snapshot.artifactDigest, execute,
      compiler: environment.compiler, compilerFlags: environment.compilerFlags,
      dependencyVersions: { abi: String(snapshot.abi), bun: environment.bun } };
    const verification = await verifyImplementations(reference, candidate, definition);
    assert.ok(verification.passed, verification.error);
    const run = await measureBenchmark(candidate, definition);
    assert.equal(run.status, "completed");
    const comparison = compareBenchmarks(baseline, run, { minimumImprovementPct: 15, verification });
    return { verification, run, comparison, retainBaseline: comparison.outcome !== "confirmed_improvement" };
  }
  const direct = await trial("rust-loaded", () => pipeline(extension.rustSad));
  const isolated = await trial("rust-isolated-per-frame", () => {
    const child = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "bun_host.ts"), "once", pin],
      { windowsHide: true, timeout: 5000, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (child.exitCode !== 0) throw Error("isolated host failed");
    return child.stdout.toString().trim();
  });
  console.log(JSON.stringify({ baseline, direct, isolated }));
} finally { extension.close(); }
