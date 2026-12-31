import { createHash } from "node:crypto";
import type { HumanActionCardKind } from "./human-action-cards";

export const professorResourceKinds = [
  "payment", "login", "qr", "captcha", "quota", "authorization", "device", "credential", "provider",
] as const;
export type ProfessorResourceKind = typeof professorResourceKinds[number];
export type ProfessorBlockerState = "open" | "claimed" | "awaiting_user" | "answered" | "reconciling" | "resolved" | "cancelled";

export type ProfessorHumanActionBlocker = {
  id: string;
  businessId?: string;
  projectId?: string;
  machineId?: string;
  runId?: string;
  attempt: number;
  generation: number;
  resourceKind: ProfessorResourceKind;
  state: ProfessorBlockerState;
  messageDigest: string;
  reason: string;
  foremanReceiptId?: string;
  userReceiptId?: string;
  reconcileReceiptId?: string;
  createdAt: string;
  updatedAt: string;
  digest: string;
};

export type ProfessorHumanActionBlockerInput = {
  id?: string;
  businessId?: string;
  projectId?: string;
  machineId?: string;
  runId?: string;
  attempt: number;
  generation: number;
  resourceKind: ProfessorResourceKind;
  reason: string;
  messageDigest: string;
  createdAt: string;
};

const text = (value: unknown, name: string, max = 4096): string => {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) throw new Error(`PROFESSOR_BLOCKER_${name.toUpperCase()}_INVALID`);
  return value.trim();
};
const optionalText = (value: unknown, name: string, max = 4096): string | undefined => value === undefined ? undefined : text(value, name, max);
const integer = (value: unknown, name: string, minimum = 0): number => {
  if (!Number.isInteger(value) || Number(value) < minimum) throw new Error(`PROFESSOR_BLOCKER_${name.toUpperCase()}_INVALID`);
  return Number(value);
};
const digest = (value: unknown): string => `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  throw new Error("PROFESSOR_BLOCKER_CANONICAL_INVALID");
}
function assertKind(value: unknown): ProfessorResourceKind {
  if (!professorResourceKinds.includes(value as ProfessorResourceKind)) throw new Error("PROFESSOR_BLOCKER_RESOURCE_KIND_INVALID");
  return value as ProfessorResourceKind;
}
function assertState(value: unknown): ProfessorBlockerState {
  const states: readonly ProfessorBlockerState[] = ["open", "claimed", "awaiting_user", "answered", "reconciling", "resolved", "cancelled"];
  if (!states.includes(value as ProfessorBlockerState)) throw new Error("PROFESSOR_BLOCKER_STATE_INVALID");
  return value as ProfessorBlockerState;
}

export function createProfessorResourceBlocker(input: ProfessorHumanActionBlockerInput): ProfessorHumanActionBlocker {
  const createdAt = text(input.createdAt, "created_at", 64);
  const normalized = {
    businessId: optionalText(input.businessId, "business_id", 256),
    projectId: optionalText(input.projectId, "project_id", 256),
    machineId: optionalText(input.machineId, "machine_id", 256),
    runId: optionalText(input.runId, "run_id", 256),
    attempt: integer(input.attempt, "attempt"),
    generation: integer(input.generation, "generation", 1),
    resourceKind: assertKind(input.resourceKind),
    reason: text(input.reason, "reason", 4000),
    messageDigest: text(input.messageDigest, "message_digest", 256),
    createdAt,
  };
  if (!normalized.businessId && !normalized.projectId && !normalized.machineId && !normalized.runId) throw new Error("PROFESSOR_BLOCKER_SCOPE_REQUIRED");
  const id = input.id ? text(input.id, "id", 256) : `blocker:${digest(normalized).slice(7, 39)}`;
  const blocker = {
    ...normalized,
    id,
    state: "open" as const,
    updatedAt: createdAt,
    digest: digest({ schema: "mao.professor-human-action-blocker/1", ...normalized, id }),
  } satisfies ProfessorHumanActionBlocker;
  return Object.freeze(blocker);
}

function transition(blocker: ProfessorHumanActionBlocker, state: ProfessorBlockerState, at: string, patch: Partial<ProfessorHumanActionBlocker> = {}): ProfessorHumanActionBlocker {
  assertState(state);
  const updatedAt = text(at, "updated_at", 64);
  if (blocker.state === "resolved" || blocker.state === "cancelled") throw new Error("PROFESSOR_BLOCKER_TERMINAL");
  if (state === "resolved" && !patch.reconcileReceiptId) throw new Error("PROFESSOR_BLOCKER_RECONCILE_RECEIPT_REQUIRED");
  const next = { ...blocker, ...patch, state, updatedAt };
  return Object.freeze({ ...next, digest: digest({ schema: "mao.professor-human-action-blocker/1", ...next, digest: undefined }) });
}

export function claimProfessorResourceBlocker(blocker: ProfessorHumanActionBlocker, foremanReceiptId: string, at: string): ProfessorHumanActionBlocker {
  if (blocker.state !== "open") throw new Error("PROFESSOR_BLOCKER_OPEN_REQUIRED");
  return transition(blocker, "claimed", at, { foremanReceiptId: text(foremanReceiptId, "foreman_receipt_id", 256) });
}
export function requestProfessorHumanAction(blocker: ProfessorHumanActionBlocker, at: string): ProfessorHumanActionBlocker {
  if (blocker.state === "resolved" || blocker.state === "cancelled") throw new Error("PROFESSOR_BLOCKER_TERMINAL");
  if (!["open", "claimed"].includes(blocker.state)) throw new Error("PROFESSOR_BLOCKER_REQUEST_INVALID");
  return transition(blocker, "awaiting_user", at);
}
export function applyProfessorHumanAction(blocker: ProfessorHumanActionBlocker, userReceiptId: string, at: string): ProfessorHumanActionBlocker {
  if (blocker.state !== "awaiting_user") throw new Error("PROFESSOR_BLOCKER_USER_ACTION_REQUIRED");
  return transition(blocker, "answered", at, { userReceiptId: text(userReceiptId, "user_receipt_id", 256) });
}
export function beginProfessorBlockerReconcile(blocker: ProfessorHumanActionBlocker, at: string): ProfessorHumanActionBlocker {
  if (blocker.state !== "answered") throw new Error("PROFESSOR_BLOCKER_ANSWER_REQUIRED");
  return transition(blocker, "reconciling", at);
}
export function resolveProfessorResourceBlocker(blocker: ProfessorHumanActionBlocker, reconcileReceiptId: string, at: string, expectedGeneration: number): ProfessorHumanActionBlocker {
  if (blocker.state !== "reconciling") throw new Error("PROFESSOR_BLOCKER_RECONCILE_REQUIRED");
  if (integer(expectedGeneration, "expected_generation", 1) !== blocker.generation) throw new Error("PROFESSOR_BLOCKER_GENERATION_MISMATCH");
  return transition(blocker, "resolved", at, { reconcileReceiptId: text(reconcileReceiptId, "reconcile_receipt_id", 256) });
}
export function cancelProfessorResourceBlocker(blocker: ProfessorHumanActionBlocker, at: string): ProfessorHumanActionBlocker {
  return transition(blocker, "cancelled", at);
}

export type ProfessorResourceActionCardInput = {
  kind: Extract<HumanActionCardKind, "resource_required">;
  title: string;
  summary: string;
  detail: string;
  projectId?: string;
  sourceRef: string;
  payload: Record<string, unknown>;
  answerSchema: Record<string, unknown>;
  idempotencyKey: string;
};
export function professorBlockerToHumanActionCard(blocker: ProfessorHumanActionBlocker): ProfessorResourceActionCardInput {
  return {
    kind: "resource_required",
    title: `需要${blocker.resourceKind}资源`,
    summary: blocker.reason,
    detail: `blocker=${blocker.id}; generation=${blocker.generation}`,
    ...(blocker.projectId ? { projectId: blocker.projectId } : {}),
    sourceRef: blocker.id,
    payload: {
      blockerId: blocker.id, businessId: blocker.businessId, projectId: blocker.projectId,
      machineId: blocker.machineId, runId: blocker.runId, attempt: blocker.attempt,
      generation: blocker.generation, resourceKind: blocker.resourceKind,
    },
    answerSchema: { type: "object", required: ["action"], properties: { action: { enum: ["provide_resource", "defer", "cancel"] } } },
    idempotencyKey: `professor-blocker:${blocker.id}`,
  };
}

export function isProfessorResourceBlocker(value: unknown): value is ProfessorHumanActionBlocker {
  if (!value || typeof value !== "object") return false;
  const blocker = value as ProfessorHumanActionBlocker;
  try {
    return createProfessorResourceBlocker({
      id: blocker.id, businessId: blocker.businessId, projectId: blocker.projectId, machineId: blocker.machineId,
      runId: blocker.runId, attempt: blocker.attempt, generation: blocker.generation,
      resourceKind: blocker.resourceKind, reason: blocker.reason, messageDigest: blocker.messageDigest, createdAt: blocker.createdAt,
    }).digest === blocker.digest && assertState(blocker.state) === blocker.state;
  } catch { return false; }
}
