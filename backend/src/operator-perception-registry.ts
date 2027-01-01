import { canonicalBytes, digestBytes, type Clock, SystemClock, randomUuid } from "./legacy/foundation";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { insertIgnore } from "./sql";
import { bindScriptPerception, perceptionStructureRevision, type PerceptionStructureRevision, type ScriptPerceptionBinding } from "./operator-promotion-gate";

type Database = StateDatabase | AsyncStateDatabase;
type Principal = { role?: string; principalId?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
const isPromiseLike = (value: unknown): value is PromiseLike<unknown> => !!value && typeof (value as { then?: unknown }).then === "function";
const text = (value: unknown, field: string, max = 512) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${field}_INVALID`);
  return value.trim();
};
const labels = (value: unknown): string[] => {
  if (!Array.isArray(value) || value.length > 256) throw new Error("PERCEPTION_LABELS_INVALID");
  const result = value.map(item => text(item, "PERCEPTION_LABEL", 128));
  if (new Set(result).size !== result.length) throw new Error("PERCEPTION_LABELS_DUPLICATE");
  return result.sort();
};
const decode = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; }
    catch { return {}; }
  }
  return {};
};

export type PerceptionStructureRecord = PerceptionStructureRevision & Readonly<{
  projectId?: string;
  captureReceipt?: string;
  revision?: number;
}>;
export type ScriptBindingRecord = ScriptPerceptionBinding & Readonly<{
  id: string;
  projectId?: string;
  receiptId?: string;
  revision?: number;
}>;
export type RegistryRow = { id: string; status?: string; revision?: number; projectId?: string; createdAt?: string; updatedAt?: string; payload: Record<string, unknown> };

export type OperatorPerceptionHost = {
  capture: (input: { machineId: string; principal: Principal; expectedMachineRevision?: number; operationId?: string; intent?: string }) => Promise<{
    projectId?: string;
    machineId?: string;
    sourceGeneration: string;
    schemaVersion: string;
    labels: readonly string[];
    machineRevision?: number;
    generationRank?: number;
    payload?: Record<string, unknown>;
  }>;
};

export type PerceptionRegistryOptions = { clock?: Clock; uuid?: () => string; host?: OperatorPerceptionHost };

export function capturePerceptionStructure(input: {
  id?: string; projectId?: string; machineId: string; sourceGeneration: string; schemaVersion: string;
  labels: readonly string[]; structureDigest?: string; captureReceipt?: string; createdAt: string; revision?: number;
}): PerceptionStructureRecord {
  const base = perceptionStructureRevision({ ...(input.id ? { id: input.id } : {}), machineId: text(input.machineId, "PERCEPTION_MACHINE"),
    sourceGeneration: text(input.sourceGeneration, "PERCEPTION_SOURCE_GENERATION"), schemaVersion: text(input.schemaVersion, "PERCEPTION_SCHEMA"),
    labels: labels(input.labels), ...(input.structureDigest ? { structureDigest: input.structureDigest } : {}), createdAt: text(input.createdAt, "PERCEPTION_CREATED_AT", 64) });
  return { ...base, ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.captureReceipt ? { captureReceipt: input.captureReceipt } : {}), ...(input.revision === undefined ? {} : { revision: input.revision }) };
}

export function bindRegisteredScript(input: {
  id?: string; projectId?: string; scriptVersionId: string; entry: string; structure: PerceptionStructureRevision;
  requiredLabels: readonly string[]; verifiedBy: string; verifiedAt: string; receiptId?: string; revision?: number;
}): ScriptBindingRecord {
  const binding = bindScriptPerception({ scriptVersionId: text(input.scriptVersionId, "SCRIPT_VERSION"), entry: text(input.entry, "SCRIPT_ENTRY", 330),
    structure: input.structure, requiredLabels: labels(input.requiredLabels), verifiedBy: text(input.verifiedBy, "PERCEPTION_VERIFIED_BY"), verifiedAt: text(input.verifiedAt, "PERCEPTION_VERIFIED_AT", 64) });
  return { ...binding, id: input.id ? text(input.id, "SCRIPT_BINDING_ID") : binding.compatibilityDigest,
    ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.receiptId ? { receiptId: input.receiptId } : {}), ...(input.revision === undefined ? {} : { revision: input.revision }) };
}

export function perceptionStructureFromRow(row: RegistryRow): PerceptionStructureRecord {
  const p = row.payload;
  return capturePerceptionStructure({ id: text(p.structureRevisionId ?? p.structure_revision_id ?? row.id, "PERCEPTION_REVISION_ID"),
    ...(typeof p.projectId === "string" ? { projectId: p.projectId } : row.projectId ? { projectId: row.projectId } : {}),
    machineId: text(p.machineId ?? p.machine_id, "PERCEPTION_MACHINE"), sourceGeneration: text(p.sourceGeneration ?? p.source_generation, "PERCEPTION_SOURCE_GENERATION"),
    schemaVersion: text(p.schemaVersion ?? p.schema_version, "PERCEPTION_SCHEMA"), labels: labels(p.labels),
    ...(typeof p.structureDigest === "string" ? { structureDigest: p.structureDigest } : {}), ...(typeof p.captureReceipt === "string" ? { captureReceipt: p.captureReceipt } : {}),
    createdAt: String(row.createdAt ?? p.createdAt ?? new Date(0).toISOString()), revision: row.revision });
}

export function scriptBindingFromRow(row: RegistryRow): ScriptBindingRecord {
  const p = row.payload;
  const structure = perceptionStructureRevision({ id: text(p.structureRevisionId ?? p.structure_revision_id, "PERCEPTION_REVISION_ID"),
    machineId: text(p.machineId ?? p.machine_id, "PERCEPTION_MACHINE"), sourceGeneration: text(p.sourceGeneration ?? p.source_generation, "PERCEPTION_SOURCE_GENERATION"),
    schemaVersion: text(p.schemaVersion ?? p.schema_version, "PERCEPTION_SCHEMA"), labels: labels(p.labels), structureDigest: text(p.structureDigest ?? p.structure_digest, "PERCEPTION_STRUCTURE_DIGEST"),
    createdAt: text(p.structureCreatedAt ?? p.createdAt ?? new Date(0).toISOString(), "PERCEPTION_CREATED_AT", 64) });
  return { ...bindRegisteredScript({ id: row.id, ...(typeof p.projectId === "string" ? { projectId: p.projectId } : row.projectId ? { projectId: row.projectId } : {}),
    scriptVersionId: text(p.scriptVersionId ?? p.script_version_id, "SCRIPT_VERSION"), entry: text(p.entry, "SCRIPT_ENTRY", 330), structure,
    requiredLabels: labels(p.requiredLabels ?? p.required_labels ?? []), verifiedBy: text(p.verifiedBy ?? p.verified_by, "PERCEPTION_VERIFIED_BY"),
    verifiedAt: text(p.verifiedAt ?? p.verified_at, "PERCEPTION_VERIFIED_AT", 64), ...(typeof p.receiptId === "string" ? { receiptId: p.receiptId } : {}), revision: row.revision }),
    structureDigest: structure.structureDigest };
}

export function projectPerceptionStructure(row: RegistryRow): Record<string, unknown> {
  const value = perceptionStructureFromRow(row);
  return { id: row.id, projectId: value.projectId ?? null, machineId: value.machineId, sourceGeneration: value.sourceGeneration,
    schemaVersion: value.schemaVersion, structureRevisionId: value.id, structureDigest: value.structureDigest, labels: [...value.labels],
    captureReceipt: value.captureReceipt ?? null, revision: row.revision ?? 1, createdAt: row.createdAt ?? value.createdAt, updatedAt: row.updatedAt ?? value.createdAt };
}
export function projectScriptBinding(row: RegistryRow): Record<string, unknown> {
  const value = scriptBindingFromRow(row);
  return { id: row.id, projectId: value.projectId ?? null, scriptVersionId: value.scriptVersionId, entry: value.entry, structureRevisionId: value.structureRevisionId,
    structureDigest: value.structureDigest, requiredLabels: [...value.requiredLabels], compatibilityDigest: value.compatibilityDigest, verifiedBy: value.verifiedBy,
    verifiedAt: value.verifiedAt, receiptId: value.receiptId ?? null, revision: row.revision ?? 1, createdAt: row.createdAt ?? value.verifiedAt, updatedAt: row.updatedAt ?? value.verifiedAt };
}
export function registryReceiptDigest(kind: "capture" | "binding", value: unknown): string { return digestBytes(canonicalBytes(["mao.operator-perception-registry/1", kind, value])); }

const rowFromDb = (row: Record<string, unknown>): RegistryRow => ({ id: String(row.id), status: row.status ? String(row.status) : undefined, revision: Number(row.revision ?? 1),
  projectId: row.project_id ? String(row.project_id) : undefined, createdAt: row.created_at ? String(row.created_at) : undefined, updatedAt: row.updated_at ? String(row.updated_at) : undefined, payload: decode(row.payload) });

export class OperatorPerceptionRegistry {
  private readonly clock: Clock;
  private readonly uuid: () => string;
  constructor(private readonly db: Database, private readonly options: PerceptionRegistryOptions = {}) { this.clock = options.clock ?? new SystemClock(); this.uuid = options.uuid ?? randomUuid; }
  private now() { return this.clock.now().toISOString(); }
  private allowed(principal: Principal, projectId?: string) { return !projectId || !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId)); }
  private async get(table: string, id: string): Promise<RegistryRow | undefined> { const row = await this.db.query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id=?`).get(id); return row ? rowFromDb(row) : undefined; }
  private async receipt(id: string, projectId: string | undefined, runId: string, step: string, payload: Record<string, unknown>) {
    const at = this.now();
    await this.db.query(insertIgnore(this.db.dialect ?? "sqlite", "mao_action_receipts", ["id", "project_id", "run_id", "step", "attempt", "effect_state", "output_digest", "payload", "created_at", "updated_at"], ["id"]))
      .run(id, projectId ?? null, runId, step, 1, "succeeded", registryReceiptDigest(step === "capture" ? "capture" : "binding", payload), JSON.stringify(payload), at, at);
    return id;
  }
  private async commandMeta(input: { projectId?: string; actorId: string; action: string; target: string; receiptId: string; payload: Record<string, unknown>; eventType: string }) {
    const at = this.now();
    const digest = registryReceiptDigest("binding", { action: input.action, target: input.target, payload: input.payload });
    await this.db.query(insertIgnore(this.db.dialect ?? "sqlite", "professor_audit_events", ["id", "project_id", "actor_id", "action", "target", "before_revision", "after_revision", "receipt_id", "digest", "payload", "created_at"], ["id"]))
      .run(`${input.receiptId}:audit`, input.projectId ?? null, input.actorId, input.action, input.target, null, 1, input.receiptId, digest, JSON.stringify(input.payload), at);
    await this.db.query(insertIgnore(this.db.dialect ?? "sqlite", "professor_development_outbox", ["id", "project_id", "event_type", "aggregate_id", "status", "payload", "created_at", "updated_at"], ["id"]))
      .run(`${input.receiptId}:outbox`, input.projectId ?? null, input.eventType, input.target, "pending", JSON.stringify({ ...input.payload, receiptId: input.receiptId, digest }), at, at);
  }
  async getStructure(id: string) { return this.get("operator_perception_structures", id); }
  async getBinding(id: string) { return this.get("operator_script_bindings", id); }
  async listStructures(machineId: string, projectId?: string) {
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM operator_perception_structures WHERE machine_id=?${projectId ? " AND project_id=?" : ""} ORDER BY updated_at DESC,id DESC LIMIT 100`).all(...(projectId ? [machineId, projectId] : [machineId]));
    return rows.map(rowFromDb);
  }
  async listBindings(scriptVersionId: string, projectId?: string) {
    const rows = await this.db.query<Record<string, unknown>>(`SELECT * FROM operator_script_bindings WHERE script_version_id=?${projectId ? " AND project_id=?" : ""} ORDER BY updated_at DESC,id DESC LIMIT 100`).all(...(projectId ? [scriptVersionId, projectId] : [scriptVersionId]));
    return rows.map(rowFromDb);
  }
  async capture(input: { machineId: string; principal: Principal; expectedMachineRevision?: number; operationId?: string; intent?: string }) {
    if (!this.options.host) throw new Error("PERCEPTION_CAPTURE_HOST_UNAVAILABLE");
    const requestedOperationId = input.operationId?.trim();
    if (requestedOperationId) {
      const prior = await this.db.query<Record<string, unknown>>("SELECT payload FROM mao_action_receipts WHERE id=?").get(`operator-perception:${input.machineId}:${requestedOperationId}`);
      const priorPayload = prior ? decode(prior.payload) : {};
      const priorStructureId = typeof priorPayload.structureRevisionId === "string" ? priorPayload.structureRevisionId : undefined;
      if (priorStructureId) {
        const priorStructure = await this.getStructure(priorStructureId);
        if (priorStructure) return { structure: projectPerceptionStructure(priorStructure), receiptId: `operator-perception:${input.machineId}:${requestedOperationId}`, duplicate: true };
      }
    }
    const captured = await this.options.host.capture(input);
    if (captured.machineId && captured.machineId !== input.machineId) throw new Error("PERCEPTION_MACHINE_MISMATCH");
    if (!captured.projectId) throw new Error("PERCEPTION_MACHINE_PROJECT_REQUIRED");
    if (!this.allowed(input.principal, captured.projectId)) throw new Error("FORBIDDEN_SCOPE");
    if (captured.machineRevision !== undefined && input.expectedMachineRevision !== undefined && captured.machineRevision !== input.expectedMachineRevision) throw new Error("PERCEPTION_REVISION_CONFLICT");
    const value = capturePerceptionStructure({ projectId: captured.projectId, machineId: input.machineId, sourceGeneration: captured.sourceGeneration,
      schemaVersion: captured.schemaVersion, labels: captured.labels, createdAt: this.now() });
    const existingRows = await this.listStructures(input.machineId, captured.projectId);
    const latestRanks = existingRows.map(row => Number(decode(row.payload).generationRank)).filter(Number.isFinite);
    const latestRank = latestRanks.length ? Math.max(...latestRanks) : Number.NaN;
    if (captured.generationRank !== undefined && Number.isFinite(latestRank) && captured.generationRank < latestRank) throw new Error("PERCEPTION_SOURCE_GENERATION_CONFLICT");
    const existing = existingRows.find(row => String(row.payload.structureRevisionId ?? row.payload.structure_revision_id ?? row.id) === value.id || String(row.payload.sourceGeneration ?? row.payload.source_generation) === value.sourceGeneration);
    if (existing) {
      const prior = perceptionStructureFromRow(existing);
      if (prior.structureDigest !== value.structureDigest) throw new Error("PERCEPTION_SOURCE_GENERATION_DRIFT");
      return { structure: projectPerceptionStructure(existing), receiptId: prior.captureReceipt ?? `perception-capture:${prior.id}`, duplicate: true };
    }
    const operationId = requestedOperationId || value.id;
    const receiptId = `operator-perception:${input.machineId}:${operationId}`;
    const payload = { projectId: captured.projectId, machineId: value.machineId, sourceGeneration: value.sourceGeneration, schemaVersion: value.schemaVersion,
      structureRevisionId: value.id, structureDigest: value.structureDigest, labels: [...value.labels], captureReceipt: receiptId, operationId,
      ...(captured.generationRank === undefined ? {} : { generationRank: captured.generationRank }),
      ...(input.intent === undefined ? {} : { intent: input.intent }), ...(captured.payload === undefined ? {} : { hostPayloadDigest: digestBytes(canonicalBytes(captured.payload)) }) };
    const at = this.now();
    await this.db.query(insertIgnore(this.db.dialect ?? "sqlite", "operator_perception_structures", ["id", "project_id", "machine_id", "source_generation", "schema_version", "structure_revision_id", "structure_digest", "labels", "capture_receipt", "payload", "created_at", "updated_at"], ["id"]))
      .run(value.id, captured.projectId ?? null, value.machineId, value.sourceGeneration, value.schemaVersion, value.id, value.structureDigest, JSON.stringify(value.labels), receiptId, JSON.stringify(payload), at, at);
    await this.receipt(receiptId, captured.projectId, `operator-perception:${value.machineId}:${operationId}`, "capture", payload);
    await this.commandMeta({ projectId: captured.projectId, actorId: input.principal.principalId ?? input.principal.professorId ?? input.principal.role ?? "host", action: "operator_perception.capture", target: value.id, receiptId, payload, eventType: "perception.structure.captured" });
    return { structure: projectPerceptionStructure({ id: value.id, projectId: captured.projectId, payload, createdAt: at, updatedAt: at, revision: 1 }), receiptId, duplicate: false };
  }
  async bind(input: { scriptVersionId: string; entry: string; structureRevisionId: string; requiredLabels: readonly string[]; verifiedBy: string; projectId?: string; operationId?: string }) {
    const structureRow = await this.get("operator_perception_structures", input.structureRevisionId);
    if (!structureRow) throw new Error("PERCEPTION_STRUCTURE_NOT_FOUND");
    const structure = perceptionStructureFromRow(structureRow);
    if (input.projectId && structure.projectId && input.projectId !== structure.projectId) throw new Error("PERCEPTION_MACHINE_PROJECT_MISMATCH");
    const operationId = input.operationId?.trim() || structure.id;
    const receiptId = `operator-perception:${input.scriptVersionId}:${operationId}`;
    const priorReceipt = await this.db.query<Record<string, unknown>>("SELECT id FROM mao_action_receipts WHERE id=?").get(receiptId);
    const binding = bindRegisteredScript({ projectId: structure.projectId, scriptVersionId: input.scriptVersionId, entry: input.entry, structure,
      requiredLabels: input.requiredLabels, verifiedBy: input.verifiedBy, verifiedAt: this.now(), receiptId });
    const payload = { projectId: binding.projectId, scriptVersionId: binding.scriptVersionId, entry: binding.entry, structureRevisionId: binding.structureRevisionId,
      structureDigest: binding.structureDigest, machineId: structure.machineId, sourceGeneration: structure.sourceGeneration, schemaVersion: structure.schemaVersion,
      labels: [...structure.labels], requiredLabels: [...binding.requiredLabels], compatibilityDigest: binding.compatibilityDigest, verifiedBy: binding.verifiedBy,
      verifiedAt: binding.verifiedAt, receiptId, bindingId: binding.id, operationId };
    const at = this.now();
    const prior = await this.get("operator_script_bindings", binding.id);
    await this.db.query(insertIgnore(this.db.dialect ?? "sqlite", "operator_script_bindings", ["id", "project_id", "script_version_id", "entry", "structure_revision_id", "compatibility_digest", "verified_by", "verified_at", "payload", "created_at", "updated_at"], ["id"]))
      .run(binding.id, binding.projectId ?? null, binding.scriptVersionId, binding.entry, binding.structureRevisionId, binding.compatibilityDigest, binding.verifiedBy, binding.verifiedAt, JSON.stringify(payload), at, at);
    await this.receipt(receiptId, binding.projectId, `operator-perception:${binding.scriptVersionId}:${binding.id}`, "bind", payload);
    await this.commandMeta({ projectId: binding.projectId, actorId: binding.verifiedBy, action: "operator_perception.bind", target: binding.id, receiptId, payload, eventType: "perception.binding.created" });
    const row = await this.get("operator_script_bindings", binding.id);
    return { binding: projectScriptBinding(row ?? { id: binding.id, projectId: binding.projectId, payload, revision: 1, createdAt: at, updatedAt: at }), receiptId, duplicate: Boolean(prior || priorReceipt) };
  }
}
