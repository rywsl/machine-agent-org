import * as os from "node:os";
import { canonicalBytes, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";
import { bindPerformanceMachine, checkCompatibility } from "./performance-selection";
import type { BenchmarkImplementation } from "./performance-benchmark";
import type { PerformanceExtensionMachine } from "./performance-release";
import type {
  PerformanceBinding, PerformanceCompatibility, PerformanceHost, PerformanceMachine,
  PerformanceMachineCall, PerformanceMachineResult, PerformanceVariant,
} from "./performance-selection";
import { performanceRecordDigest } from "./performance-store";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";

export type PerformanceImplementation = BenchmarkImplementation & {
  revision: number;
  machineId: string;
  sourceRevision: string;
  inputs: (inputSize: number) => unknown[];
  compatibility: PerformanceCompatibility;
  resources: PerformanceVariant["resources"];
  scope: PerformanceVariant["scope"];
  native?: boolean;
  inputContract: string;
  outputContract: string;
  effectContract: "pure";
};

export interface PerformanceRuntimeHost {
  host: PerformanceHost;
  implementations: PerformanceImplementation[];
  machine: PerformanceMachine;
  extensionMachine?: PerformanceExtensionMachine;
  environmentRevision: string;
}

type Provider = () => PerformanceRuntimeHost;
const providers = new WeakMap<object, Map<string, Provider>>();
const hash = (value: unknown) => digestBytes(canonicalBytes(value));
const maxBytes = 1_048_576;
const system = os as typeof os & {
  cpus(): Array<{ model: string }>;
  release(): string;
  freemem(): number;
  totalmem(): number;
  loadavg(): number[];
};

function catalog(repo: ProfessorDevelopmentRepository, projectId: string) {
  if (!projectId || projectId.trim() !== projectId) throw new Error("PERFORMANCE_PROJECT_REQUIRED");
  const db = repo.stateDatabase();
  let projects = providers.get(db);
  if (!projects) providers.set(db, projects = new Map());
  return projects;
}

/** A provider belongs to exactly one host database and one project. A stale
 * disposer must not unregister a newer binding. */
export function registerPerformanceHost(repo: ProfessorDevelopmentRepository, projectId: string, provider: Provider): () => void {
  const projects = catalog(repo, projectId);
  const registration = () => provider();
  projects.set(projectId, registration);
  return () => { if (projects.get(projectId) === registration) projects.delete(projectId); };
}

export function performanceHost(repo: ProfessorDevelopmentRepository, projectId: string): PerformanceRuntimeHost {
  const projects = catalog(repo, projectId);
  let get = projects.get(projectId);
  if (!get) {
    get = localProvider(repo, projectId, () => projects.get(projectId) === get);
    projects.set(projectId, get);
  }
  return get();
}

function bytes(input: unknown): asserts input is number[] {
  if (!Array.isArray(input) || input.length > maxBytes) throw new Error("PERFORMANCE_INPUT_INVALID");
  for (let i = 0; i < input.length; i++) {
    const byte = input[i];
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new Error("PERFORMANCE_INPUT_INVALID");
  }
}

function reference(input: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  bytes(input);
  const counts = new Map<number, number>();
  for (const number of input) counts.set(number, (counts.get(number) ?? 0) + 1);
  return Array.from({ length: 256 }, (_, index) => counts.get(index) ?? 0);
}

function typed(input: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  bytes(input);
  const counts = new Uint32Array(256);
  for (const number of input) counts[number]++;
  return Array.from(counts);
}

function sample(length: number, seed: number) {
  if (!Number.isSafeInteger(length) || length < 0 || length > maxBytes) throw new Error("PERFORMANCE_INPUT_SIZE_INVALID");
  const input = new Array<number>(length);
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    input[i] = seed >>> 24;
  }
  return input;
}

function exactBins(input: number[], output: unknown) {
  if (!Array.isArray(output) || output.length !== 256) return false;
  const remaining = [...output];
  if (remaining.some(value => !Number.isSafeInteger(value) || value < 0)) return false;
  for (const value of input) if (--remaining[value] < 0) return false;
  return remaining.every(value => value === 0);
}

function implementations(projectId: string, machineId: string): PerformanceImplementation[] {
  const contract = {
    capabilityId: "mao.histogram", inputContract: "bytes.array/v1", outputContract: "histogram.256/v1", effectContract: "pure" as const,
  };
  return [reference, typed].map((execute, index) => {
    const name = index === 0 ? "reference" : "typed";
    const sourceDigest = hash([contract, bytes.toString(), execute.toString(), maxBytes]);
    return {
      ...contract, projectId, machineId, implementationId: "mao.histogram." + name, revision: 1,
      sourceRevision: sourceDigest, sourceDigest, artifactDigest: hash([sourceDigest, "bun", Bun.version]),
      compiler: "bun-" + Bun.version, scope: "general", compatibility: {},
      resources: { memoryBytes: 32 * 1024 * 1024, maxConcurrency: 1, timeoutMs: 5000 },
      execute, inputs: size => [sample(size, 0x7b13a42f)],
      generateInput: seed => sample((seed >>> 8) % 4097, seed),
      property: exactBins,
      golden: [
        { input: [], output: Array(256).fill(0) },
        { input: [0, 1, 255, 0], output: [2, 1, ...Array(253).fill(0), 1] },
        { input: Array.from({ length: 256 }, (_, i) => i), output: Array(256).fill(1) },
      ],
      boundaries: [[0], [255], Array(1024).fill(255), [-1], [256], [1.5], ["1"], null],
    };
  });
}

/** The bundled portable implementation is a local development/test Machine.
 * Production and extensions need an explicit host provider. Verified rows
 * are reloaded for each call, including after a revoke or project restore. */
function localProvider(repo: ProfessorDevelopmentRepository, projectId: string, current: () => boolean): Provider {
  const clock = new SystemClock();
  const cpus = system.cpus();
  const platform = { os: process.platform, arch: process.arch, release: system.release(), cpu: cpus[0]?.model ?? "unknown" };
  const hostId = "host." + hash([os.hostname(), platform]).slice(-32);
  const machineId = "machine.local.performance." + hash([projectId, hostId]).slice(-32);
  const registry = implementations(projectId, machineId);
  const artifactDigests = registry.map(item => item.artifactDigest);
  const environmentRevision = hash([hostId, platform, system.totalmem(), Bun.version, artifactDigests]);
  let generation = 0;
  let leaseToken = "";
  let leaseUntilMs = 0;
  let concurrency = 0;
  const now = () => clock.now().getTime();
  const binding = (): PerformanceBinding => ({
    machineId, generation, leaseToken, leaseUntilMs, artifactDigests: [...artifactDigests],
    authorized: current(), health: current() ? "healthy" : "revoked", available: current() && now() < leaseUntilMs,
  });
  const hardware = (): PerformanceHost => ({
    hostId, os: platform.os, arch: platform.arch, instructions: [], dependencies: ["bun@" + Bun.version],
    memoryBytes: system.freemem(), concurrency, load: Math.min(1, system.loadavg()[0] / Math.max(1, cpus.length)),
    bindings: [binding()],
  });

  async function execute(call: PerformanceMachineCall): Promise<PerformanceMachineResult> {
    const receiptId = "perf:" + hash([projectId, call.requestId, call.selectionDigest, call.inputDigest]);
    const refuse = (error: string): PerformanceMachineResult => ({ receiptId, status: "failed", effectState: "none", error });
    if (call.projectId !== projectId || !["development", "test"].includes(call.environment)) return refuse("PERFORMANCE_ENVIRONMENT_FORBIDDEN");
    if (!current() || generation !== call.generation || leaseToken !== call.leaseToken || now() >= leaseUntilMs) return refuse("PERFORMANCE_MACHINE_FENCED");
    const impl = registry.find(candidate => candidate.implementationId === call.implementationId && candidate.revision === call.revision);
    if (!impl || impl.artifactDigest !== call.artifactDigest || impl.sourceRevision !== call.sourceRevision ||
        impl.sourceDigest !== call.sourceDigest || impl.capabilityId !== call.capabilityId || machineId !== call.machineId) return refuse("PERFORMANCE_BINDING_STALE");
    try { bytes(call.input); } catch { return refuse("PERFORMANCE_INPUT_INVALID"); }
    const rows = await repo.list("performance_records", "project_id=? AND kind=?", [projectId, "variant"]);
    const row = rows.find(({ payload, status }) => (status === "verified" || status === "approved") &&
      payload.projectId === projectId && payload.kind === "variant" && payload.status === status &&
      payload.variant && hash(payload.variant) === call.variantDigest);
    const variant = row?.payload.variant as PerformanceVariant | undefined;
    if (!row || !variant || variant.approvalStatus !== row.status || variant.inputContract !== impl.inputContract ||
        variant.outputContract !== impl.outputContract || variant.effectContract !== impl.effectContract ||
        row.payload.digest !== performanceRecordDigest(row.payload)) return refuse("PERFORMANCE_BINDING_STALE");
    if (!current() || now() >= leaseUntilMs) return refuse("PERFORMANCE_MACHINE_FENCED");
    if (checkCompatibility(variant, hardware(), call.environment, now()).length) return refuse("PERFORMANCE_MACHINE_UNAVAILABLE");
    return bindPerformanceMachine([{
      variant, binding,
      execute: async (input, request) => {
        concurrency++;
        try {
          const output = await impl.execute(input, request.signal);
          if (!exactBins(input as number[], output)) return refuse("PERFORMANCE_OUTPUT_INVALID");
          return { receiptId, status: "completed", effectState: "none", output };
        } finally { concurrency--; }
      },
    }]).execute(call);
  }

  return () => {
    if (now() >= leaseUntilMs) {
      generation++;
      leaseToken = randomUuid();
      leaseUntilMs = now() + 120_000;
    }
    return { host: hardware(), implementations: implementations(projectId, machineId), machine: { execute }, environmentRevision };
  };
}
