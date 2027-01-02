import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { withReviewTransaction } from "../src/human-lock-context";
import { measureBenchmark, verifyImplementations } from "../src/performance-benchmark";
import { performanceHost, registerPerformanceHost } from "../src/performance-host";
import { executeImplementation, publicPerformanceHost, type PerformanceVariant } from "../src/performance-selection";
import { savePerformanceRecord } from "../src/performance-store";
import { SystemClock } from "../src/legacy/foundation";

const projectId = "project-histogram";

test("performance host provider lookup is per database and project with fenced disposal", async () => {
  const first = new SqliteStore(":memory:", ":memory:");
  const second = new SqliteStore(":memory:", ":memory:");
  try {
    const local = performanceHost(first.professorDevelopment, projectId);
    const one = registerPerformanceHost(first.professorDevelopment, projectId, () => ({ ...local, environmentRevision: "custom-v1" }));
    expect(performanceHost(first.professorDevelopment, projectId).environmentRevision).toBe("custom-v1");
    expect(performanceHost(second.professorDevelopment, projectId).environmentRevision).not.toBe("custom-v1");
    expect(performanceHost(first.professorDevelopment, "other").environmentRevision).not.toBe("custom-v1");
    const two = registerPerformanceHost(first.professorDevelopment, projectId, () => ({ ...local, environmentRevision: "custom-v2" }));
    one();
    expect(performanceHost(first.professorDevelopment, projectId).environmentRevision).toBe("custom-v2");
    two();
    const after = performanceHost(first.professorDevelopment, projectId);
    expect(after.environmentRevision).toBe(local.environmentRevision);
    expect(after.host.bindings[0]!.leaseToken).not.toBe(local.host.bindings[0]!.leaseToken);
  } finally { first.close(); second.close(); }
});

for (const mode of ["sync", "async"] as const) {
  test(`real portable histogram benchmark, equivalence and experiment Machine execution on ${mode}`, async () => {
    const store = mode === "sync" ? new SqliteStore(":memory:", ":memory:") :
      await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    try {
      const repo = store.professorDevelopment;
      const { implementations, host, machine, environmentRevision, extensionMachine } = performanceHost(repo, projectId);
      const reference = implementations[0]!;
      const typed = implementations[1]!;
      expect(typed.capabilityId).toBe("mao.histogram");
      expect(reference.implementationId).toBe("mao.histogram.reference");
      expect(typed.implementationId).toBe("mao.histogram.typed");
      expect(reference.inputs(4096)).toEqual(typed.inputs(4096));
      expect(() => typed.inputs(-5)).toThrow();
      expect(() => typed.inputs(1_048_577)).toThrow();
      expect(extensionMachine).toBeUndefined();
      const binding = host.bindings[0]!;
      expect(binding.leaseToken).toBeTruthy();
      expect(JSON.stringify(publicPerformanceHost(host))).not.toContain(binding.leaseToken);
      expect(host.memoryBytes).toBeGreaterThan(0);
      expect(host.os).toBe(process.platform);
      expect(host.arch).toBe(process.arch);
      const definition = { inputs: reference.inputs(4096), projectId, environmentRevision, workload: "histogram",
        hostId: host.hostId, samples: 3, warmup: 1, iterations: 2, concurrency: 2 };
      const proof = await verifyImplementations(reference, typed, definition);
      expect(proof.passed).toBe(true);
      expect(proof.checks.golden).toBe(3);
      expect(proof.checks.randomized).toBe(32);
      expect(proof.checks.property).toBeGreaterThan(0);
      expect(proof.checks.errors).toBeGreaterThan(0);
      const run = await measureBenchmark(typed, definition);
      expect(run.status).toBe("completed");
      expect(run.metrics.throughput).toBeGreaterThan(0);
      const { implementationId, sourceRevision, sourceDigest, artifactDigest, compatibility, resources, machineId, revision, scope,
        inputContract, outputContract, effectContract, capabilityId } = typed;
      const contract = { inputContract, outputContract, effectContract, capabilityId };
      const variant: PerformanceVariant = {
        ...contract, projectId, implementationId, sourceRevision, sourceDigest, artifactDigest, compatibility, resources, machineId,
        revision, scope, environment: "development", approvalStatus: "verified", correctnessDigest: proof.digest,
        benchmark: { evidenceDigest: run.digest, startupMs: run.metrics.coldStartMs, msPerUnit: run.metrics.p50Ms / 4096 },
      };
      const at = new SystemClock().now();
      const input = [0, 1, 0, 255];
      const request = { requestId: "execute", projectId, capabilityId, host, variants: [variant], policy: { ...contract, revision: 1 },
        environment: variant.environment, experimental: true, input, inputSize: input.length, nowMs: at.getTime() };
      expect((await executeImplementation(request, machine)).status).not.toBe("completed");
      const row = await withReviewTransaction(repo, tx => savePerformanceRecord(tx, {
        id: "variant-1", projectId, kind: "variant", subjectId: capabilityId, status: "verified", requestId: "verify",
        revision: 1, generation: 1, variant, createdAt: at.toISOString(), updatedAt: at.toISOString(),
      }));
      const execution = await executeImplementation(request, machine);
      expect(execution.status).toBe("completed");
      expect(execution.output).toEqual([2, 1, ...Array(253).fill(0), 1]);
      expect(JSON.stringify(execution)).not.toContain(binding.leaseToken);
      const reject = async (overrides: Partial<typeof request>) =>
        expect((await executeImplementation({ ...request, ...overrides }, machine)).status).not.toBe("completed");
      await reject({ input: [256], inputSize: 1 });
      await reject({ host: { ...host, bindings: [{ ...binding, leaseToken: "forged" }] } });
      await reject({ host: { ...host, bindings: [{ ...binding, generation: binding.generation + 1 }] } });
      await reject({ environment: "production", variants: [{ ...variant, environment: "production", approvalStatus: "approved" }] });
      await withReviewTransaction(repo, tx => savePerformanceRecord(tx, { ...row, revision: 2, status: "revoked" }));
      await reject({});
    } finally { await store.close(); }
  });
}
