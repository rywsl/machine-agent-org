import { api } from "./api";

export const limitNames = {
  maxP95Ms: ["P95", "ms"], maxP99Ms: ["P99", "ms"], minThroughput: ["吞吐量", "/s"],
  maxMemoryBytes: ["内存", "B"], maxPeakMemoryBytes: ["峰值内存", "B"], maxColdStartMs: ["冷启动", "ms"],
  maxCpuMs: ["CPU", "ms"], maxGpuMs: ["GPU", "ms"], maxTokens: ["Tokens", ""],
  maxExecutionCost: ["执行成本", ""], maxErrorRate: ["错误率", "0–1"], maxRegressionPct: ["回归幅度", "%"],
} as const;
type Limits = Partial<Record<keyof typeof limitNames, number>>;
type Capability = {
  capabilityId: string; implementationId: string; revision: number | string;
  compatible?: boolean; compatibility?: Record<string, unknown>; currentImplementationId?: string;
  machineId?: string; sourceRevision?: string; artifactDigest?: string;
};
type Stage = { name: string; elapsedMs: number; calls: number };
type Decision = { implementationId?: string; machineId?: string; reason?: string };
type Metrics = Partial<Record<"p95Ms" | "p99Ms" | "p50Ms" | "throughput" | "cpuMs" | "memoryBytes" |
  "peakMemoryBytes" | "gpuMs" | "coldStartMs" | "errorRate" | "elapsedMs" | "executionCost", number>>;

export type PerformanceRow = {
  id: string; kind: string; projectId: string; subjectId: string; requestId: string;
  status: string; revision: number; generation: number; digest?: string; createdAt: string; updatedAt: string;
  title?: string; description?: string; workItemId?: string; studyId?: string; prId?: string;
  capabilityId?: string; implementationId?: string; commit?: string; sourceRevision?: string;
  environmentRevision?: string; environment?: string; workload?: string; workloadDigest?: string;
  runId?: string; baselineId?: string; metrics?: Metrics; limits?: Limits; mandatory?: boolean;
  enabled?: boolean; autoClaim?: boolean; patrolIntervalMs?: number;
  improvementPct?: number; outcome?: string; reason?: string; reasons?: string[]; decision?: string;
  receiptId?: string; auditEventId?: string; reviewId?: string; reviewReceiptId?: string;
  profile?: { stages?: Stage[] }; stages?: Stage[];
  selection?: Decision; attempts?: Array<{ status: string; receiptId?: string; selection: Decision }>;
};

export type PerformanceOverview = { items: PerformanceRow[]; capabilities: Capability[]; canManage: boolean; nextCursor?: string };
export type PerformanceCommand =
  | { action: "study"; title: string; description: string; workItemId?: string }
  | { action: "budget"; capabilityId: string; limits: Limits; mandatory: boolean; expectedRevision: number;
      enabled?: boolean; autoClaim?: boolean; patrolIntervalMs?: number }
  | { action: "benchmark"; implementationId: string; studyId?: string; workload?: string; inputSize?: number }
  | { action: "baseline"; runId: string; expectedRevision: number }
  | { action: "verify"; referenceId: string; implementationId: string; inputSize?: number }
  | { action: "compare"; baselineId: string; runId: string; verificationId?: string };

export async function loadPerformance(projectId: string, signal: AbortSignal, cursor?: string) {
  const search = new URLSearchParams({ projectId });
  if (cursor) search.set("cursor", cursor);
  const result = await api<PerformanceOverview>("/api/v1/performance/overview?" + search, {
    signal, cache: "no-store",
  });
  if (!Array.isArray(result.items) || !Array.isArray(result.capabilities) || result.items.some(row => row.projectId !== projectId)) {
    throw new Error("PERF_PROJECT_SCOPE");
  }
  return result;
}

export function submitPerformance(projectId: string, command: PerformanceCommand, requestId: string, signal: AbortSignal) {
  const { action, ...body } = command;
  return api<PerformanceRow>("/api/v1/performance/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal, cache: "no-store",
    body: JSON.stringify({ ...body, projectId, requestId }),
  });
}

export function performanceLimits(form: FormData): Limits {
  const limits: Limits = {};
  for (const key of Object.keys(limitNames) as (keyof Limits)[]) {
    const value = form.get(key);
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) limits[key] = Number(value);
  }
  return limits;
}

export function performanceLabel(item: PerformanceRow) {
  return [item.title ?? item.implementationId ?? item.selection?.implementationId ?? item.capabilityId ?? item.kind,
    item.commit ?? item.sourceRevision, item.workload, item.id].filter(Boolean).join(" · ");
}

// Keep independent workloads and environments separate, even on the same project.
export function performanceTrends(items: PerformanceRow[]) {
  const groups = new Map<string, PerformanceRow[]>();
  for (const row of items) {
    if (row.kind !== "run" || row.status !== "completed" || !Number.isFinite(row.metrics?.p95Ms)) continue;
    const key = JSON.stringify([row.capabilityId, row.implementationId, row.environmentRevision, row.workloadDigest ?? row.workload]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => group.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)));
}
