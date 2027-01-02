import * as os from "node:os";
import { canonicalBytes, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";

/** Only host adapters create implementations. No module path, command, source,
 * precomputed timing or arbitrary code is loaded from the benchmark request. */
export type BenchmarkImplementation = {
  capabilityId: string; implementationId: string; revision: string | number;
  sourceDigest: string; artifactDigest: string; sourceRevision?: string;
  effect?: string; effectContract?: string; inputContract?: string; outputContract?: string;
  compiler?: string; compilerFlags?: string[]; dependencyVersions?: Record<string, string>;
  projectId?: string; environment?: string; compatible?: boolean;
  execute: (input: any, signal: AbortSignal) => unknown | Promise<unknown>;
  // Domain-specific oracles are installed by the host, never by a candidate.
  property?: (input: any, output: any) => boolean;
  generateInput?: (seed: number) => unknown;
  golden?: { input: unknown; output: unknown }[];
  boundaries?: unknown[];
};
export type BenchmarkDefinition = {
  projectId: string; environmentRevision: string; inputs: unknown[]; workload: string;
  environment?: string; repositoryId?: string; commit?: string; machineRevision?: string; hostId?: string;
  concurrency?: number; warmup?: number; iterations?: number; samples?: number; timeoutMs?: number;
  resourceBudget?: { maxMemoryBytes?: number; maxCpuMs?: number };
  signal?: AbortSignal; actorPrincipalId?: string; runSnapshotDigest?: string;
  scope?: "micro" | "end_to_end"; absoluteTolerance?: number; relativeTolerance?: number;
};
export type BenchmarkMetrics = {
  /** Throughput is completed invocations per wall second. Time fields are ms.
   * CPU and memory are process-wide samples, not per-thread allocation counts.
   * Cost is CPU seconds, not a currency estimate. */
  elapsedMs: number; throughput: number; p50Ms: number; p95Ms: number; p99Ms: number;
  cpuMs: number; memoryBytes: number; peakMemoryBytes: number;
  errorRate: number; coldStartMs: number; executionCost: number;
};
export type BenchmarkOutcome = "confirmed_improvement" | "no_significant_change" | "regression" | "inconclusive"
  | "incompatible" | "blocked" | "failed" | "unknown_effect";
type Status = "completed" | "blocked" | "failed" | "incompatible" | "unknown_effect";
type Sample = { elapsedMs: number; calls: number; cpuMs: number; memoryBytes: number; p95Ms: number };
type Profile = {
  stages: { name: string; elapsedMs: number; calls: number }[];
  samples: Sample[]; baselineMemoryBytes: number; endMemoryBytes: number;
  resourceScope: "process"; costUnit: "cpu_seconds"; wallMs: number; digest: string;
};
type Evidence = {
  projectId: string; environmentRevision: string; workload: string; inputDigest: string;
  workloadDigest: string; capabilityId: string; status: Status; error?: string;
  createdAt: string; digest: string;
};
export type BenchmarkRun = Evidence & {
  runId: string; implementationId: string; revision: string | number; implementationDigest: string;
  sourceDigest: string; artifactDigest: string; sourceRevision?: string; repositoryId?: string; commit?: string;
  environment: string; machineRevision?: string; hostId: string;
  cpu: string; os: string; arch: string; runtimeVersion: string; totalMemoryBytes: number;
  compiler?: string; compilerFlags?: string[]; dependencyVersions?: Record<string, string>;
  actorPrincipalId?: string; runSnapshotDigest?: string;
  concurrency: number; warmup: number; iterations: number; samples: number; sampleCount: number;
  timeoutMs: number; resourceBudget: NonNullable<BenchmarkDefinition["resourceBudget"]>;
  scope: "micro" | "end_to_end"; calls: number; outputDigest: string;
  metrics: BenchmarkMetrics; profile: Profile;
};
export type BenchmarkVerification = Evidence & {
  passed: boolean; referenceDigest: string; candidateDigest: string;
  checks: Record<string, number>; maxAbsoluteError: number; maxRelativeError: number;
  absoluteTolerance: number; relativeTolerance: number; outputDigest: string; referenceOutputDigest: string;
};
export type BenchmarkComparison = {
  outcome: BenchmarkOutcome; improvementPct: number; reasons: string[]; digest: string;
  baselineDigest: string; candidateDigest: string; minimumImprovementPct: number;
  lowerBoundPct: number; upperBoundPct: number; verificationDigest?: string; additionalCostMs: number;
};
const host = os as typeof os & { cpus(): { model: string }[]; release(): string; totalmem(): number };
const runtime = process as typeof process & {
  cpuUsage(): { user: number; system: number }; memoryUsage(): { rss: number; heapUsed: number };
};
const cpu = () => { const { user, system } = runtime.cpuUsage(); return (user + system) / 1000; };
const memory = () => runtime.memoryUsage().rss;
const clock = new SystemClock();
const now = () => clock.monotonic() * 1000;
const hash = (value: unknown) => digestBytes(canonicalBytes(value));
const signed = <T extends object>(value: T): T & { digest: string } => {
  const payload = JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item === "number" && !Number.isFinite(item)) throw new Error("PERFORMANCE_NONFINITE_VALUE");
    return item;
  }));
  return { ...payload, digest: hash(payload) };
};
function authentic(value: unknown): value is { digest: string } {
  if (!value || typeof value !== "object") return false;
  const { digest, ...payload } = value as Record<string, unknown>;
  try { return digest === hash(payload); } catch { return false; }
}
export function isBenchmarkRun(value: unknown): value is BenchmarkRun {
  if (!authentic(value)) return false;
  const record = value as BenchmarkRun;
  return !!record.runId && !!record.metrics && authentic(record.profile) &&
    Array.isArray(record.profile.samples) && record.sampleCount === record.profile.samples.length &&
    (record.status !== "completed" || record.sampleCount === record.samples && record.calls > 0 &&
      record.profile.samples.every(s => s.calls > 0 && s.elapsedMs > 0 && Number.isFinite(s.elapsedMs)));
}
class Halt extends Error {
  constructor(readonly status: Exclude<Status, "completed">, reason: string) { super(reason); }
}
function bounded(value: number, min: number, max: number) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error("PERFORMANCE_BUDGET_INVALID");
  return value;
}
function count(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("PERFORMANCE_COUNT_INVALID");
  return value;
}
const fingerprint = (impl: BenchmarkImplementation) => hash([
  impl.capabilityId, impl.implementationId, impl.revision, impl.sourceDigest, impl.artifactDigest,
  impl.inputContract ?? null, impl.outputContract ?? null, impl.effectContract ?? impl.effect ?? null,
]);
function configuration(def: BenchmarkDefinition) {
  if (!def.projectId?.trim() || !def.environmentRevision?.trim() || !def.workload?.trim() ||
      !Array.isArray(def.inputs) || !def.inputs.length || def.inputs.length > 4096 ||
      (def.scope !== undefined && !["micro", "end_to_end"].includes(def.scope))) throw new Error("PERFORMANCE_WORKLOAD_INVALID");
  if (!["development", "test"].includes(def.environment ?? "development")) throw new Error("PERFORMANCE_ENVIRONMENT_FORBIDDEN");
  const iterations = count(def.iterations ?? 1, 1, 10_000);
  const samples = count(def.samples ?? 11, 1, 256);
  const warmup = count(def.warmup ?? 2, 0, 100);
  const concurrency = count(def.concurrency ?? 1, 1, 64);
  const timeoutMs = count(def.timeoutMs ?? 15_000, 1, 120_000);
  const absoluteTolerance = bounded(def.absoluteTolerance ?? 0, 0, Number.MAX_VALUE);
  const relativeTolerance = bounded(def.relativeTolerance ?? 0, 0, 1);
  const resourceBudget = {
    maxMemoryBytes: count(def.resourceBudget?.maxMemoryBytes ?? host.totalmem(), 1, host.totalmem()),
    maxCpuMs: bounded(def.resourceBudget?.maxCpuMs ?? timeoutMs * 4, 1, 480_000),
  };
  const bytes = canonicalBytes(def.inputs);
  const multiplier = 1 + (warmup + samples) * iterations;
  if (bytes.length > 8_388_608 || multiplier * bytes.length > 536_870_912 || multiplier * def.inputs.length > 250_000)
    throw new Error("PERFORMANCE_WORKLOAD_TOO_LARGE");
  const inputs: unknown[] = structuredClone(def.inputs);
  const identity = {
    projectId: def.projectId, environmentRevision: def.environmentRevision, workload: def.workload,
    inputDigest: digestBytes(bytes), scope: def.scope ?? "end_to_end", environment: def.environment ?? "development",
    hostId: def.hostId ?? os.hostname(), cpu: host.cpus()[0]?.model ?? "unknown",
    os: process.platform + "-" + host.release(), arch: process.arch, runtimeVersion: "bun-" + Bun.version,
    totalMemoryBytes: host.totalmem(), repositoryId: def.repositoryId, machineRevision: def.machineRevision,
    concurrency, iterations, warmup, samples, timeoutMs, resourceBudget, absoluteTolerance, relativeTolerance,
  };
  return { ...identity, inputs, workloadDigest: signed(identity).digest };
}
type Config = ReturnType<typeof configuration>;
function compatible(impl: BenchmarkImplementation, c: Config) {
  if ((impl.effectContract ?? impl.effect) !== "pure" || (impl.effect && impl.effect !== "pure") ||
      (impl.projectId && impl.projectId !== c.projectId) || impl.environment && impl.environment !== c.environment ||
      impl.compatible === false || !impl.sourceDigest || !impl.artifactDigest || !impl.capabilityId ||
      !impl.implementationId || impl.revision === undefined || typeof impl.execute !== "function")
    throw new Halt("incompatible", "PERFORMANCE_IMPLEMENTATION_INCOMPATIBLE");
}

// The timer interrupts promises and signals trusted adapters. Non-yielding
// JavaScript is checked immediately on return. Native and remote work requires
// the owning Machine's own preemptive timeout and resource isolation.
class Guard {
  readonly signal: AbortSignal;
  readonly start = now();
  readonly cpuStart = cpu();
  readonly memoryStart = memory();
  peak = this.memoryStart;
  private timer: ReturnType<typeof setTimeout>;
  private controller = new AbortController();
  private cancel = () => this.controller.abort(new Halt("blocked", "PERFORMANCE_CANCELLED"));
  constructor(readonly config: Config, private parent?: AbortSignal) {
    this.signal = this.controller.signal;
    this.timer = setTimeout(() => this.controller.abort(new Halt("blocked", "PERFORMANCE_TIMEOUT")), config.timeoutMs);
    if (parent?.aborted) this.cancel();
    else parent?.addEventListener("abort", this.cancel, { once: true });
  }
  check() {
    this.signal.throwIfAborted();
    this.peak = Math.max(this.peak, memory());
    if (this.peak > this.config.resourceBudget.maxMemoryBytes) throw new Halt("blocked", "PERFORMANCE_MEMORY_LIMIT");
    if (cpu() - this.cpuStart > this.config.resourceBudget.maxCpuMs) throw new Halt("blocked", "PERFORMANCE_CPU_LIMIT");
    if (now() - this.start >= this.config.timeoutMs) throw new Halt("blocked", "PERFORMANCE_TIMEOUT");
  }
  async wait<T>(promise: Promise<T>): Promise<T> {
    let stop!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      stop = () => reject(this.signal.reason);
      if (this.signal.aborted) stop(); else this.signal.addEventListener("abort", stop, { once: true });
    });
    try { return await Promise.race([promise, interrupted]); }
    finally { this.signal.removeEventListener("abort", stop); }
  }
  close() {
    clearTimeout(this.timer);
    this.parent?.removeEventListener("abort", this.cancel);
    if (!this.signal.aborted) this.controller.abort();
  }
}
function failure(error: unknown): { status: Exclude<Status, "completed">; error: string } {
  if (error instanceof Halt) return { status: error.status, error: error.message };
  return { status: "failed", error: "PERFORMANCE_EXECUTION_FAILED" };
}
// A supposedly pure adapter reporting an indeterminate external effect is
// a broken binding. Stop even during differential testing; never retry it as
// a recognized error vector or treat identical failures as equivalence.
function assertKnownEffect(value: unknown) {
  if (!value || typeof value !== "object") return;
  const row = value as Record<string, unknown>;
  if (row.effectState === "unknown" || row.status === "unknown_effect" ||
      typeof row.code === "string" && row.code.toUpperCase().endsWith("UNKNOWN_EFFECT"))
    throw new Halt("unknown_effect", "PERFORMANCE_UNKNOWN_EFFECT");
}
const percentile = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
const sort = (values: number[]) => values.sort((a,b) => a-b);
const outputHash = (value: unknown) => {
  const bytes = canonicalBytes(value);
  if (bytes.length > 8_388_608) throw new Halt("blocked", "PERFORMANCE_OUTPUT_LIMIT");
  return digestBytes(bytes);
};

/** Each sample covers the complete input set, repeated iterations times.
 * Batches overlap at most concurrency invocations. Validation and profiling
 * overhead are accounted for separately from the timed request path. */
export async function measureBenchmark(impl: BenchmarkImplementation, definition: BenchmarkDefinition): Promise<BenchmarkRun> {
  const config = configuration(definition);
  const { inputs, ...metadata } = config;
  const createdAt = clock.now().toISOString();
  const runId = "benchmark:" + randomUuid();
  const implementationDigest = fingerprint(impl);
  const expected: string[] = [];
  const inputHashes = inputs.map(hash);
  const recorded: Sample[] = [];
  const latencies: number[] = [];
  const stages = ["input_copy", "execute", "output_copy", "validation"].map(name => ({ name, calls: 0, elapsedMs: 0 }));
  const track = (index: number, start: number, end: number) => {
    stages[index].elapsedMs += end - start;
    stages[index].calls++;
  };
  const guard = new Guard(config, definition.signal);
  let coldStartMs = 0, calls = 0, failures = 0, attempts = 0;
  let status: Status = "completed", error: string | undefined;
  async function invoke(index: number, measured: boolean) {
    guard.signal.throwIfAborted();
    const start = now();
    const input = structuredClone(inputs[index]);
    const begin = now();
    attempts++;
    let output: unknown;
    try {
      const raw = impl.execute(input, guard.signal);
      output = raw && typeof (raw as Promise<unknown>).then === "function"
        ? await guard.wait(Promise.resolve(raw)) : raw;
      assertKnownEffect(output);
    } catch (e) {
      failures++;
      assertKnownEffect(e);
      if (guard.signal.aborted) throw guard.signal.reason;
      throw e;
    }
    const end = now();
    const value = structuredClone(output);
    const finish = now();
    if (measured) {
      track(0, start, begin); track(1, begin, end); track(2, end, finish);
      latencies.push(finish - start);
      calls++;
    }
    return { value, input, index };
  }
  async function batch(measured: boolean, count: number) {
    const first = latencies.length;
    const cpuStart = cpu();
    let elapsedMs = 0;
    for (let offset = 0; offset < count; offset += config.concurrency) {
      guard.check();
      const size = Math.min(config.concurrency, count - offset);
      const start = now();
      const results = await Promise.all(Array.from({ length: size }, (_, k) => invoke((offset + k) % inputs.length, measured)));
      const end = now();
      elapsedMs += end - start;
      guard.check();
      for (const { value, input, index } of results) {
        if (hash(input) !== inputHashes[index]) throw new Halt("failed", "PERFORMANCE_INPUT_MUTATED");
        const result = outputHash(value);
        if (expected[index] && result !== expected[index]) throw new Halt("failed", "PERFORMANCE_NONDETERMINISTIC");
        expected[index] = result;
      }
      if (measured) track(3, end, now());
    }
    guard.check();
    if (measured) recorded.push({ elapsedMs, calls: count, cpuMs: cpu() - cpuStart,
      memoryBytes: memory(), p95Ms: percentile(sort(latencies.slice(first)), 0.95) });
    return elapsedMs;
  }
  try {
    compatible(impl, config);
    coldStartMs = await batch(false, 1);
    const count = inputs.length * config.iterations;
    for (let i = 0; i < config.warmup; i++) await batch(false, count);
    for (let i = 0; i < config.samples; i++) await batch(true, count);
  } catch (e) {
    ({ status, error } = failure(e));
  } finally { guard.close(); }
  const endMemoryBytes = memory();
  const profile = signed({ stages, samples: recorded, baselineMemoryBytes: guard.memoryStart,
    endMemoryBytes, resourceScope: "process" as const, costUnit: "cpu_seconds" as const, wallMs: now() - guard.start });
  const elapsedMs = recorded.reduce((sum, v) => sum + v.elapsedMs, 0);
  const cpuMs = cpu() - guard.cpuStart;
  sort(latencies);
  const metrics: BenchmarkMetrics = {
    elapsedMs, throughput: elapsedMs ? recorded.reduce((sum,v) => sum + v.calls, 0) * 1000 / elapsedMs : 0,
    p50Ms: percentile(latencies, 0.5), p95Ms: percentile(latencies, 0.95), p99Ms: percentile(latencies, 0.99),
    cpuMs, memoryBytes: endMemoryBytes, peakMemoryBytes: Math.max(guard.peak, endMemoryBytes),
    coldStartMs, executionCost: cpuMs / 1000, errorRate: failures / Math.max(attempts, 1),
  };
  return signed({ ...metadata, createdAt, runId, status, error, implementationDigest,
    implementationId: impl.implementationId, revision: impl.revision, sourceDigest: impl.sourceDigest,
    artifactDigest: impl.artifactDigest, capabilityId: impl.capabilityId, sourceRevision: impl.sourceRevision,
    compiler: impl.compiler, compilerFlags: impl.compilerFlags, dependencyVersions: impl.dependencyVersions,
    commit: definition.commit, actorPrincipalId: definition.actorPrincipalId, runSnapshotDigest: definition.runSnapshotDigest,
    calls, sampleCount: recorded.length, outputDigest: hash(expected), metrics, profile });
}

type Observation = { value: unknown; failed: false } | { code: string; failed: true };
async function observe(impl: BenchmarkImplementation, datum: unknown, guard: Guard): Promise<Observation> {
  guard.check();
  const input = structuredClone(datum);
  let observation: Observation;
  try {
    const value = await guard.wait(Promise.resolve(impl.execute(input, guard.signal)));
    assertKnownEffect(value);
    observation = { value: structuredClone(value), failed: false };
  } catch (error) {
    if (error instanceof Halt) throw error;
    assertKnownEffect(error);
    if (guard.signal.aborted) throw guard.signal.reason;
    if (!(error instanceof Error)) throw new Halt("failed", "PERFORMANCE_ERROR_CONTRACT");
    const code = (error as { code?: unknown }).code;
    // Exception details never enter receipts. Unknown, untyped exceptions
    // still need the same message to represent the same error contract.
    observation = { failed: true, code: hash([error.name, code ?? error.message]) };
  }
  guard.check();
  if (hash(input) !== hash(datum)) throw new Halt("failed", "PERFORMANCE_INPUT_MUTATED");
  return observation;
}

/** The reference owns golden, randomized and boundary vectors. Numeric error
 * tolerances apply only to leaf numbers, never missing fields or array items. */
export async function verifyImplementations(reference: BenchmarkImplementation, candidate: BenchmarkImplementation,
  definition: BenchmarkDefinition): Promise<BenchmarkVerification> {
  const config = configuration(definition);
  const createdAt = clock.now().toISOString();
  const checks = { differential: 0, golden: 0, boundary: 0, randomized: 0, property: 0,
    errors: 0, repeatability: 0, concurrent: 0, numeric: 0 };
  const referenceOutputs: string[] = [], outputs: string[] = [];
  let maxAbsoluteError = 0, maxRelativeError = 0;
  let status: Status = "completed", error: string | undefined;
  const guard = new Guard(config, definition.signal);
  const mismatch = (kind = "OUTPUT") => { throw new Halt("failed", "PERFORMANCE_" + kind + "_MISMATCH"); };
  function equivalent(a: unknown, b: unknown): void {
    if (typeof a === "number" && typeof b === "number") {
      checks.numeric++;
      const delta = Math.abs(a - b);
      const relative = delta / Math.max(Math.abs(a), Number.MIN_VALUE);
      if (!Number.isFinite(delta) || (delta > config.absoluteTolerance && relative > config.relativeTolerance)) mismatch("PRECISION");
      maxAbsoluteError = Math.max(maxAbsoluteError, delta);
      maxRelativeError = Math.min(Number.MAX_VALUE, Math.max(maxRelativeError, relative));
    } else if (a && b && typeof a === "object" && typeof b === "object") {
      if (Array.isArray(a) !== Array.isArray(b) || Object.keys(a).length !== Object.keys(b).length) mismatch("STRUCTURE");
      for (const key of Object.keys(a)) {
        if (!Object.hasOwn(b, key)) mismatch("STRUCTURE");
        equivalent((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]);
      }
    } else if (a !== b) mismatch();
  }
  try {
    compatible(reference, config);
    compatible(candidate, config);
    if (candidate.capabilityId !== reference.capabilityId || candidate.inputContract !== reference.inputContract ||
        candidate.outputContract !== reference.outputContract) throw new Halt("incompatible", "PERFORMANCE_CONTRACT_MISMATCH");
    const cases = config.inputs.map(input => ({ input, kind: "differential" as string, golden: undefined as unknown }));
    for (const pair of reference.golden ?? []) cases.push({ input: pair.input, golden: pair.output, kind: "golden" });
    for (const input of reference.boundaries ?? []) cases.push({ input, kind: "boundary", golden: undefined });
    if (reference.generateInput) for (let index = 0; index < 32; index++) {
      const seed = Math.imul(index + 1, 0x9e3779b9) >>> 0;
      cases.push({ input: reference.generateInput(seed), kind: "randomized", golden: undefined });
    }
    if (cases.length > 8192) throw new Halt("blocked", "PERFORMANCE_CASE_LIMIT");
    for (const { input, kind, golden } of cases) {
      const a = await observe(reference, input, guard);
      const b = await observe(candidate, input, guard);
      if (a.failed && b.failed) {
        if (a.code !== b.code || kind === "golden") mismatch("ERROR");
        checks.errors++;
      } else if (!a.failed && !b.failed) {
        const first = outputHash(a.value), second = outputHash(b.value);
        equivalent(a.value, b.value);
        if (kind === "differential") { referenceOutputs.push(first); outputs.push(second); }
        if (kind === "golden") { equivalent(golden, a.value); equivalent(golden, b.value); checks.golden++; }
        if (reference.property) {
          if (reference.property(input, b.value) !== true) mismatch("PROPERTY");
          checks.property++;
        }
      } else mismatch("ERROR");
      if (kind === "boundary") checks.boundary++;
      if (kind === "randomized") checks.randomized++;
      checks.differential++;
      const repeats = Math.max(1, Math.min(config.concurrency, 4));
      const again = await Promise.all(Array.from({ length: repeats }, () => observe(candidate, input, guard)));
      if (again.some(repeat => hash(repeat) !== hash(b))) mismatch("REPEATABILITY");
      checks.repeatability++;
      if (repeats > 1) checks.concurrent++;
    }
    if (!outputs.length) throw new Halt("failed", "PERFORMANCE_NO_VALID_OUTPUT");
    guard.check();
  } catch (e) { ({ status, error } = failure(e)); }
  finally { guard.close(); }
  return signed({ projectId: config.projectId, environmentRevision: config.environmentRevision,
    capabilityId: reference.capabilityId, createdAt, status, error, passed: status === "completed",
    workload: config.workload, workloadDigest: config.workloadDigest, inputDigest: config.inputDigest,
    referenceDigest: fingerprint(reference), candidateDigest: fingerprint(candidate), checks, maxAbsoluteError, maxRelativeError,
    absoluteTolerance: config.absoluteTolerance, relativeTolerance: config.relativeTolerance,
    outputDigest: hash(outputs), referenceOutputDigest: hash(referenceOutputs) });
}

// Exact binomial order-statistic bounds for each sample median. Allocate
// at most 1.25% to each tail of each run (Bonferroni joint coverage >=95%
// for independent observations). Bursty or very short runs stay inconclusive.
function medianRange(run: BenchmarkRun) {
  const sorted = sort(run.profile.samples.map(s => s.elapsedMs / s.calls));
  const n = sorted.length;
  let probability = Math.pow(0.5, n), cumulative = probability, rank = 0;
  for (let k = 1; k < n / 2; k++) {
    probability *= (n - k + 1) / k;
    if (cumulative + probability > 0.0125) break;
    cumulative += probability;
    rank = k;
  }
  return { median: percentile(sorted, 0.5), low: sorted[rank], high: sorted[n - 1 - rank] };
}
export function compareBenchmarks(baseline: BenchmarkRun, candidate: BenchmarkRun, options: {
  minimumImprovementPct?: number; verification?: BenchmarkVerification;
  /** Cost in ms per workload invocation, e.g. amortized deployment cost. */
  additionalCostMs?: number;
} = {}): BenchmarkComparison {
  if (!isBenchmarkRun(baseline) || !isBenchmarkRun(candidate)) throw new Error("PERFORMANCE_EVIDENCE_INVALID");
  const minimumImprovementPct = bounded(options.minimumImprovementPct ?? 5, 0, 100);
  const additionalCostMs = bounded(options.additionalCostMs ?? 0, 0, 1e9);
  const verified = options.verification;
  let improvementPct = 0, lowerBoundPct = 0, upperBoundPct = 0;
  const result = (outcome: BenchmarkOutcome, ...reasons: string[]): BenchmarkComparison => signed({
    outcome, improvementPct, lowerBoundPct, upperBoundPct, minimumImprovementPct, additionalCostMs, reasons,
    baselineDigest: baseline.digest, candidateDigest: candidate.digest, verificationDigest: verified?.digest,
  });
  for (const run of [baseline, candidate]) {
    if (run.status !== "completed") return result(run.status, run.error ?? "MEASUREMENT_INCOMPLETE");
  }
  const a = medianRange(baseline), b = medianRange(candidate);
  const delta = (before: number, after: number) => (1 - (after + additionalCostMs) / before) * 100;
  improvementPct = delta(a.median, b.median);
  lowerBoundPct = delta(a.low, b.high);
  upperBoundPct = delta(a.high, b.low);
  if (baseline.capabilityId !== candidate.capabilityId || baseline.projectId !== candidate.projectId ||
      baseline.workloadDigest !== candidate.workloadDigest || baseline.inputDigest !== candidate.inputDigest)
    return result("incompatible", "WORKLOAD_OR_ENVIRONMENT_MISMATCH");
  if (verified && (!authentic(verified) || verified.referenceDigest !== baseline.implementationDigest ||
      verified.candidateDigest !== candidate.implementationDigest || verified.workloadDigest !== candidate.workloadDigest))
    return result("incompatible", "VERIFICATION_SCOPE_MISMATCH");
  if (verified && (!verified.passed || verified.status !== "completed" ||
      verified.referenceOutputDigest !== baseline.outputDigest || verified.outputDigest !== candidate.outputDigest))
    return result("failed", "CORRECTNESS_NOT_VERIFIED");
  if (!verified && baseline.outputDigest !== candidate.outputDigest) return result("failed", "OUTPUT_MISMATCH");
  if (baseline.sampleCount < 7 || candidate.sampleCount < 7) return result("inconclusive", "INSUFFICIENT_SAMPLES");
  if (upperBoundPct < -minimumImprovementPct) return result("regression", "SUSTAINED_SLOWDOWN");
  if (baseline.scope === "micro") return result("inconclusive", "END_TO_END_EVIDENCE_REQUIRED");
  const reasons: string[] = [];
  const x = baseline.metrics, y = candidate.metrics;
  if (y.cpuMs > x.cpuMs * 1.25 + 32) reasons.push("CPU_COST_INCREASE");
  if (y.peakMemoryBytes - candidate.profile.baselineMemoryBytes >
      x.peakMemoryBytes - baseline.profile.baselineMemoryBytes + 16 * 1024 * 1024) reasons.push("MEMORY_COST_INCREASE");
  if (y.coldStartMs > x.coldStartMs * 2 + 10) reasons.push("COLD_START_INCREASE");
  if (y.p95Ms > x.p95Ms * 1.25 + 1) reasons.push("TAIL_LATENCY_INCREASE");
  if (reasons.length) return result("inconclusive", ...reasons);
  if (lowerBoundPct > minimumImprovementPct) {
    if (baseline.runId === candidate.runId || baseline.implementationDigest === candidate.implementationDigest)
      return result("inconclusive", "NO_DISTINCT_IMPLEMENTATION");
    if (!verified) return result("inconclusive", "INDEPENDENT_VERIFICATION_REQUIRED");
    return result("confirmed_improvement", "VERIFIED_END_TO_END_GAIN");
  }
  if (lowerBoundPct >= -minimumImprovementPct && upperBoundPct <= minimumImprovementPct)
    return result("no_significant_change", "WITHIN_MINIMUM_EFFECT");
  return result("inconclusive", "MEASUREMENT_VARIATION");
}
