import { canonicalBytes, digestBytes } from "./legacy/foundation";
import type { ProfessorDevelopmentRepository } from "./professor-development-store";
import type { PerformanceImplementation, PerformanceRuntimeHost } from "./performance-host";
import { performanceRecordDigest } from "./performance-store";
import {
  checkRuntimeCompatibility, executeImplementation, reconcileImplementation, selectImplementation, validatePolicy, validateVariant,
  type PerformanceEnvironment, type PerformanceExecution, type PerformancePolicy, type PerformanceSelectionInput,
  type PerformanceSelectionReceipt, type PerformanceVariant,
} from "./performance-selection";

type Data = Record<string, unknown>;
const hash = (value: unknown) => digestBytes(canonicalBytes(value));
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value || value.length > 256) {
    throw new Error("PERFORMANCE_CONTEXT_INVALID");
  }
  return value;
}

async function rows(repo: ProfessorDevelopmentRepository, projectId: string, kind: string) {
  const records = await repo.list("performance_records", "project_id=? AND kind=?", [projectId, kind]);
  return records.map(row => {
    const record = row.payload;
    if (record.id !== row.id || record.projectId !== projectId || record.kind !== kind || record.revision !== row.revision
      || record.status !== row.status || record.digest !== performanceRecordDigest(record)) {
      throw new Error("PERFORMANCE_RECORD_INTEGRITY");
    }
    return record;
  });
}

function matches(v: PerformanceVariant, impl: PerformanceImplementation) {
  return v.implementationId === impl.implementationId && v.revision === impl.revision && v.machineId === impl.machineId &&
    v.capabilityId === impl.capabilityId && v.sourceDigest === impl.sourceDigest && v.sourceRevision === impl.sourceRevision &&
    v.artifactDigest === impl.artifactDigest && v.scope === impl.scope && v.inputContract === impl.inputContract &&
    v.outputContract === impl.outputContract && v.effectContract === impl.effectContract &&
    hash(v.resources) === hash(impl.resources) && hash(v.compatibility) === hash(impl.compatibility);
}

function policyFor(impl: PerformanceImplementation, stored?: Data): PerformancePolicy {
  const autoSwitch = stored?.autoSwitch !== false;
  const preferred = stored?.preferredImplementationId === undefined ? undefined : text(stored.preferredImplementationId);
  const minimum = stored?.minimumGainPct ?? 5;
  if (typeof minimum !== "number" || stored?.autoSwitch !== undefined && typeof stored.autoSwitch !== "boolean") {
    throw new Error("PERFORMANCE_POLICY_INVALID");
  }
  return validatePolicy({
    capabilityId: impl.capabilityId, inputContract: impl.inputContract, outputContract: impl.outputContract,
    effectContract: impl.effectContract, revision: Number(stored?.revision ?? 1), autoSwitch,
    ...(!autoSwitch && { primaryImplementationId: preferred ?? impl.implementationId }),
    ...(preferred && { preferredImplementationId: preferred }), minImprovement: minimum / 100,
    stableWindowMs: Number(stored?.stableWindowMs ?? 5000),
  });
}

function inputSize(args: Data, prior?: PerformanceExecution) {
  const size = args.inputSize ?? (Array.isArray(args.input) ? args.input.length : prior?.selection.inputSize);
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > 1_048_576) {
    throw new Error("PERFORMANCE_INPUT_SIZE_INVALID");
  }
  return size;
}

function workload(input: unknown, size: number, implementation: PerformanceImplementation) {
  const values = input === undefined ? implementation.inputs(size)[0] : input;
  if (!Array.isArray(values) || values.length !== size || values.some(value => !Number.isFinite(value))) {
    throw new Error("PERFORMANCE_INPUT_INVALID");
  }
  if (implementation.inputContract === "bytes.array/v1" &&
      values.some(value => !Number.isInteger(value) || value < 0 || value > 255)) throw new Error("PERFORMANCE_INPUT_INVALID");
  return values;
}

/** Resolve only host-observed implementations and durable policy. No caller
 * supplied metrics, approvals, host descriptions or executable paths enter
 * the selector. The caller owns its command and receipt transactions. */
export async function performanceRoute(repo: ProfessorDevelopmentRepository, op: string, args: Data,
  runtime: PerformanceRuntimeHost, at: string, signal?: AbortSignal, prior?: PerformanceExecution): Promise<Data> {
  if (!["perf.compatibility", "perf.select", "perf.execute", "perf.reconcile"].includes(op)) throw new Error("PERFORMANCE_OPERATION_INVALID");
  const projectId = text(args.projectId);
  const capabilityId = text(args.capabilityId ?? prior?.selection.capabilityId);
  const env = args.environment ?? prior?.selection.environment ?? "development";
  const nowMs = Date.parse(at);
  if (env !== "development" && env !== "test" && env !== "production" || !Number.isSafeInteger(nowMs)) {
    throw new Error("PERFORMANCE_CONTEXT_INVALID");
  }
  const environment: PerformanceEnvironment = env;
  const implementations = runtime.implementations.filter(impl => impl.capabilityId === capabilityId
    && (!impl.projectId || impl.projectId === projectId) && (op !== "perf.compatibility" || args.implementationId === undefined
      || impl.implementationId === args.implementationId));
  const reference = implementations[0];
  if (!reference) throw new Error("PERFORMANCE_IMPLEMENTATION_NOT_FOUND");
  const variants: PerformanceVariant[] = [];
  const disqualified: NonNullable<PerformanceSelectionInput["disqualified"]> = [];
  for (const row of await rows(repo, projectId, "variant")) {
    const v = validateVariant(row.variant as PerformanceVariant);
    const archivedNeedsValidation = row.status === "needs_revalidation" && v.approvalStatus === "draft";
    if (v.projectId !== projectId || !archivedNeedsValidation && v.approvalStatus !== row.status) throw new Error("PERFORMANCE_RECORD_INTEGRITY");
    if (v.capabilityId !== capabilityId || v.environment !== environment) continue;
    const extensionRows = await rows(repo, projectId, "extension");
    const uncertainExtension = extensionRows.some(extension =>
      extension.variantId === row.id && ["unknown", "needs_reconcile"].includes(String(extension.status)));
    if (uncertainExtension) {
      disqualified.push({ implementationId: v.implementationId, revision: v.revision, reason: "publication_stale" });
      continue;
    }
    if (row.environmentRevision && row.environmentRevision !== runtime.environmentRevision) {
      disqualified.push({ implementationId: v.implementationId, revision: v.revision, reason: "binding_stale" });
      continue;
    }
    if (archivedNeedsValidation) {
      disqualified.push({ implementationId: v.implementationId, revision: v.revision, reason: "unverified" });
      continue;
    }
    variants.push(v);
    const { implementationId, revision } = v;
    if (!implementations.some(impl => matches(v, impl))) {
      disqualified.push({ implementationId, revision, reason: "binding_stale" });
    } else if (environment === "production" && v.approvalStatus === "approved") {
      const { assertActivePerformanceRelease } = await import("./performance-release");
      try { await assertActivePerformanceRelease(repo, row, runtime.host, at); }
      catch { disqualified.push({ implementationId, revision, reason: "publication_stale" }); }
    }
  }
  if (op === "perf.compatibility") {
    const items = implementations.map(impl => {
      const variant = variants.find(v => matches(v, impl));
      const { implementationId, revision, machineId } = impl;
      const issues = checkRuntimeCompatibility(variant ?? {
        environment: (impl.environment ?? environment) as PerformanceEnvironment, machineId, compatibility: impl.compatibility,
        resources: impl.resources, artifactDigest: impl.artifactDigest,
      }, runtime.host, environment, nowMs);
      const blocker = disqualified.find(item => item.implementationId === implementationId && item.revision === revision);
      if (blocker) issues.push(blocker.reason);
      const approvalStatus = variant?.approvalStatus ?? "unverified";
      return { implementationId, revision, machineId, capabilityId, compatible: !issues.length, issues, approvalStatus,
        eligible: !issues.length && (approvalStatus === "approved" || environment !== "production" && approvalStatus === "verified") };
    });
    return { projectId, capabilityId, environment, items, status: items.some(item => item.eligible) ? "available" : "blocked" };
  }
  const policies = (await rows(repo, projectId, "policy")).filter(p => p.capabilityId === capabilityId)
    .sort((a,b) => Number(b.revision) - Number(a.revision));
  const policy = policyFor(reference, policies[0]);
  const previous = (await rows(repo, projectId, "selection")).filter(row => row.status !== "needs_revalidation")
    .map(row => row.selection as PerformanceSelectionReceipt)
    .filter(s => s?.status === "selected" && s.capabilityId === capabilityId && s.environment === environment
      && s.hostId === runtime.host.hostId && s.selectedAtMs <= nowMs)
    .sort((a,b) => b.selectedAtMs - a.selectedAtMs)[0];
  const request: PerformanceSelectionInput = {
    projectId, capabilityId, environment, requestId: text(op === "perf.reconcile" ? args.originalRequestId : args.requestId),
    variants, policy, disqualified, previous, host: runtime.host, inputSize: inputSize(args, prior), nowMs,
    experimental: environment !== "production",
  };
  if (op === "perf.select") {
    const selection = selectImplementation(request);
    return { ...selection, selection };
  }
  if (op === "perf.reconcile" && !prior) throw new Error("PERFORMANCE_RECONCILE_REQUIRED");
  const executionRequest = { ...request, input: workload(args.input, request.inputSize, reference), signal };
  const execution = op === "perf.reconcile"
    ? await reconcileImplementation(executionRequest, prior!, runtime.machine)
    : await executeImplementation(executionRequest, runtime.machine);
  return { ...execution, execution };
}
