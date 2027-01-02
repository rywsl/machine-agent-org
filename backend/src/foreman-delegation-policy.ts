import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { professorCapabilities, type ProfessorCapability } from "./professor-domain";
import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import type { DevelopmentDomainType } from "./development-work-items";

/** Signals used by Foreman to decide whether a task is suitable for delegation. */
export type ForemanTaskSignals = {
  taskId: string;
  projectId?: string;
  businessSystemId?: string;
  requestId: string;
  durationMinutes?: number;
  estimatedCodeChanges?: number;
  requiresExperiments?: boolean;
  requiresMultipleProductionUnits?: boolean;
  requiresProductionLine?: boolean;
  requiresExternalResearch?: boolean;
  requiresContinuousMonitoring?: boolean;
  requiresIndependentAcceptance?: boolean;
  userRequestedDirect?: boolean;
  emergencyAction?: "stop" | "rollback" | "pause-publication";
  domainType?: DevelopmentDomainType;
};

export type ForemanTaskClass = "light" | "heavy" | "emergency";
export type ForemanDelegationTarget = "professor.research" | "professor.factory_systems" | "professor.developer" | "professor.qa_verification";

export type ForemanExecutionDecision = {
  mode: "direct" | "delegate";
  classification: ForemanTaskClass;
  reason: string;
  delegates: ForemanDelegationTarget[];
  directAllowed: true;
  automaticClaim?: boolean;
  needsClarification?: boolean;
};

export type ForemanDelegationReceipt = {
  receiptId: string;
  requestId: string;
  actorId: string;
  scope: { projectId?: string; businessSystemId?: string };
  task: Pick<ForemanTaskSignals, "taskId" | "durationMinutes" | "estimatedCodeChanges" | "requiresExperiments" | "requiresMultipleProductionUnits" | "requiresProductionLine" | "requiresExternalResearch" | "requiresContinuousMonitoring" | "requiresIndependentAcceptance" | "userRequestedDirect" | "emergencyAction">;
  decision: ForemanExecutionDecision;
  revision: string;
  createdAt: string;
  digest: string;
};

/** Foreman always has the complete Professor capability set. */
export const foremanCapabilitySuperset: readonly ProfessorCapability[] = professorCapabilities;

const nonEmpty = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`FOREMAN_DELEGATION_${name.toUpperCase()}_INVALID`);
  return value.trim();
};

function numberValue(value: number | undefined): number {
  return value === undefined ? 0 : Number.isFinite(value) && value >= 0 ? value : (() => { throw new Error("FOREMAN_DELEGATION_SIGNAL_INVALID"); })();
}

export function classifyForemanTask(input: ForemanTaskSignals): ForemanTaskClass {
  nonEmpty(input.taskId, "task_id");
  nonEmpty(input.requestId, "request_id");
  if (input.emergencyAction) return "emergency";
  const heavy = numberValue(input.durationMinutes) > 30
    || numberValue(input.estimatedCodeChanges) >= 5
    || Boolean(input.requiresExperiments || input.requiresMultipleProductionUnits || input.requiresProductionLine
      || input.requiresExternalResearch || input.requiresContinuousMonitoring || input.requiresIndependentAcceptance);
  return heavy ? "heavy" : "light";
}

function delegationTargets(input: ForemanTaskSignals): ForemanDelegationTarget[] {
  const targets: ForemanDelegationTarget[] = [];
  if (input.requiresExternalResearch) targets.push("professor.research");
  if (input.requiresExperiments || input.requiresMultipleProductionUnits || input.requiresProductionLine) targets.push("professor.factory_systems");
  if (numberValue(input.estimatedCodeChanges) >= 5) targets.push("professor.developer");
  if (input.requiresIndependentAcceptance) targets.push("professor.qa_verification");
  return targets;
}

export function decideForemanExecution(input: ForemanTaskSignals): ForemanExecutionDecision {
  const classification = classifyForemanTask(input);
  const delegates = delegationTargets(input);
  if (input.domainType === "unknown") {
    return { mode: "direct", classification, reason: "domain-type-needs-clarification", delegates, directAllowed: true, automaticClaim: false, needsClarification: true };
  }
  if (input.domainType === "technical") {
    return { mode: "direct", classification, reason: "technical-domain-no-auto-claim", delegates, directAllowed: true, automaticClaim: false };
  }
  if (input.domainType === "mixed") {
    return { mode: "delegate", classification, reason: "mixed-domain-business-portion-only", delegates, directAllowed: true, automaticClaim: true };
  }
  if (classification === "emergency") {
    return { mode: "direct", classification, reason: `emergency:${input.emergencyAction}`, delegates, directAllowed: true };
  }
  if (input.userRequestedDirect) {
    return { mode: "direct", classification, reason: "user-requested-direct-execution", delegates, directAllowed: true };
  }
  if (classification === "heavy" || delegates.length) {
    return {
      mode: "delegate", classification,
      reason: delegates.length ? "specialist-capability-required" : "heavy-task-default-delegation",
      delegates: delegates.length ? delegates : ["professor.developer"], directAllowed: true,
    };
  }
  return { mode: "direct", classification, reason: "light-task-direct-execution", delegates, directAllowed: true };
}

export function createForemanDelegationReceipt(input: ForemanTaskSignals & { actorId: string; revision: string; createdAt: string }, decision = decideForemanExecution(input)): ForemanDelegationReceipt {
  const actorId = nonEmpty(input.actorId, "actor_id");
  const revision = nonEmpty(input.revision, "revision");
  const createdAt = nonEmpty(input.createdAt, "created_at");
  const requestId = nonEmpty(input.requestId, "request_id");
  const body = {
    requestId, actorId,
    scope: { ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.businessSystemId ? { businessSystemId: input.businessSystemId } : {}) },
    task: {
      taskId: nonEmpty(input.taskId, "task_id"),
      ...(input.durationMinutes === undefined ? {} : { durationMinutes: input.durationMinutes }),
      ...(input.estimatedCodeChanges === undefined ? {} : { estimatedCodeChanges: input.estimatedCodeChanges }),
      requiresExperiments: Boolean(input.requiresExperiments), requiresMultipleProductionUnits: Boolean(input.requiresMultipleProductionUnits),
      requiresProductionLine: Boolean(input.requiresProductionLine), requiresExternalResearch: Boolean(input.requiresExternalResearch),
      requiresContinuousMonitoring: Boolean(input.requiresContinuousMonitoring), requiresIndependentAcceptance: Boolean(input.requiresIndependentAcceptance),
      userRequestedDirect: Boolean(input.userRequestedDirect), ...(input.emergencyAction ? { emergencyAction: input.emergencyAction } : {}),
    },
    decision, revision, createdAt,
  } as const;
  const digest = digestBytes(canonicalBytes(body));
  return { receiptId: `foreman-delegation:${digest}`, ...body, digest };
}

/** Persist the receipt in the durable Professor audit ledger. */
export async function persistForemanDelegationReceipt(repository: ProfessorDevelopmentRepository, receipt: ForemanDelegationReceipt): Promise<ForemanDelegationReceipt> {
  const entity: PersistedEntity = {
    id: receipt.receiptId,
    status: "recorded",
    payload: { ...receipt, ...(receipt.scope.projectId ? { projectId: receipt.scope.projectId } : {}), action: "foreman.delegation", target: receipt.task.taskId },
    createdAt: receipt.createdAt,
    updatedAt: receipt.createdAt,
  };
  await repository.saveProfessorAuditEvent(entity);
  return receipt;
}

export async function listForemanDelegationReceipts(repository: ProfessorDevelopmentRepository, projectId?: string): Promise<ForemanDelegationReceipt[]> {
  const rows = await repository.list<ForemanDelegationReceipt & { action?: string }>("professor_audit_events",
    projectId ? "action=? AND project_id=?" : "action=?", projectId ? ["foreman.delegation", projectId] : ["foreman.delegation"]);
  return rows.map(row => {
    const { action: _action, projectId: _projectId, target: _target, ...receipt } = row.payload as ForemanDelegationReceipt & Record<string, unknown>;
    return receipt as ForemanDelegationReceipt;
  }).filter((value): value is ForemanDelegationReceipt => Boolean(value?.receiptId && value.digest));
}
