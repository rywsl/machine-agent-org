import { canonicalBytes, digestBytes } from "./legacy/foundation";

/** Domain contracts owned by the Factory Systems Professor.  The Professor
 * prepares development artifacts and immutable candidates.  It never writes
 * mutable production state. */

export const factorySandboxStatuses = ["created", "running", "ready", "blocked", "closed"] as const;
export type FactorySandboxStatus = typeof factorySandboxStatuses[number];
export type FactoryEnvironment = "development" | "test" | "production";

export type FactorySandbox = {
  id: string;
  projectId: string;
  environment: "development";
  sourceRevision?: string;
  repositoryRevisions: Record<string, string>;
  configDigest: string;
  status: FactorySandboxStatus;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type FactoryProductionUnit = {
  id: string;
  sandboxId: string;
  projectId: string;
  name: string;
  purpose: string;
  machineIds: string[];
  operatorIds: string[];
  actionIds: string[];
  inputPorts: string[];
  outputPorts: string[];
  revision: number;
  digest: string;
};

export type FactoryProductionLine = {
  id: string;
  sandboxId: string;
  projectId: string;
  unitIds: string[];
  edges: Array<{ sourceUnitId: string; targetUnitId: string; materialKind?: string }>;
  revision: number;
  digest: string;
};

export const factoryExperimentStatuses = ["queued", "running", "succeeded", "failed", "unknown", "cancelled", "reconciled"] as const;
export type FactoryExperimentStatus = typeof factoryExperimentStatuses[number];
export type FactoryExperiment = {
  id: string;
  sandboxId: string;
  projectId: string;
  lineId: string;
  kind: "experiment" | "replay" | "stress";
  status: FactoryExperimentStatus;
  inputDigest: string;
  outputDigest?: string;
  receiptId?: string;
  error?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type FactoryEvidence = {
  id: string;
  kind: "experiment" | "test" | "replay" | "stress" | "capability" | "risk";
  digest: string;
  status: "passed" | "failed" | "blocked" | "unknown";
  summary: string;
};

export const factoryCandidateStatuses = ["immutable", "pending_qa", "approved", "published", "rejected", "stale"] as const;
export type FactoryCandidateStatus = typeof factoryCandidateStatuses[number];
export type FactoryProductionCandidate = {
  id: string;
  projectId: string;
  sandboxId: string;
  sourceEnvironmentRevision: string;
  repositoryRevisions: Record<string, string>;
  line: FactoryProductionLine;
  units: FactoryProductionUnit[];
  capabilityProfile: Record<string, unknown>;
  configurationDigest: string;
  permissionScope: Record<string, unknown>;
  evidence: FactoryEvidence[];
  risks: string[];
  rollbackPlan: { targetCandidateId?: string; reason: string };
  status: FactoryCandidateStatus;
  candidateDigest: string;
  createdBy: string;
  createdAt: string;
  approvedBy?: string;
  approvedAt?: string;
  publishedAt?: string;
};

export type FactoryReceipt = {
  id: string;
  action: string;
  actorId: string;
  scope: string;
  revision: number;
  requestId: string;
  outcome: "succeeded" | "failed" | "blocked" | "unknown";
  payloadDigest: string;
  createdAt: string;
};

export type FactoryEmergencyState = {
  targetKind: "unit" | "line";
  targetId: string;
  generation: number;
  status: "running" | "stopped" | "rolled_back";
  activeCandidateId?: string;
  previousCandidateId?: string;
  updatedAt: string;
};

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/;
const text = (value: unknown, field: string, max = 4096): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`FACTORY_${field.toUpperCase()}_INVALID`);
  return value.trim();
};
const id = (value: unknown, field: string): string => {
  const result = text(value, field, 192);
  if (!idPattern.test(result)) throw new Error(`FACTORY_${field.toUpperCase()}_INVALID`);
  return result;
};
const list = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.length > 256 || value.some(item => typeof item !== "string" || !item.trim() || !idPattern.test(item))) {
    throw new Error(`FACTORY_${field.toUpperCase()}_INVALID`);
  }
  return [...new Set(value.map(item => String(item).trim()))].sort();
};
const digest = (value: unknown) => digestBytes(canonicalBytes(value));

export function factorySandboxDigest(sandbox: Pick<FactorySandbox, "projectId" | "sourceRevision" | "repositoryRevisions" | "configDigest">): string {
  return digest(["mao.factory-sandbox/1", sandbox.projectId, sandbox.sourceRevision ?? null,
    Object.fromEntries(Object.entries(sandbox.repositoryRevisions).sort(([a], [b]) => a.localeCompare(b))), sandbox.configDigest]);
}

export function createFactorySandbox(input: Omit<FactorySandbox, "environment" | "status" | "revision">): FactorySandbox {
  const projectId = id(input.projectId, "project_id");
  const sandbox: FactorySandbox = {
    id: id(input.id, "sandbox_id"), projectId, environment: "development",
    ...(input.sourceRevision ? { sourceRevision: text(input.sourceRevision, "source_revision", 256) } : {}),
    repositoryRevisions: Object.fromEntries(Object.entries(input.repositoryRevisions ?? {}).map(([key, value]) => [id(key, "repository_id"), text(value, "repository_revision", 256)]).sort(([a], [b]) => a.localeCompare(b))),
    configDigest: text(input.configDigest, "config_digest", 256), status: "created", revision: 1,
    createdBy: id(input.createdBy, "created_by"), createdAt: text(input.createdAt, "created_at", 64), updatedAt: text(input.updatedAt, "updated_at", 64),
  };
  if (factorySandboxDigest(sandbox) !== digest(["mao.factory-sandbox/1", projectId, sandbox.sourceRevision ?? null, sandbox.repositoryRevisions, sandbox.configDigest])) {
    throw new Error("FACTORY_SANDBOX_DIGEST_INVALID");
  }
  return sandbox;
}

export function transitionFactorySandbox(sandbox: FactorySandbox, event: { type: "start" | "ready" | "block" | "close"; at: string }): FactorySandbox {
  text(event.at, "event_at", 64);
  const allowed: Record<FactorySandboxStatus, string[]> = {
    created: ["start", "close"], running: ["ready", "block", "close"], ready: ["start", "close"], blocked: ["start", "close"], closed: [],
  };
  if (!allowed[sandbox.status].includes(event.type)) throw new Error("FACTORY_SANDBOX_TRANSITION_INVALID");
  const status: FactorySandboxStatus = event.type === "start" ? "running" : event.type === "ready" ? "ready" : event.type === "block" ? "blocked" : "closed";
  return { ...sandbox, status, revision: sandbox.revision + 1, updatedAt: event.at };
}

export function createFactoryProductionUnit(input: Omit<FactoryProductionUnit, "revision" | "digest">): FactoryProductionUnit {
  const unit = {
    id: id(input.id, "unit_id"), sandboxId: id(input.sandboxId, "sandbox_id"), projectId: id(input.projectId, "project_id"),
    name: text(input.name, "unit_name", 256), purpose: text(input.purpose, "unit_purpose", 4096),
    machineIds: list(input.machineIds, "machine_ids"), operatorIds: list(input.operatorIds, "operator_ids"), actionIds: list(input.actionIds, "action_ids"),
    inputPorts: list(input.inputPorts, "input_ports"), outputPorts: list(input.outputPorts, "output_ports"), revision: 1,
  } as Omit<FactoryProductionUnit, "digest">;
  if (!unit.machineIds.length || !unit.operatorIds.length) throw new Error("FACTORY_UNIT_BINDINGS_REQUIRED");
  return { ...unit, digest: digest(["mao.factory-production-unit/1", unit]) };
}

export function createFactoryProductionLine(input: Omit<FactoryProductionLine, "revision" | "digest">, units: readonly FactoryProductionUnit[]): FactoryProductionLine {
  const unitIds = list(input.unitIds, "line_unit_ids");
  if (!unitIds.length || unitIds.some(unitId => !units.some(unit => unit.id === unitId && unit.sandboxId === input.sandboxId))) throw new Error("FACTORY_LINE_UNIT_INVALID");
  const edges = input.edges.map(edge => ({ sourceUnitId: id(edge.sourceUnitId, "source_unit_id"), targetUnitId: id(edge.targetUnitId, "target_unit_id"), ...(edge.materialKind ? { materialKind: text(edge.materialKind, "material_kind", 256) } : {}) }));
  if (edges.some(edge => !unitIds.includes(edge.sourceUnitId) || !unitIds.includes(edge.targetUnitId))) throw new Error("FACTORY_LINE_EDGE_INVALID");
  const line = { id: id(input.id, "line_id"), sandboxId: id(input.sandboxId, "sandbox_id"), projectId: id(input.projectId, "project_id"), unitIds, edges, revision: 1 };
  return { ...line, digest: digest(["mao.factory-production-line/1", line]) };
}

export function transitionFactoryExperiment(experiment: FactoryExperiment, event: { type: "start" | "succeed" | "fail" | "unknown" | "cancel" | "reconcile"; outputDigest?: string; receiptId?: string; error?: string; at: string }): FactoryExperiment {
  text(event.at, "event_at", 64);
  if (event.type === "start") {
    if (experiment.status !== "queued") throw new Error("FACTORY_EXPERIMENT_TRANSITION_INVALID");
    return { ...experiment, status: "running", revision: experiment.revision + 1, updatedAt: event.at };
  }
  if (experiment.status !== "running" && !(event.type === "reconcile" && experiment.status === "unknown")) throw new Error("FACTORY_EXPERIMENT_TRANSITION_INVALID");
  if (event.type === "succeed" || event.type === "reconcile") {
    if (!event.receiptId) throw new Error("FACTORY_EXPERIMENT_RECEIPT_REQUIRED");
    if (!event.outputDigest) throw new Error("FACTORY_EXPERIMENT_OUTPUT_DIGEST_REQUIRED");
    return { ...experiment, status: event.type === "reconcile" ? "reconciled" : "succeeded", outputDigest: text(event.outputDigest, "output_digest", 256), receiptId: text(event.receiptId, "receipt_id", 256), revision: experiment.revision + 1, updatedAt: event.at };
  }
  if (event.type === "fail") return { ...experiment, status: "failed", error: text(event.error ?? "experiment failed", "error", 2000), ...(event.receiptId ? { receiptId: text(event.receiptId, "receipt_id", 256) } : {}), revision: experiment.revision + 1, updatedAt: event.at };
  if (event.type === "unknown") return { ...experiment, status: "unknown", ...(event.error ? { error: text(event.error, "error", 2000) } : {}), revision: experiment.revision + 1, updatedAt: event.at };
  return { ...experiment, status: "cancelled", revision: experiment.revision + 1, updatedAt: event.at };
}

export function createFactoryProductionCandidate(input: Omit<FactoryProductionCandidate, "status" | "candidateDigest">): FactoryProductionCandidate {
  const evidence = input.evidence.map(item => ({ ...item, id: id(item.id, "evidence_id"), digest: text(item.digest, "evidence_digest", 256), summary: text(item.summary, "evidence_summary", 4096) }));
  if (!evidence.length) throw new Error("FACTORY_CANDIDATE_EVIDENCE_REQUIRED");
  if (evidence.some(item => item.status === "failed" || item.status === "blocked" || item.status === "unknown")) throw new Error("FACTORY_CANDIDATE_EVIDENCE_INCOMPLETE");
  const units = [...input.units];
  if (!units.length || input.line.unitIds.some(unitId => !units.some(unit => unit.id === unitId))) throw new Error("FACTORY_CANDIDATE_LINE_INVALID");
  const candidateBody = { ...input, evidence, repositoryRevisions: Object.fromEntries(Object.entries(input.repositoryRevisions).sort(([a], [b]) => a.localeCompare(b))), risks: [...new Set(input.risks.map(risk => text(risk, "risk", 2000)))].sort() };
  return { ...candidateBody, status: "immutable", candidateDigest: digest(["mao.factory-production-candidate/1", candidateBody]) };
}

export function approveFactoryProductionCandidate(candidate: FactoryProductionCandidate, input: { foremanId: string; candidateDigest: string; at: string }): FactoryProductionCandidate {
  if (candidate.status !== "immutable" && candidate.status !== "pending_qa") throw new Error("FACTORY_CANDIDATE_APPROVAL_STATE_INVALID");
  if (candidate.candidateDigest !== input.candidateDigest) throw new Error("FACTORY_CANDIDATE_DIGEST_MISMATCH");
  return { ...candidate, status: "approved", approvedBy: id(input.foremanId, "foreman_id"), approvedAt: text(input.at, "approved_at", 64) };
}

export function publishFactoryProductionCandidate(candidate: FactoryProductionCandidate, input: { sourceEnvironmentRevision: string; candidateDigest: string; at: string }): FactoryProductionCandidate {
  if (candidate.status !== "approved") throw new Error("FACTORY_CANDIDATE_NOT_APPROVED");
  if (candidate.candidateDigest !== input.candidateDigest || candidate.sourceEnvironmentRevision !== text(input.sourceEnvironmentRevision, "source_environment_revision", 256)) throw new Error("FACTORY_CANDIDATE_STALE");
  return { ...candidate, status: "published", publishedAt: text(input.at, "published_at", 64) };
}

export function createFactoryReceipt(input: Omit<FactoryReceipt, "payloadDigest"> & { payload: unknown }): FactoryReceipt {
  return { id: id(input.id, "receipt_id"), action: text(input.action, "action", 128), actorId: id(input.actorId, "actor_id"), scope: text(input.scope, "scope", 256), revision: input.revision, requestId: id(input.requestId, "request_id"), outcome: input.outcome, payloadDigest: digest(["mao.factory-receipt/1", input.payload]), createdAt: text(input.createdAt, "created_at", 64) };
}

export function emergencyStopFactoryTarget(state: FactoryEmergencyState, input: { actorId: string; generation: number; leaseToken: string; at: string }): { state: FactoryEmergencyState; receipt: FactoryReceipt } {
  if (!id(input.actorId, "actor_id") || !text(input.leaseToken, "lease_token", 256) || input.generation !== state.generation) throw new Error("FACTORY_EMERGENCY_FENCE_MISMATCH");
  if (state.status !== "running") throw new Error("FACTORY_EMERGENCY_TARGET_NOT_RUNNING");
  const next = { ...state, status: "stopped" as const, generation: state.generation + 1, updatedAt: text(input.at, "updated_at", 64) };
  return { state: next, receipt: createFactoryReceipt({ id: `receipt:${state.targetId}:stop:${next.generation}`, action: "factory.emergency_stop", actorId: input.actorId, scope: `${state.targetKind}:${state.targetId}`, revision: next.generation, requestId: `emergency-stop:${state.targetId}:${state.generation}`, outcome: "succeeded", payload: { targetKind: state.targetKind, targetId: state.targetId, generation: state.generation }, createdAt: input.at }) };
}

export function rollbackFactoryTarget(state: FactoryEmergencyState, input: { actorId: string; generation: number; leaseToken: string; approvedCandidateId: string; at: string }): { state: FactoryEmergencyState; receipt: FactoryReceipt } {
  if (!id(input.actorId, "actor_id") || !text(input.leaseToken, "lease_token", 256) || input.generation !== state.generation) throw new Error("FACTORY_ROLLBACK_FENCE_MISMATCH");
  if (state.status === "running") throw new Error("FACTORY_ROLLBACK_REQUIRES_STOP");
  const target = id(input.approvedCandidateId, "candidate_id");
  const next = { ...state, status: "rolled_back" as const, previousCandidateId: state.activeCandidateId, activeCandidateId: target, generation: state.generation + 1, updatedAt: text(input.at, "updated_at", 64) };
  return { state: next, receipt: createFactoryReceipt({ id: `receipt:${state.targetId}:rollback:${next.generation}`, action: "factory.rollback", actorId: input.actorId, scope: `${state.targetKind}:${state.targetId}`, revision: next.generation, requestId: `rollback:${state.targetId}:${state.generation}:${target}`, outcome: "succeeded", payload: { targetKind: state.targetKind, targetId: state.targetId, approvedCandidateId: target, previousCandidateId: state.activeCandidateId }, createdAt: input.at }) };
}

export function assertFactoryProductionReadOnly(environment: FactoryEnvironment, operation: string): void {
  if (environment === "production" && operation !== "read" && operation !== "emergency_stop" && operation !== "rollback") throw new Error("FACTORY_PRODUCTION_WRITE_FORBIDDEN");
}
