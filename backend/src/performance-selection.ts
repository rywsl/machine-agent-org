import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { sensitiveKey } from "./portable-sanitizer";

export type PerformanceEnvironment = "development" | "test" | "production";
export type PerformanceContract = {
  capabilityId: string;
  inputContract: string;
  outputContract: string;
  effectContract: "pure" | "idempotent" | "external";
};
export type PerformanceCompatibility = {
  os?: string;
  arch?: string;
  instructions?: string[];
  gpu?: string;
  dependencies?: string[];
  abi?: string;
};
export type PerformanceVariant = PerformanceContract & {
  projectId: string;
  implementationId: string;
  revision: number;
  sourceRevision: string;
  sourceDigest: string;
  artifactDigest: string;
  machineId: string;
  scope: "general" | "environment" | "business";
  environment: PerformanceEnvironment;
  hostId?: string;
  compatibility: PerformanceCompatibility;
  resources: { memoryBytes: number; vramBytes?: number; maxConcurrency?: number; timeoutMs: number };
  benchmark: { evidenceDigest: string; startupMs: number; msPerUnit: number; cost?: number };
  correctnessDigest: string;
  approvalStatus: "draft" | "verified" | "approved" | "revoked";
  fallbackImplementationId?: string;
  rollbackTarget?: string;
  safeRetryDigest?: string;
};
export type PerformancePolicy = PerformanceContract & {
  revision: number;
  primaryImplementationId?: string;
  preferredImplementationId?: string;
  allowedImplementationIds?: string[];
  autoSwitch?: boolean;
  allowFallback?: boolean;
  minImprovement?: number;
  stableWindowMs?: number;
  switchCostMs?: number;
  costWeight?: number;
  maxCost?: number;
};
/** Trusted live capability projection. The lease token is for the Machine
 * adapter only and is never persisted in a decision or an attempt. */
export type PerformanceBinding = {
  machineId: string;
  generation: number;
  leaseToken: string;
  leaseUntilMs: number;
  authorized: boolean;
  health: "healthy" | "offline" | "unhealthy" | "revoked";
  available: boolean;
  artifactDigests: string[];
  latencyMs?: number;
  transferMsPerUnit?: number;
  reliability?: number;
  observedSlowdown?: number;
  target?: PerformanceHardware;
};
export type PerformanceHardware = {
  hostId: string;
  os: string;
  arch: string;
  instructions: string[];
  gpu?: string;
  dependencies: string[];
  abi?: string;
  memoryBytes: number;
  vramBytes?: number;
  load: number;
  concurrency: number;
};
export type PerformanceHost = PerformanceHardware & { bindings: PerformanceBinding[] };
export type PerformanceSelectionInput = {
  requestId: string;
  projectId: string;
  capabilityId: string;
  environment: PerformanceEnvironment;
  variants: PerformanceVariant[];
  policy: PerformancePolicy;
  host: PerformanceHost;
  inputSize: number;
  nowMs: number;
  previous?: PerformanceSelectionReceipt;
  /** Host-set development/test experiment. Never enables a production promotion. */
  experimental?: boolean;
  disqualified?: { implementationId: string; revision: number; reason: "publication_stale" | "binding_stale" | "unverified" }[];
};
export type PerformanceDecision = {
  implementationId: string;
  revision: number;
  machineId: string;
  reasons: string[];
  score?: number;
  estimatedMs?: number;
  estimatedCost?: number;
};
export type PerformanceSelectionReceipt = Pick<PerformanceSelectionInput, "requestId" | "projectId" | "capabilityId" | "environment" | "inputSize"> & {
  status: "selected" | "blocked";
  qualification?: "verified_experiment" | "approved";
  implementationId?: string;
  revision?: number;
  machineId?: string;
  artifactDigest?: string;
  sourceDigest?: string;
  variantDigest?: string;
  previousDigest?: string;
  excluded?: string[];
  generation?: number;
  hostId: string;
  hostDigest: string;
  policyRevision: number;
  policyDigest: string;
  variantsDigest: string;
  reason: string;
  decisions: PerformanceDecision[];
  selectedAtMs: number;
  stableSinceMs: number;
  digest: string;
};
export type PerformanceMachineCall = {
  requestId: string;
  projectId: string;
  environment: PerformanceEnvironment;
  capabilityId: string;
  implementationId: string;
  revision: number;
  machineId: string;
  generation: number;
  leaseToken: string;
  selectionDigest: string;
  variantDigest: string;
  nowMs: number;
  sourceDigest: string;
  sourceRevision: string;
  artifactDigest: string;
  inputDigest: string;
  input: unknown;
  signal: AbortSignal;
  priorReceiptId?: string;
};
export type PerformanceMachineResult = {
  receiptId: string;
  status: "completed" | "failed" | "unknown" | "needs_reconcile" | "cancelled";
  effectState: "none" | "applied" | "unknown";
  output?: unknown;
  error?: string;
};
export type PerformanceAttempt = Omit<PerformanceMachineResult, "output"> & {
  selection: PerformanceSelectionReceipt;
  outputDigest?: string;
  reconcileReceiptId?: string;
};
export type PerformanceMachine = {
  execute(call: PerformanceMachineCall): Promise<PerformanceMachineResult>;
  reconcile?(call: PerformanceMachineCall): Promise<PerformanceMachineResult>;
  record?(event: PerformanceSelectionReceipt | PerformanceAttempt): Promise<void>;
};
export type PerformanceExecution = {
  status: PerformanceMachineResult["status"] | "blocked";
  selection: PerformanceSelectionReceipt;
  attempts: PerformanceAttempt[];
  inputDigest: string;
  output?: unknown;
  error?: string;
  digest: string;
};

type ExecutionRequest = PerformanceSelectionInput & { input: unknown; signal?: AbortSignal };
const digest = (value: unknown) => digestBytes(canonicalBytes(value));
const isDigest = (v: unknown) => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_.:@/+~-]{1,256}$/.test(v)
  && !/^(?:vault:|https?:|gh[pousr]_|glpat-|sk-)/i.test(v);
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1024 && v.every(id);
const nonnegative = (v: number) => Number.isFinite(v) && v >= 0;
const integer = (v: number, minimum = 0) => Number.isSafeInteger(v) && v >= minimum;
const fraction = (v: number) => nonnegative(v) && v <= 1;
const environment = (value: unknown) => value === "development" || value === "test" || value === "production";
const contract = (c: PerformanceContract) => id(c.capabilityId) && id(c.inputContract) && id(c.outputContract)
  && ["pure", "idempotent", "external"].includes(c.effectContract);
const optionalId = (v: unknown) => v === undefined || id(v);
const optionalIds = (v: unknown) => v === undefined || ids(v);
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function signed<T extends object>(body: T): T & { digest: string } { return { ...body, digest: digest(body) }; }
function intact({ digest: expected, ...body }: { digest: string }) { return digest(body) === expected; }

export function validateVariant(v: PerformanceVariant): PerformanceVariant {
  const c = v?.compatibility, r = v?.resources, b = v?.benchmark;
  if (!v || !contract(v) || !id(v.projectId) || !id(v.implementationId) || !integer(v.revision, 1)
    || !id(v.sourceRevision) || !isDigest(v.sourceDigest) || !isDigest(v.artifactDigest) || !id(v.machineId)
    || !["general", "environment", "business"].includes(v.scope) || !environment(v.environment)
    || !optionalId(v.hostId) || v.scope === "environment" && !v.hostId
    || !c || typeof c !== "object" || Array.isArray(c) || !optionalId(c.os) || !optionalId(c.arch)
    || !optionalIds(c.instructions) || !optionalId(c.gpu) || !optionalIds(c.dependencies) || !optionalId(c.abi)
    || !r || !integer(r.memoryBytes) || !integer(r.vramBytes ?? 0) || !integer(r.maxConcurrency ?? 1, 1)
    || !integer(r.timeoutMs, 1) || r.timeoutMs > 2_147_483_647
    || !b || !isDigest(b.evidenceDigest) || !nonnegative(b.startupMs) || !nonnegative(b.msPerUnit)
    || !nonnegative(b.cost ?? 0) || !isDigest(v.correctnessDigest)
    || !["draft", "verified", "approved", "revoked"].includes(v.approvalStatus)
    || !optionalId(v.fallbackImplementationId) || v.fallbackImplementationId === v.implementationId
    || !optionalId(v.rollbackTarget) || v.safeRetryDigest !== undefined && !isDigest(v.safeRetryDigest)) {
    throw new Error("PERFORMANCE_VARIANT_INVALID");
  }
  return v;
}

export function validatePolicy(p: PerformancePolicy): PerformancePolicy {
  if (!p || !contract(p) || !integer(p.revision, 1) || !optionalId(p.primaryImplementationId)
    || !optionalId(p.preferredImplementationId) || !optionalIds(p.allowedImplementationIds)
    || typeof (p.autoSwitch ?? true) !== "boolean" || typeof (p.allowFallback ?? true) !== "boolean"
    || p.autoSwitch === false && !p.primaryImplementationId || !fraction(p.minImprovement ?? 0)
    || !integer(p.stableWindowMs ?? 0) || !nonnegative(p.switchCostMs ?? 0)
    || !nonnegative(p.costWeight ?? 0) || !nonnegative(p.maxCost ?? 0)) {
    throw new Error("PERFORMANCE_POLICY_INVALID");
  }
  return p;
}

function validHardware(h: PerformanceHardware): boolean {
  return !!h && id(h.hostId) && id(h.os) && id(h.arch) && ids(h.instructions) && ids(h.dependencies) && optionalId(h.abi)
    && optionalId(h.gpu) && integer(h.memoryBytes) && integer(h.vramBytes ?? 0) && fraction(h.load) && integer(h.concurrency);
}

function validateHost(host: PerformanceHost) {
  if (!validHardware(host) || !Array.isArray(host.bindings) ||
      host.bindings.some(m => !m || !id(m.machineId) || typeof m.authorized !== "boolean"
        || typeof m.available !== "boolean" || !["healthy", "unhealthy", "offline", "revoked"].includes(m.health)
        || !integer(m.generation, 1) || !integer(m.leaseUntilMs) || typeof m.leaseToken !== "string"
        || !Array.isArray(m.artifactDigests) || !m.artifactDigests.every(isDigest)
        || !nonnegative(m.latencyMs ?? 0) || !nonnegative(m.transferMsPerUnit ?? 0) || !fraction(m.reliability ?? 1)
        || !nonnegative(m.observedSlowdown ?? 1) || m.target !== undefined && !validHardware(m.target))
      || new Set(host.bindings.map(m => m.machineId)).size !== host.bindings.length) {
    throw new Error("PERFORMANCE_HOST_INVALID");
  }
}

/** Replay uses the observed capability projection, never a live lease secret. */
export function publicPerformanceHost(host: PerformanceHost): PerformanceHost {
  validateHost(host);
  const hardware = (h: PerformanceHardware): PerformanceHardware => ({
    hostId: h.hostId, os: h.os, arch: h.arch, memoryBytes: h.memoryBytes, load: h.load, concurrency: h.concurrency,
    dependencies: [...h.dependencies].sort(), instructions: [...h.instructions].sort(),
    ...(h.gpu && { gpu: h.gpu }), ...(h.abi && { abi: h.abi }), ...(h.vramBytes !== undefined && { vramBytes: h.vramBytes }),
  });
  const bindings = host.bindings.map(m => ({
    machineId: m.machineId, generation: m.generation, leaseToken: m.leaseToken.trim() ? "[redacted]" : "",
    leaseUntilMs: m.leaseUntilMs, authorized: m.authorized, available: m.available, health: m.health,
    artifactDigests: [...m.artifactDigests].sort(), latencyMs: m.latencyMs ?? 0, transferMsPerUnit: m.transferMsPerUnit ?? 0,
    reliability: m.reliability ?? 1, observedSlowdown: m.observedSlowdown ?? 1, ...(m.target && { target: hardware(m.target) }),
  })).sort((a, b) => compareId(a.machineId, b.machineId));
  return { ...hardware(host), bindings };
}

type CompatibilityTarget = Pick<PerformanceVariant, "environment" | "hostId" | "machineId" | "compatibility" | "resources" | "artifactDigest">;
function incompatibilities(v: CompatibilityTarget, host: PerformanceHost, env: PerformanceEnvironment, now: number) {
  const failures: string[] = [];
  const m = host.bindings.find(row => row.machineId === v.machineId);
  const h = m?.target ?? host;
  const c = v.compatibility;
  if (v.environment !== env) failures.push("environment_mismatch");
  if (v.hostId && v.hostId !== h.hostId) failures.push("host_mismatch");
  if (c.os && c.os !== h.os) failures.push("os_mismatch");
  if (c.arch && c.arch !== h.arch) failures.push("architecture_mismatch");
  if (c.instructions?.some(value => !h.instructions.includes(value))) failures.push("instruction_missing");
  if (c.gpu && c.gpu !== h.gpu) failures.push("gpu_unavailable");
  if (c.dependencies?.some(value => !h.dependencies.includes(value))) failures.push("dependency_missing");
  if (c.abi && c.abi !== h.abi) failures.push("abi_mismatch");
  if (v.resources.memoryBytes > h.memoryBytes) failures.push("memory_insufficient");
  if ((v.resources.vramBytes ?? 0) > (h.vramBytes ?? 0)) failures.push("vram_insufficient");
  if (h.load >= 1 || h.concurrency >= (v.resources.maxConcurrency ?? Infinity)) failures.push("resource_saturated");
  if (!m) failures.push("machine_unbound");
  else {
    if (!m.authorized) failures.push("machine_forbidden");
    if (!m.available) failures.push("implementation_unavailable");
    if (m.health !== "healthy") failures.push("machine_" + m.health);
    if (!m.artifactDigests.includes(v.artifactDigest)) failures.push("artifact_not_loaded");
    if (!m.leaseToken.trim() || m.leaseUntilMs <= now) failures.push("lease_expired");
    if (m.reliability === 0 || m.observedSlowdown === 0) failures.push("invalid_performance");
  }
  return failures;
}

/** Approval and QA are separate from hardware eligibility. A candidate may
 * be compatible before publication, but selection still demands approval. */
export function checkCompatibility(variant: PerformanceVariant, host: PerformanceHost, env: PerformanceEnvironment, nowMs: number): string[] {
  validateVariant(variant);
  return checkRuntimeCompatibility(variant, host, env, nowMs);
}

/** Inventory can report unverified targets without inventing benchmark facts. */
export function checkRuntimeCompatibility(variant: CompatibilityTarget, host: PerformanceHost, env: PerformanceEnvironment, nowMs: number): string[] {
  validateHost(host);
  if (!environment(env) || !integer(nowMs)) throw new Error("PERFORMANCE_CONTEXT_INVALID");
  return incompatibilities(variant, host, env, nowMs);
}

function decision(v: PerformanceVariant, request: PerformanceSelectionInput, excluded: Set<string>): PerformanceDecision {
  const { host, policy, inputSize } = request;
  const { machineId, implementationId, revision } = v;
  const reasons = incompatibilities(v, host, request.environment, request.nowMs);
  const rejection = request.disqualified?.find(row => row.implementationId === implementationId && row.revision === revision);
  if (rejection) reasons.push(rejection.reason);
  if (v.projectId !== request.projectId) reasons.push("project_mismatch");
  if (v.capabilityId !== request.capabilityId || v.inputContract !== policy.inputContract
    || v.outputContract !== policy.outputContract || v.effectContract !== policy.effectContract) reasons.push("contract_mismatch");
  if (v.approvalStatus !== "approved" && !(request.experimental && request.environment !== "production" && v.approvalStatus === "verified")) {
    reasons.push(v.approvalStatus === "revoked" ? "implementation_revoked" : "not_approved");
  }
  if (policy.allowedImplementationIds && !policy.allowedImplementationIds.includes(implementationId)) reasons.push("policy_denied");
  if (excluded.has(implementationId)) reasons.push("previous_attempt_failed");
  const base = { implementationId, revision, machineId, reasons };
  if (reasons.length) return base;
  const binding = host.bindings.find(b => b.machineId === machineId)!;
  const target = binding.target ?? host;
  // Coefficients come from end-to-end measurements. Queue pressure only
  // affects compute time. Transport, cold start and cost remain independent.
  const compute = v.benchmark.msPerUnit * inputSize * (binding.observedSlowdown ?? 1) / (1 - target.load);
  const estimatedMs = v.benchmark.startupMs + compute + (binding.latencyMs ?? 0) + inputSize * (binding.transferMsPerUnit ?? 0);
  const estimatedCost = v.benchmark.cost ?? 0;
  const score = estimatedMs / (binding.reliability ?? 1) + (policy.costWeight ?? 0) * estimatedCost;
  if (!Number.isFinite(score)) return { ...base, reasons: ["estimate_out_of_range"] };
  if (estimatedCost > (policy.maxCost ?? Infinity)) reasons.push("cost_budget_exceeded");
  if (estimatedMs > v.resources.timeoutMs) reasons.push("timeout_budget_exceeded");
  return { ...base, estimatedMs, estimatedCost, score };
}

function choose(request: PerformanceSelectionInput, excluded: Set<string>, fallback?: string): PerformanceSelectionReceipt {
  const { requestId, projectId, capabilityId, environment: env, inputSize, nowMs, host, policy, previous } = request;
  validatePolicy(policy);
  if (!id(requestId) || !id(projectId) || capabilityId !== policy.capabilityId || !environment(env)
    || !integer(inputSize) || !integer(nowMs) || !Array.isArray(request.variants)) throw new Error("PERFORMANCE_CONTEXT_INVALID");
  const hostDigest = digest(publicPerformanceHost(host));
  const policyDigest = digest(policy);
  const variants = request.variants.map(validateVariant)
    .sort((a, b) => compareId(a.implementationId, b.implementationId) || b.revision - a.revision);
  if (variants.some((v, i) => i > 0 && variants[i-1]!.implementationId === v.implementationId && variants[i-1]!.revision === v.revision)) {
    throw new Error("PERFORMANCE_REVISION_CONFLICT");
  }
  if (previous && (!intact(previous) || previous.projectId !== projectId || previous.capabilityId !== capabilityId
    || previous.environment !== env || previous.selectedAtMs > nowMs || previous.stableSinceMs > previous.selectedAtMs)) {
    throw new Error("PERFORMANCE_SELECTION_STALE");
  }
  const decisions = variants.map(v => decision(v, request, excluded));
  const candidates = decisions.filter(d => d.reasons.length === 0)
    .sort((a, b) => a.score! - b.score! || compareId(a.implementationId, b.implementationId) || b.revision - a.revision);
  const base = { requestId, projectId, capabilityId, environment: env, inputSize, hostId: host.hostId, hostDigest,
    policyRevision: policy.revision, policyDigest, variantsDigest: digest(variants), decisions, selectedAtMs: nowMs,
    ...(previous && { previousDigest: previous.digest }), ...(excluded.size > 0 && { excluded: [...excluded] }) };
  const primary = candidates.find(d => d.implementationId === policy.primaryImplementationId);
  const preferred = candidates.find(d => d.implementationId === policy.preferredImplementationId);
  const explicitFallback = candidates.find(d => d.implementationId === fallback);
  const prior = previous?.status === "selected" && previous.hostId === host.hostId && previous.hostDigest === hostDigest
    && previous.policyDigest === policyDigest
    ? candidates.find(d => d.implementationId === previous.implementationId && d.revision === previous.revision
      && d.machineId === previous.machineId && previous.variantDigest === digest(variants[decisions.indexOf(d)])) : undefined;
  const unavailable = !!policy.primaryImplementationId && !primary;
  const preferredUnavailable = !!policy.preferredImplementationId && !preferred;
  let winner = policy.autoSwitch === false ? primary : preferred ?? candidates[0];
  let reason = policy.autoSwitch === false ? "policy_pinned" : preferred ? "user_preference" : "lowest_score";
  if (excluded.size || unavailable || preferredUnavailable || previous?.status === "selected" && previous.hostId === host.hostId && !prior
      && previous.policyDigest === policyDigest) {
    reason = excluded.size ? "fallback_after_failure" : "fallback_unavailable";
    winner = policy.allowFallback === false ? undefined : explicitFallback ?? winner ?? candidates[0];
  } else if (winner && prior && prior !== winner && !preferred && policy.autoSwitch !== false) {
    if (nowMs - previous!.stableSinceMs < (policy.stableWindowMs ?? 5_000)) {
      winner = prior;
      reason = "stable_window";
    } else if (winner.score! + (policy.switchCostMs ?? 0) >= prior.score! * (1 - (policy.minImprovement ?? 0.05))) {
      winner = prior;
      reason = "switch_cost_or_hysteresis";
    }
  }
  if (!winner) return signed({ ...base, status: "blocked" as const, stableSinceMs: nowMs,
    reason: candidates.length ? "fallback_forbidden" : "no_eligible_implementation" });
  const variant = variants[decisions.indexOf(winner)]!;
  const binding = host.bindings.find(row => row.machineId === variant.machineId)!;
  return signed({ ...base, status: "selected" as const, reason, implementationId: variant.implementationId,
    qualification: variant.approvalStatus === "verified" ? "verified_experiment" as const : "approved" as const,
    revision: variant.revision, machineId: variant.machineId, generation: binding.generation,
    artifactDigest: variant.artifactDigest, sourceDigest: variant.sourceDigest, variantDigest: digest(variant),
    stableSinceMs: winner === prior ? previous!.stableSinceMs : nowMs });
}

export function selectImplementation(request: PerformanceSelectionInput): PerformanceSelectionReceipt {
  return choose(request, new Set());
}

export type PerformanceOperation = {
  variant: PerformanceVariant;
  binding: () => PerformanceBinding;
  execute(input: unknown, call: PerformanceMachineCall): PerformanceMachineResult | Promise<PerformanceMachineResult>;
  reconcile?(call: PerformanceMachineCall): PerformanceMachineResult | Promise<PerformanceMachineResult>;
  acceptsInput?(input: unknown): boolean;
  acceptsOutput?(output: unknown): boolean;
};

function localReceipt(call: PerformanceMachineCall, error: string, status: PerformanceMachineResult["status"]): PerformanceMachineResult {
  return { receiptId: "perf:" + digest([call.selectionDigest, call.inputDigest, error]), status, error,
    effectState: status === "unknown" || status === "needs_reconcile" ? "unknown" : "none" };
}

/** The registry contains host-bound Machine operations only. It neither
 * imports artifacts nor interprets a command, class name, URI or source path. */
export function bindPerformanceMachine(operations: PerformanceOperation[]): PerformanceMachine {
  const registry = new Map<string, PerformanceOperation>();
  for (const operation of operations) {
    const variant = validateVariant(operation.variant);
    const key = digest(variant);
    if (registry.has(key)) throw new Error("PERFORMANCE_BINDING_CONFLICT");
    registry.set(key, operation);
  }
  async function invoke(call: PerformanceMachineCall, query: boolean) {
    const op = registry.get(call.variantDigest);
    const v = op?.variant;
    const blocked = (error: string) => localReceipt(call, error, query ? "needs_reconcile" : "failed");
    if (!op || !v || !(v.approvalStatus === "approved" || v.environment !== "production" && v.approvalStatus === "verified") ||
      digest(v) !== call.variantDigest ||
      v.projectId !== call.projectId || v.environment !== call.environment || v.capabilityId !== call.capabilityId ||
      v.implementationId !== call.implementationId || v.revision !== call.revision || v.artifactDigest !== call.artifactDigest ||
      v.machineId !== call.machineId || v.sourceRevision !== call.sourceRevision || v.sourceDigest !== call.sourceDigest ||
      digest(call.input) !== call.inputDigest) return blocked("PERFORMANCE_BINDING_STALE");
    const live = op.binding();
    if (live.machineId !== call.machineId || !live.authorized || live.generation !== call.generation ||
      !live.leaseToken || live.leaseToken !== call.leaseToken || live.leaseUntilMs <= call.nowMs || live.health === "revoked") {
      return blocked("PERFORMANCE_MACHINE_FENCED");
    }
    if (call.signal.aborted) return blocked("PERFORMANCE_CANCELLED");
    if (query) return op.reconcile && call.priorReceiptId ? op.reconcile(call) : blocked("PERFORMANCE_RECONCILE_REQUIRED");
    if (live.health !== "healthy" || !live.available || !live.artifactDigests.includes(v.artifactDigest)) {
      return blocked("PERFORMANCE_MACHINE_UNAVAILABLE");
    }
    if (op.acceptsInput && !op.acceptsInput(call.input)) return blocked("PERFORMANCE_INPUT_INVALID");
    const result = await op.execute(call.input, call);
    const after = op.binding();
    if (after.machineId !== call.machineId || !after.authorized || after.generation !== call.generation
      || after.leaseToken !== call.leaseToken || after.leaseUntilMs <= call.nowMs || after.health === "revoked") {
      return localReceipt(call, "PERFORMANCE_MACHINE_FENCED", "needs_reconcile");
    }
    if (result.status === "completed" && op.acceptsOutput && !op.acceptsOutput(result.output)) {
      return { ...result, status: "failed" as const, error: "PERFORMANCE_OUTPUT_INVALID" };
    }
    return result;
  }
  return { execute: call => invoke(call, false), reconcile: call => invoke(call, true) };
}

function unsafe(value: unknown, token: string): boolean {
  if (typeof value === "string") return value.includes(token) || /(?:vault|secret):\/\/|\bBearer\s+|-----BEGIN .*PRIVATE KEY-----/i.test(value);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => sensitiveKey(key) || /^(?:leaseToken|credentialRef|privateKey)$/i.test(key)
    || unsafe(item, token));
}

function validateResult(call: PerformanceMachineCall, raw: PerformanceMachineResult, effect: PerformanceContract["effectContract"]) {
  if (!raw || !id(raw.receiptId) || raw.receiptId === call.leaseToken ||
    !["completed", "failed", "unknown", "needs_reconcile", "cancelled"].includes(raw.status)
    || !["none", "applied", "unknown"].includes(raw.effectState)) {
    return localReceipt(call, "PERFORMANCE_RECEIPT_INVALID", "needs_reconcile");
  }
  const { receiptId, effectState } = raw;
  const error = raw.error && /^[A-Z][A-Z0-9_]{1,127}$/.test(raw.error) && raw.error !== call.leaseToken
    ? raw.error : "PERFORMANCE_MACHINE_FAILED";
  if (effectState === "unknown" || raw.status === "unknown" || raw.status === "needs_reconcile"
    || effectState === "applied" && (raw.status !== "completed" || effect === "pure")) {
    return { receiptId, status: raw.status === "unknown" ? "unknown" : "needs_reconcile", effectState: "unknown",
      error: raw.error ? error : "PERFORMANCE_RECONCILE_REQUIRED" } satisfies PerformanceMachineResult;
  }
  if (raw.status !== "completed") return { receiptId, effectState, status: raw.status, error };
  let outputValid = false;
  try { outputValid = canonicalBytes(raw.output).length <= 8_388_608 && !unsafe(raw.output, call.leaseToken); }
  catch { /* A malformed output cannot serve as evidence of success. */ }
  if (!outputValid || raw.error !== undefined) {
    return { receiptId, effectState, status: effectState === "none" ? "failed" : "needs_reconcile",
      error: "PERFORMANCE_OUTPUT_INVALID" } satisfies PerformanceMachineResult;
  }
  return { receiptId, status: raw.status, effectState, output: raw.output };
}

async function invokeMachine(request: ExecutionRequest, machine: PerformanceMachine, selection: PerformanceSelectionReceipt,
  variant: PerformanceVariant, binding: PerformanceBinding, inputDigest: string, priorReceiptId?: string): Promise<PerformanceMachineResult> {
  const controller = new AbortController();
  const call: PerformanceMachineCall = {
    requestId: request.requestId, projectId: request.projectId, environment: request.environment,
    capabilityId: request.capabilityId, implementationId: variant.implementationId, revision: variant.revision,
    sourceDigest: variant.sourceDigest, sourceRevision: variant.sourceRevision, artifactDigest: variant.artifactDigest,
    selectionDigest: selection.digest, variantDigest: selection.variantDigest!, inputDigest, nowMs: request.nowMs,
    machineId: binding.machineId, generation: binding.generation, leaseToken: binding.leaseToken,
    signal: controller.signal, input: structuredClone(request.input), ...(priorReceiptId && { priorReceiptId }),
  };
  const readOnly = !priorReceiptId && variant.effectContract === "pure";
  const cancelled = () => controller.abort("PERFORMANCE_CANCELLED");
  if (request.signal?.aborted) return localReceipt(call, "PERFORMANCE_CANCELLED", priorReceiptId ? "needs_reconcile" : "cancelled");
  if (binding.leaseToken === "[redacted]" || !binding.authorized || binding.generation !== selection.generation ||
    binding.leaseUntilMs <= request.nowMs) return localReceipt(call, "PERFORMANCE_MACHINE_FENCED", priorReceiptId ? "needs_reconcile" : "failed");
  const timeout = Math.min(variant.resources.timeoutMs, binding.leaseUntilMs - request.nowMs);
  const started = performance.now();
  const timer = setTimeout(() => controller.abort("PERFORMANCE_TIMEOUT"), timeout);
  request.signal?.addEventListener("abort", cancelled, { once: true });
  const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
  try {
    const response = priorReceiptId ? machine.reconcile?.(call) : machine.execute(call);
    if (!response) return localReceipt(call, "PERFORMANCE_RECONCILE_REQUIRED", "needs_reconcile");
    const raw = await Promise.race([response, stopped]);
    if (performance.now() - started >= timeout) throw "PERFORMANCE_TIMEOUT";
    controller.signal.throwIfAborted();
    return validateResult(call, raw, variant.effectContract);
  } catch (error) {
    const supplied = error instanceof Error ? (error as Error & { code?: unknown }).code ?? error.message : error;
    const mapped = typeof supplied === "string" && /^[A-Z][A-Z0-9_]{1,127}$/.test(supplied) ? supplied : "PERFORMANCE_MACHINE_EXCEPTION";
    const reason = controller.signal.aborted ? String(controller.signal.reason) :
      error === "PERFORMANCE_TIMEOUT" ? error : mapped;
    return localReceipt(call, reason, !readOnly ? "unknown" : reason === "PERFORMANCE_CANCELLED" ? "cancelled" : "failed");
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", cancelled);
  }
}

function attemptResult(selection: PerformanceSelectionReceipt, result: PerformanceMachineResult): PerformanceAttempt {
  const { output, ...metadata } = result;
  return { selection, ...metadata, ...(output !== undefined && { outputDigest: digest(output) }) };
}

function outcome(inputDigest: string, selection: PerformanceSelectionReceipt, attempts: PerformanceAttempt[],
  result: Pick<PerformanceExecution, "status" | "error" | "output">): PerformanceExecution {
  return signed({ inputDigest, selection, attempts, status: result.status, ...(result.error && { error: result.error }),
    ...(result.output !== undefined && { output: result.output }) });
}

function snapshot(request: ExecutionRequest): ExecutionRequest {
  const { signal, ...data } = request;
  return { ...structuredClone(data), signal };
}

/** Record the pinned revision before the effect. A Machine may reject a stale
 * binding but cannot substitute another artifact in the same attempt. */
export async function executeImplementation(input: ExecutionRequest, machine: PerformanceMachine): Promise<PerformanceExecution> {
  const request = snapshot(input);
  const inputDigest = digest(request.input);
  const attempts: PerformanceAttempt[] = [];
  const excluded = new Set<string>();
  let selection = selectImplementation(request);
  while (selection.status === "selected") {
    await machine.record?.(structuredClone(selection));
    const variant = request.variants.find(v => v.implementationId === selection.implementationId && v.revision === selection.revision)!;
    const binding = request.host.bindings.find(m => m.machineId === variant.machineId)!;
    const result = await invokeMachine(request, machine, selection, variant, binding, inputDigest);
    const attempt = attemptResult(selection, result);
    attempts.push(attempt);
    await machine.record?.(structuredClone(attempt));
    if (result.error === "PERFORMANCE_MACHINE_FENCED") return outcome(inputDigest, selection, attempts, result);
    if (result.status !== "failed" || result.effectState !== "none" || request.policy.allowFallback === false ||
      request.signal?.aborted || variant.effectContract === "external" ||
      variant.effectContract === "idempotent" && !variant.safeRetryDigest ||
      /^PERFORMANCE_(?:CANCELLED|TIMEOUT|INPUT_)/.test(result.error ?? "")) return outcome(inputDigest, selection, attempts, result);
    excluded.add(variant.implementationId);
    if (variant.effectContract === "idempotent") {
      // Both sides must be covered by the same approved retry protocol.
      for (const v of request.variants) if (v.safeRetryDigest !== variant.safeRetryDigest) excluded.add(v.implementationId);
    }
    const next = choose({ ...request, previous: selection }, excluded, variant.fallbackImplementationId);
    if (next.status === "blocked") {
      return outcome(inputDigest, next, attempts, { status: "blocked", error: "PERFORMANCE_NO_ELIGIBLE_FALLBACK" });
    }
    selection = next;
  }
  await machine.record?.(structuredClone(selection));
  return outcome(inputDigest, selection, attempts, { status: "blocked", error: "PERFORMANCE_NO_ELIGIBLE_IMPLEMENTATION" });
}

/** Reconciliation can inspect the original Machine receipt only. It cannot
 * invoke execute, reselect a variant, change the request or replay a write. */
export async function reconcileImplementation(input: ExecutionRequest, prior: PerformanceExecution,
  machine: PerformanceMachine): Promise<PerformanceExecution> {
  const request = snapshot(input);
  const { selection, inputDigest, attempts } = prior;
  if (!intact(prior) || !intact(selection) || request.requestId !== selection.requestId ||
    request.projectId !== selection.projectId || request.capabilityId !== selection.capabilityId ||
    request.environment !== selection.environment || digest(request.input) !== inputDigest || request.inputSize !== selection.inputSize) {
    throw new Error("PERFORMANCE_RECONCILE_CONFLICT");
  }
  if (prior.status !== "unknown" && prior.status !== "needs_reconcile") return prior;
  const original = attempts.at(-1);
  if (!original || original.selection.digest !== selection.digest || !integer(request.nowMs) || request.nowMs < selection.selectedAtMs) {
    throw new Error("PERFORMANCE_RECONCILE_CONFLICT");
  }
  validateHost(request.host);
  const variant = request.variants.find(v => digest(v) === selection.variantDigest);
  const binding = request.host.bindings.find(b => b.machineId === selection.machineId);
  if (!variant || !binding || !machine.reconcile || !binding.authorized || binding.health !== "healthy"
      || binding.generation !== selection.generation || binding.leaseUntilMs <= request.nowMs || !binding.leaseToken) {
    return outcome(inputDigest, selection, attempts, { status: "needs_reconcile", error: "PERFORMANCE_RECONCILE_REQUIRED" });
  }
  const result = await invokeMachine(request, machine, selection, variant, binding, inputDigest, original.receiptId);
  const reconciled = { ...attemptResult(selection, result), receiptId: original.receiptId, reconcileReceiptId: result.receiptId };
  await machine.record?.(structuredClone(reconciled));
  return outcome(inputDigest, selection, [...attempts, reconciled], result);
}
