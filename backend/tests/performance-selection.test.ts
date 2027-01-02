import { expect, test } from "bun:test";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { SqliteStore } from "../src/db";
import {
  bindPerformanceMachine, checkCompatibility, executeImplementation, publicPerformanceHost, reconcileImplementation,
  selectImplementation, validatePolicy, validateVariant, type PerformanceBinding, type PerformanceHost, type PerformanceMachine,
  type PerformanceMachineCall, type PerformanceSelectionInput, type PerformanceVariant,
} from "../src/performance-selection";
import { performanceRoute } from "../src/performance-routing";
import { performanceHost } from "../src/performance-host";
import { savePerformanceRecord } from "../src/performance-store";
import { measureBenchmark, verifyImplementations } from "../src/performance-benchmark";

const hash = (value: unknown) => digestBytes(canonicalBytes(value));
const projectId = "project.codec";
const capabilityId = "codec.byte_sum";
const contract = { capabilityId, inputContract: "bytes.array/v1", outputContract: "integer/v1", effectContract: "pure" as const };
const nowMs = 100_000;
const data = (length: number) => Array.from({ length }, (_, i) => (i * 13 + 33) % 256);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

// A standalone WASM module for sum(memory[0..n]). Each invocation includes
// the JS-to-linear-memory copy, so correctness covers the actual boundary.
const section = (id: number, bytes: number[]) => [id, bytes.length, ...bytes];
const code = [
  1, 1, 0x7f,                                  // local accumulator i32
  2, 0x40, 3, 0x40,                            // block, loop
  0x20, 0, 0x45, 0x0d, 1,                      // break when n == 0
  0x20, 1, 0x20, 0, 0x41, 1, 0x6b, 0x22, 0,  // accumulator, --n
  0x2d, 0, 0, 0x6a, 0x21, 1,                  // load8_u, add, set
  0x0c, 0, 0x0b, 0x0b, 0x20, 1, 0x0b,
];
const moduleBytes = Uint8Array.from([
  0, 97, 115, 109, 1, 0, 0, 0,
  ...section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]), ...section(3, [1, 0]), ...section(5, [1, 0, 1]),
  ...section(7, [2, 6, ...new TextEncoder().encode("memory"), 2, 0, 3, ...new TextEncoder().encode("sum"), 0, 0]),
  ...section(10, [1, code.length, ...code]),
]);
const wasm = new WebAssembly.Instance(new WebAssembly.Module(moduleBytes)).exports;
function fastSum(values: number[]) {
  new Uint8Array((wasm.memory as WebAssembly.Memory).buffer).set(values);
  return (wasm.sum as (length: number) => number)(values.length);
}

// Coefficients in policy tests are controlled fixtures, independent of the
// measured benchmark test below. No assertion assumes that WASM is faster.
function variant(fast: boolean): PerformanceVariant {
  return {
    ...contract, projectId, implementationId: fast ? "wasm" : "typescript", revision: 1,
    sourceRevision: "commit.1", sourceDigest: hash((fast ? fastSum : sum).toString()),
    artifactDigest: fast ? digestBytes(moduleBytes) : hash(sum.toString()),
    machineId: fast ? "machine.wasm" : "machine.js", scope: "general", environment: "test",
    resources: { memoryBytes: fast ? 65536 : 512, timeoutMs: 5000, maxConcurrency: fast ? 3 : 30 },
    compatibility: fast ? { dependencies: ["wasm"], abi: "v1" } : {},
    benchmark: { evidenceDigest: hash(["fixture", fast]), startupMs: fast ? 3 : 0.1, msPerUnit: fast ? 0.001 : 0.01 },
    approvalStatus: "approved", correctnessDigest: hash("fixture.golden"),
  };
}
function binding(v: PerformanceVariant): PerformanceBinding {
  return { machineId: v.machineId, authorized: true, available: true, health: "healthy", artifactDigests: [v.artifactDigest],
    generation: 4, leaseToken: "private-fixture-lease", leaseUntilMs: nowMs + 90_000 };
}
function request(size = 1000) {
  const variants = [variant(false), variant(true)];
  const host: PerformanceHost = { hostId: "cpu.1", os: "linux", arch: "x64", instructions: ["avx2"],
    dependencies: ["wasm"], abi: "v1", memoryBytes: 100_000, concurrency: 0, load: 0, bindings: variants.map(binding) };
  return { projectId, capabilityId, requestId: "run.v1", environment: "test", host, policy: { ...contract, revision: 1 },
    inputSize: size, input: data(size), variants, nowMs } satisfies PerformanceSelectionInput & { input: number[] };
}
function operations(req: ReturnType<typeof request>, calls: PerformanceMachineCall[]) {
  return req.variants.map((v, index) => ({
    variant: v, binding: () => req.host.bindings[index]!,
    execute(input: unknown, call: PerformanceMachineCall) {
      calls.push(call);
      const output = (v.implementationId === "wasm" ? fastSum : sum)(input as number[]);
      return { receiptId: "receipt." + v.implementationId, status: "completed" as const, effectState: "none" as const, output };
    },
  }));
}

test("adaptive Machine runs actual TypeScript and WASM implementations against the same byte contract", async () => {
  const requests = [request(0), request(1), request(64), request(8192), request(65536)];
  const calls: PerformanceMachineCall[] = [];
  for (const req of requests) {
    const result = await executeImplementation(req, bindPerformanceMachine(operations(req, calls)));
    expect(result.status).toBe("completed");
    expect(result.output).toBe(sum(req.input));
    expect(result.selection.implementationId).toBe(req.inputSize < 100 ? "typescript" : "wasm");
    expect(result.attempts[0]?.selection.digest).toBe(result.selection.digest);
    expect(JSON.stringify(result)).not.toContain("private-fixture-lease");
    expect(selectImplementation({ ...req, host: publicPerformanceHost(req.host), variants: [...req.variants].reverse() })).toEqual(result.selection);
  }
  expect(calls.map(call => call.implementationId)).toEqual(["typescript", "typescript", "typescript", "wasm", "wasm"]);
  expect(calls[3]).toMatchObject({ machineId: "machine.wasm", revision: 1, generation: 4,
    artifactDigest: digestBytes(moduleBytes), inputDigest: hash(requests[3]!.input) });
});

test("hardware, load, observed regressions, network costs and a pin all constrain deterministic selection", () => {
  const req = request();
  const { host, policy } = req;
  const first = selectImplementation(req);
  expect(first.implementationId).toBe("wasm");
  const remote = host.bindings[1]!;
  remote.transferMsPerUnit = 1;
  expect(selectImplementation(req).implementationId).toBe("typescript");
  remote.transferMsPerUnit = 0;
  remote.observedSlowdown = 9;
  expect(selectImplementation(req).implementationId).toBe("typescript");
  expect(selectImplementation({ ...req, previous: first, nowMs: nowMs + 1 }).reason).not.toBe("stable_window");
  const degraded = selectImplementation(req);
  expect(selectImplementation({ ...req, previous: degraded, nowMs: nowMs + 9000 }).implementationId).toBe("typescript");
  remote.observedSlowdown = 7.3;
  expect(selectImplementation({ ...req, previous: degraded, nowMs: nowMs + 9000 }).reason).toMatch(/lowest_score|switch_cost_or_hysteresis|fallback_unavailable/);
  expect(selectImplementation({ ...req, previous: first, host: { ...host, load: 0.01 }, nowMs: nowMs + 1 }).reason).not.toBe("stable_window");
  remote.observedSlowdown = 1;
  remote.target = { ...host, hostId: "remote", load: 0.95 };
  expect(selectImplementation(req).implementationId).toBe("typescript");
  delete remote.target;
  expect(selectImplementation({ ...req, policy: { ...policy, autoSwitch: false, primaryImplementationId: "typescript" } }).reason).toBe("policy_pinned");
  for (const changes of [{ hostId: "small", memoryBytes: 1000 }, { dependencies: [] }, { concurrency: 3 }, { abi: "v2" }]) {
    expect(selectImplementation({ ...req, previous: first, host: { ...host, ...changes } }).implementationId).toBe("typescript");
  }
  expect(() => selectImplementation({ ...req, previous: { ...first, revision: 2 } })).toThrow("PERFORMANCE_SELECTION_STALE");
  expect(() => validatePolicy({ ...policy, minImprovement: NaN })).toThrow("PERFORMANCE_POLICY_INVALID");
});

test("GPU, SIMD, native ABI, dependencies, SSH availability, resources, leases and approval are fail-closed", () => {
  const req = request();
  const v = req.variants[1]!;
  const host = req.host;
  const unfit = { ...v, scope: "environment" as const, hostId: "apple", compatibility: {
    os: "darwin", arch: "arm64", instructions: ["neon"], gpu: "metal", dependencies: ["swift"], abi: "native/2",
  }, resources: { ...v.resources, vramBytes: 8192 } };
  const reasons = checkCompatibility(unfit, host, "production", nowMs);
  for (const reason of ["os_mismatch", "architecture_mismatch", "instruction_missing", "gpu_unavailable", "abi_mismatch",
    "host_mismatch", "vram_insufficient", "dependency_missing", "environment_mismatch"]) expect(reasons).toContain(reason);
  for (const patch of [{ health: "offline" as const }, { health: "revoked" as const }, { health: "unhealthy" as const },
    { artifactDigests: [] }, { authorized: false }, { available: false }, { leaseUntilMs: nowMs }]) {
    const bindings = [host.bindings[0]!, { ...host.bindings[1]!, ...patch }];
    expect(selectImplementation({ ...req, host: { ...host, bindings } }).implementationId).toBe("typescript");
  }
  for (const patch of [{ projectId: "another" }, { approvalStatus: "revoked" as const }, { approvalStatus: "verified" as const },
    { inputContract: "different" }, { effectContract: "external" as const }, { outputContract: "different" }]) {
    expect(selectImplementation({ ...req, variants: [{ ...v, ...patch }] }).status).toBe("blocked");
  }
  expect(() => validateVariant({ ...v, sourceDigest: "bogus" })).toThrow("PERFORMANCE_VARIANT_INVALID");
  expect(() => validateVariant({ ...v, scope: "environment" })).toThrow("PERFORMANCE_VARIANT_INVALID");
  expect(() => selectImplementation({ ...req, variants: [v, v] })).toThrow("PERFORMANCE_REVISION_CONFLICT");
});

test("pure native load failure pins both revisions and fallback requires a matching idempotency proof", async () => {
  const req = request();
  const calls: PerformanceMachineCall[] = [];
  const events: string[] = [];
  const machine: PerformanceMachine = {
    record: async event => { events.push("selection" in event ? event.receiptId : event.implementationId!); },
    async execute(call) {
      calls.push(call);
      if (call.implementationId === "wasm") return { receiptId: "native.failed", status: "failed", effectState: "none", error: "DLL_LOAD_FAILED" };
      return { receiptId: "fallback.completed", status: "completed", effectState: "none", output: sum(call.input as number[]) };
    },
  };
  const result = await executeImplementation(req, machine);
  expect(result.output).toBe(sum(req.input));
  expect(result.selection.reason).toBe("fallback_after_failure");
  expect(events).toEqual(["wasm", "native.failed", "typescript", "fallback.completed"]);
  expect(calls.map(c => c.selectionDigest)).toEqual(result.attempts.map(a => a.selection.digest));
  expect(result.attempts[1]?.selection.previousDigest).toBe(result.attempts[0]?.selection.digest);
  expect(result.attempts[0]?.error).toBe("DLL_LOAD_FAILED");
  expect((await executeImplementation({ ...req, policy: { ...req.policy, allowFallback: false } }, machine)).attempts).toHaveLength(1);
  const retry = { ...req, policy: { ...req.policy, effectContract: "idempotent" as const },
    variants: req.variants.map(v => ({ ...v, effectContract: "idempotent" as const, safeRetryDigest: hash(v.implementationId) })) };
  expect((await executeImplementation(retry, machine)).attempts).toHaveLength(1);
  retry.variants[0]!.safeRetryDigest = retry.variants[1]!.safeRetryDigest;
  expect((await executeImplementation(retry, machine)).attempts).toHaveLength(2);
  const thrown = await executeImplementation(req, { async execute() { throw new Error("DLL_LOAD_FAILED"); } });
  expect(thrown.attempts[0]?.error).toBe("DLL_LOAD_FAILED");
  const badOutput = await executeImplementation(req, { async execute(call) {
    if (call.implementationId === "wasm") return { receiptId: "bad.output", status: "completed", effectState: "none", output: undefined };
    return { receiptId: "fallback.output", status: "completed", effectState: "none", output: sum(call.input as number[]) };
  } });
  expect(badOutput.status).toBe("completed");
  expect(badOutput.attempts[0]?.error).toBe("PERFORMANCE_OUTPUT_INVALID");
  expect(badOutput.selection.implementationId).toBe("typescript");
});

test("external unknown effect reconciles by receipt only, never replays the write or silently switches implementations", async () => {
  const req = request();
  const write = { ...req, policy: { ...req.policy, effectContract: "external" as const },
    variants: req.variants.map(v => ({ ...v, effectContract: "external" as const })) };
  let writes = 0, queries = 0;
  const machine: PerformanceMachine = {
    async execute() { writes++; return { receiptId: "write.1", status: "unknown", effectState: "unknown", error: "SSH_DISCONNECTED" }; },
    async reconcile(call) {
      queries++;
      expect(call.priorReceiptId).toBe("write.1");
      expect(call.implementationId).toBe("wasm");
      return { receiptId: "query.1", status: "completed", effectState: "applied", output: "confirmed" };
    },
  };
  const prior = await executeImplementation(write, machine);
  expect(prior.status).toBe("unknown");
  expect(prior.attempts).toHaveLength(1);
  await expect(reconcileImplementation({ ...write, input: [1] }, prior, machine)).rejects.toThrow("PERFORMANCE_RECONCILE_CONFLICT");
  const moved = structuredClone(write);
  moved.host.bindings[1]!.generation++;
  expect((await reconcileImplementation(moved, prior, machine)).status).toBe("needs_reconcile");
  const confirmed = await reconcileImplementation(write, prior, machine);
  expect(confirmed.output).toBe("confirmed");
  expect(confirmed.attempts[1]).toMatchObject({ receiptId: "write.1", reconcileReceiptId: "query.1" });
  expect(await reconcileImplementation(write, confirmed, machine)).toEqual(confirmed);
  expect([writes, queries]).toEqual([1, 1]);
  const disconnected = await executeImplementation(write, { async execute() { throw new Error("Bearer forbidden-token"); } });
  expect(disconnected.status).toBe("unknown");
  expect(JSON.stringify(disconnected)).not.toContain("forbidden-token");
  const contradiction = await executeImplementation(write, { async execute() {
    return { receiptId: "bad.reply", status: "completed", effectState: "unknown", output: "false positive" };
  } });
  expect(contradiction.status).toBe("needs_reconcile");
  expect(contradiction.output).toBeUndefined();
});

test("a changed Machine generation, cancellation, timeout or secret-bearing output cannot silently complete", async () => {
  const req = request();
  const calls: PerformanceMachineCall[] = [];
  const ops = operations(req, calls);
  for (const op of ops) {
    const original = op.binding;
    op.binding = () => ({ ...original(), generation: 99 });
  }
  const machine = bindPerformanceMachine(ops);
  expect((await executeImplementation(req, machine)).error).toBe("PERFORMANCE_MACHINE_FENCED");
  const cancelled = await executeImplementation({ ...req, signal: AbortSignal.abort() }, machine);
  expect(cancelled.status).toBe("cancelled");
  expect(calls).toHaveLength(0);
  const short = request(1);
  short.variants = [short.variants[0]!];
  short.variants[0]!.resources.timeoutMs = 5;
  const slow = await executeImplementation(short, { execute: () => new Promise(() => {}) });
  expect(slow.error).toBe("PERFORMANCE_TIMEOUT");
  const leaked = await executeImplementation(req, { async execute(call) {
    return { receiptId: "bad.secret", status: "completed", effectState: "none", output: { detail: call.leaseToken } };
  } });
  expect(leaked.error).toBe("PERFORMANCE_NO_ELIGIBLE_FALLBACK");
  expect(JSON.stringify(leaked)).not.toContain("private-fixture-lease");
});

test("routing consumes verified host benchmarks and persisted policy, blocks forged production activation", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const repo = store.professorDevelopment;
    const runtime = performanceHost(repo, projectId);
    const [reference, typed] = runtime.implementations;
    const at = new Date().toISOString();
    const args = { projectId, capabilityId: reference!.capabilityId, environment: "development", requestId: "select.1" };
    const initial = await performanceRoute(repo, "perf.compatibility", args, runtime, at);
    expect(initial.status).toBe("blocked");
    expect(initial.items).toHaveLength(2);
    const values = [1, 1, 2, 3, 3, 3, 255];
    const definition = { projectId, environmentRevision: runtime.environmentRevision, workload: "routing", inputs: [values],
      samples: 3, warmup: 1, iterations: 2, concurrency: 2 };
    const proof = await verifyImplementations(reference!, typed!, definition);
    expect(proof.passed).toBe(true);
    const persist = (id: string, kind: string, status: string, detail: Record<string, unknown>) =>
      savePerformanceRecord(repo, { id, projectId, kind, subjectId: id, requestId: id, status,
        revision: 1, generation: 1, createdAt: at, updatedAt: at, ...detail });
    for (const implementation of runtime.implementations) {
      const run = await measureBenchmark(implementation, definition);
      expect(run.status).toBe("completed");
      expect(run.metrics!.p95Ms).toBeGreaterThan(0);
      const v: PerformanceVariant = {
        ...args, environment: "development", implementationId: implementation.implementationId, revision: implementation.revision,
        inputContract: implementation.inputContract, outputContract: implementation.outputContract, effectContract: implementation.effectContract,
        sourceRevision: implementation.sourceRevision, sourceDigest: implementation.sourceDigest, artifactDigest: implementation.artifactDigest,
        machineId: implementation.machineId, scope: implementation.scope, resources: implementation.resources, compatibility: implementation.compatibility,
        benchmark: { startupMs: run.metrics!.coldStartMs, msPerUnit: run.metrics!.p95Ms / values.length, evidenceDigest: run.digest },
        correctnessDigest: proof.digest, approvalStatus: "verified",
      };
      await persist(v.implementationId, "variant", "verified", { variant: v });
      await persist("forged." + v.implementationId, "variant", "approved", {
        variant: { ...v, approvalStatus: "approved", environment: "production" }, proof: { approved: true } });
    }
    await persist("policy", "policy", "active", { capabilityId: args.capabilityId, autoSwitch: false, preferredImplementationId: typed!.implementationId });
    const selected = await performanceRoute(repo, "perf.select", { ...args, inputSize: values.length }, runtime, at);
    expect(selected).toMatchObject({ status: "selected", qualification: "verified_experiment", reason: "policy_pinned", implementationId: typed!.implementationId });
    await persist("selection", "selection", "selected", { selection: selected.selection });
    const result = await performanceRoute(repo, "perf.execute", { ...args, requestId: "execute.1", input: values }, runtime, at);
    expect(result.status).toBe("completed");
    expect((result.output as number[]).slice(0, 4)).toEqual([0, 2, 1, 3]);
    expect(result.selection).toMatchObject({ previousDigest: selected.digest, implementationId: typed!.implementationId });
    expect(JSON.stringify(result)).not.toContain(runtime.host.bindings[0]!.leaseToken);
    await expect(performanceRoute(repo, "perf.execute", { ...args, input: { values } }, runtime, at)).rejects.toThrow("PERFORMANCE_INPUT_SIZE_INVALID");
    const denied = await performanceRoute(repo, "perf.execute", { ...args, input: values, environment: "production" }, runtime, at);
    expect(denied.status).toBe("blocked");
    expect(denied.attempts).toHaveLength(0);
  } finally { store.db.close(); }
});
