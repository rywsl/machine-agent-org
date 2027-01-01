import { canonicalBytes, clockTimestamp, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";
import { createProfessorRunSnapshot, resolveProfessorPrompt, snapshotMatches, type ProfessorRunSnapshot, type PromptLayer } from "./professor-domain";
import { resolveProfessorExecutionPolicy, type ProfessorExecutionIntent } from "./professor-execution-policy";
import { professorDevelopmentRepository, type PersistedEntity, type ProfessorDevelopmentRepository } from "./professor-development-store";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";

export type ProfessorRunStatus = "queued" | "running" | "paused" | "completed" | "failed" | "cancelled";
export type ProfessorRunInput = {
  professorId: string;
  task?: string;
  taskId?: string;
  projectId?: string;
  /** Optional trusted layers for in-process callers. HTTP callers must leave this empty. */
  promptLayers?: PromptLayer[];
  groupIds?: string[];
  repositoryId?: string;
  workItemId?: string;
  skillDigests?: string[];
  skillVersionIds?: string[];
  skillProvenanceDigests?: string[];
  toolBindingIds?: string[];
  toolPackRevision?: string;
  permissionDigest: string;
  effort: string;
  executionIntent?: ProfessorExecutionIntent;
  workItemType?: string;
  executionSource?: "foreman" | "professor" | "work-item" | "delegation" | "consultation" | "direct";
  subagentsEnabled?: boolean;
  allowAutonomousEscalation?: boolean;
  executionPolicyRevision?: string;
  executionPolicyReason?: string;
  effortSelection?: "highest_available" | "highest_without_subagent_tier" | "configured";
  codeRevisions?: Record<string, string>;
  workItemRevision?: string;
  environmentRevision?: string;
  input?: Record<string, unknown>;
};

export type ProfessorTurnContext = {
  runId: string;
  generation: number;
  snapshot: ProfessorRunSnapshot;
  prompt: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
};
export type ProfessorTurnResult = { output: unknown; artifacts?: string[]; usage?: Record<string, unknown> };
export type ProfessorExecutor = (context: ProfessorTurnContext) => Promise<ProfessorTurnResult>;
export type ProfessorExecutorResolver = (run: ProfessorRun, context: ProfessorTurnContext) => ProfessorExecutor | Promise<ProfessorExecutor>;

/**
 * Default host boundary used when an application has no Professor Harness
 * configured. It deliberately fails the run with a durable terminal receipt
 * instead of leaving the run queued forever or attempting a control-plane
 * model call. Deployments with an executor or resolver replace this boundary.
 */
export const unavailableProfessorExecutor: ProfessorExecutor = async () => {
  throw new Error("PROFESSOR_EXECUTOR_UNAVAILABLE");
};

export type ProfessorRun = {
  id?: string;
  professorId: string;
  task?: string;
  taskId?: string;
  projectId?: string;
  prompt: string;
  snapshot: ProfessorRunSnapshot;
  input: Record<string, unknown>;
  generation: number;
  status: ProfessorRunStatus;
  output?: unknown;
  artifacts?: string[];
  usage?: Record<string, unknown>;
  error?: string;
  receiptId?: string;
  parentRunId?: string;
  terminalAt?: string;
};

type RuntimeDatabase = StateDatabase | AsyncStateDatabase;
const terminal = new Set<ProfessorRunStatus>(["completed", "failed", "cancelled"]);
const active = new Set<ProfessorRunStatus>(["queued", "running", "paused"]);
const runtimeClock = new SystemClock();
const atNow = () => clockTimestamp(runtimeClock);
const asObject = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function promptLayerFromEntity(row: PersistedEntity): PromptLayer | undefined {
  const payload = asObject(row.payload);
  const scope = String(payload.scope ?? "") as PromptLayer["scope"];
  if (!["global", "group", "professor", "project", "repository", "work-item"].includes(scope)) return undefined;
  const body = typeof payload.body === "string" ? payload.body : typeof payload.text === "string" ? payload.text : "";
  const scopeId = typeof payload.scopeId === "string" ? payload.scopeId : typeof payload.scope_id === "string" ? payload.scope_id : undefined;
  const digest = typeof payload.digest === "string" ? payload.digest : "";
  if (!body.trim() || !digest.trim()) return undefined;
  return {
    id: row.id,
    scope,
    ...(scopeId ? { scopeId } : {}),
    body,
    digest,
    ...(typeof payload.version === "string" ? { version: payload.version } : {}),
    revision: Number(payload.revision ?? row.revision ?? 1),
    enabled: payload.enabled !== false && row.status !== "disabled",
    updatedBy: String(payload.updatedBy ?? payload.updated_by ?? "mao.host"),
    updatedAt: String(payload.updatedAt ?? payload.updated_at ?? row.updatedAt ?? new Date(0).toISOString()),
    ...(typeof payload.auditReceiptId === "string" ? { auditReceiptId: payload.auditReceiptId } : {}),
  };
}

/** Resolve host-owned prompt layers for a run. Caller-provided layers are only
 * used when no durable prompt rows match, which preserves direct in-process
 * tests and keeps HTTP from accepting prompt metadata supplied by a caller. */
export async function resolveProfessorPromptLayers(
  repository: ProfessorDevelopmentRepository,
  input: Pick<ProfessorRunInput, "professorId" | "projectId" | "taskId" | "workItemId" | "repositoryId" | "groupIds" | "promptLayers">,
): Promise<PromptLayer[]> {
  const professor = await repository.get("professor_agents", input.professorId);
  const professorPayload = professor?.payload ?? {};
  const groups = new Set<string>([
    ...(Array.isArray(input.groupIds) ? input.groupIds.filter((id): id is string => typeof id === "string") : []),
    ...(Array.isArray(professorPayload.groupIds) ? professorPayload.groupIds.filter((id): id is string => typeof id === "string") : []),
    ...(Array.isArray(professorPayload.group_ids) ? professorPayload.group_ids.filter((id): id is string => typeof id === "string") : []),
  ]);
  const workItemId = input.workItemId ?? input.taskId;
  const rows = await repository.list("professor_prompt_revisions");
  const selected = rows.map(promptLayerFromEntity).filter((layer): layer is PromptLayer => {
    if (!layer) return false;
    if (layer.scope === "global") return true;
    if (layer.scope === "group") return Boolean(layer.scopeId && groups.has(layer.scopeId));
    if (layer.scope === "professor") return layer.scopeId === input.professorId;
    if (layer.scope === "project") return Boolean(input.projectId && layer.scopeId === input.projectId);
    if (layer.scope === "repository") return Boolean(input.repositoryId && layer.scopeId === input.repositoryId);
    return Boolean(workItemId && layer.scopeId === workItemId);
  });
  const trustedInherited = (input.promptLayers ?? []).filter(layer => layer.id.startsWith("inherited:"));
  return selected.length ? [...selected, ...trustedInherited] : (input.promptLayers ?? []);
}

function parseRun(entity: PersistedEntity): ProfessorRun {
  const value = asObject(entity.payload) as Partial<ProfessorRun>;
  if (typeof value.professorId !== "string" || !value.snapshot || typeof value.snapshot !== "object") throw new Error("PROFESSOR_RUN_CORRUPT");
  return { ...value, id: entity.id, professorId: value.professorId, snapshot: value.snapshot as ProfessorRunSnapshot,
    prompt: typeof value.prompt === "string" ? value.prompt : "", input: asObject(value.input), generation: Number(value.generation ?? 1),
    status: (value.status as ProfessorRunStatus) ?? (entity.status as ProfessorRunStatus) ?? "queued" };
}

/** Durable Professor turn coordinator. Harness execution is injected so the control plane never calls an LLM directly. */
export class ProfessorRuntime {
  private readonly repository;
  private readonly controllers = new Map<string, AbortController>();
  private readonly now: () => string;
  constructor(private readonly db: RuntimeDatabase, options: { now?: () => string } = {}) {
    this.repository = professorDevelopmentRepository(db);
    this.now = options.now ?? atNow;
  }

  async start(input: ProfessorRunInput, options: { parentRunId?: string } = {}): Promise<ProfessorRun> {
    if (typeof input.professorId !== "string" || !input.professorId.trim()) throw new Error("PROFESSOR_ID_REQUIRED");
    if (input.promptLayers !== undefined && !Array.isArray(input.promptLayers)) throw new Error("PROFESSOR_PROMPT_LAYERS_INVALID");
    if (options.parentRunId) {
      const parent = await this.get(options.parentRunId);
      if (!parent) throw new Error("PROFESSOR_PARENT_RUN_NOT_FOUND");
      if (parent.snapshot.professorId !== input.professorId) throw new Error("PROFESSOR_SUBAGENT_OWNER_MISMATCH");
      if (parent.status === "cancelled" || parent.status === "failed") throw new Error("PROFESSOR_PARENT_RUN_NOT_ACTIVE");
    }
    const professor = await this.repository.get("professor_agents", input.professorId);
    const professorPayload = asObject(professor?.payload);
    // `executionIntent` is retained on the input type for compatibility with
    // older callers, but the host must derive policy from the trusted source,
    // task and work-item facts.  A direct caller must not be able to turn a
    // consultation into complex execution by asserting an intent value.
    const policy = resolveProfessorExecutionPolicy({
      source: input.executionSource,
      task: input.task,
      workItemType: input.workItemType,
      workItemId: input.workItemId ?? input.taskId,
      configuredEffort: typeof professorPayload.effort === "string" && professorPayload.effort.trim()
        ? professorPayload.effort
        : input.effort,
      professorSubagentsEnabled: typeof professorPayload.subagentsEnabled === "boolean"
        ? professorPayload.subagentsEnabled
        : input.subagentsEnabled,
    });
    const promptLayers = await resolveProfessorPromptLayers(this.repository, input);
    const resolved = resolveProfessorPrompt(promptLayers, this.now());
    const snapshot = createProfessorRunSnapshot({
      professorId: input.professorId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      promptDigest: resolved.digest,
      skillDigests: input.skillDigests ?? [],
      ...(input.skillVersionIds ? { skillVersionIds: input.skillVersionIds } : {}),
      ...(input.skillProvenanceDigests ? { skillProvenanceDigests: input.skillProvenanceDigests } : {}),
      promptLayerIds: resolved.layers.map(layer => layer.id),
      promptLayerRevisions: resolved.layers.map(layer => String(layer.revision)),
      promptLayerVersions: resolved.layers.map(layer => layer.version ?? `revision:${layer.revision}`),
      ...(input.toolBindingIds ? { toolBindingIds: input.toolBindingIds } : {}),
      ...(input.toolPackRevision ? { toolPackRevision: input.toolPackRevision } : {}),
      permissionDigest: input.permissionDigest,
      effort: policy.effort,
      executionIntent: policy.intent,
      subagentsEnabled: policy.subagentsEnabled,
      // These fields are host-owned policy output. Caller-provided copies are
      // deliberately ignored so an in-process caller cannot forge the run
      // lineage or silently disable the escalation boundary.
      allowAutonomousEscalation: policy.allowAutonomousEscalation,
      effortSelection: policy.effortSelection,
      executionPolicyRevision: policy.revision,
      executionPolicyReason: policy.reason,
      codeRevisions: input.codeRevisions ?? {},
      ...(input.workItemRevision ? { workItemRevision: input.workItemRevision } : {}),
      ...(input.environmentRevision ? { environmentRevision: input.environmentRevision } : {}),
      createdAt: this.now(),
    });
    const id = `prun-${randomUuid()}`;
    const value: ProfessorRun = { id, professorId: input.professorId, ...(input.task ? { task: input.task } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}), prompt: resolved.body, snapshot, input: input.input ?? {}, generation: 1, status: "queued", ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}) };
    await this.repository.saveProfessorRun({ id, status: "queued", revision: 1, payload: value as unknown as Record<string, unknown>, createdAt: this.now(), updatedAt: this.now() });
    await this.recordEvent(id, "queued", { professorId: input.professorId, generation: 1 });
    return { ...value };
  }

  async get(id: string): Promise<ProfessorRun | undefined> {
    const entity = await this.repository.get<ProfessorRun>("professor_runs", id);
    return entity ? parseRun(entity) : undefined;
  }

  async list(professorId?: string): Promise<ProfessorRun[]> {
    const rows = await this.repository.list<ProfessorRun>("professor_runs", professorId ? "professor_id=?" : "1=1", professorId ? [professorId] : []);
    return rows.map(parseRun);
  }

  async pause(id: string): Promise<ProfessorRun> {
    const run = await this.require(id);
    if (run.status === "queued" || run.status === "running") { run.status = "paused"; run.generation += 1; this.controllers.get(id)?.abort(new Error("PROFESSOR_TURN_PAUSED")); await this.persist(id, run); await this.recordEvent(id, "paused", { generation: run.generation }); }
    else if (run.status !== "paused") throw new Error("PROFESSOR_RUN_NOT_PAUSABLE");
    return run;
  }

  async resume(id: string): Promise<ProfessorRun> {
    const run = await this.require(id);
    if (run.status !== "paused") throw new Error("PROFESSOR_RUN_NOT_PAUSED");
    run.status = "queued"; run.generation += 1; await this.persist(id, run); await this.recordEvent(id, "resumed", { generation: run.generation }); return run;
  }

  async cancel(id: string): Promise<ProfessorRun> {
    const run = await this.require(id);
    if (terminal.has(run.status)) return run;
    this.controllers.get(id)?.abort(new Error("PROFESSOR_TURN_CANCELLED"));
    run.status = "cancelled"; run.generation += 1; run.receiptId = `receipt-${randomUuid()}`; run.terminalAt = this.now(); await this.persist(id, run); await this.recordEvent(id, "cancelled", { generation: run.generation, receiptId: run.receiptId }); return run;
  }

  async execute(id: string, executor: ProfessorExecutor): Promise<ProfessorRun> {
    const run = await this.require(id);
    if (terminal.has(run.status)) return run;
    if (run.status === "paused") throw new Error("PROFESSOR_RUN_PAUSED");
    const controller = new AbortController(); this.controllers.set(id, controller);
    const generation = run.generation;
    const leaseToken = `prlease-${randomUuid()}`;
    const claimId = `${id}:${generation}`;
    const leaseUntil = new Date(Date.parse(this.now()) + 5 * 60_000).toISOString();
    run.status = "running"; await this.persist(id, run); await this.recordEvent(id, "running", { generation, leaseToken }); await this.recordAudit(run, "run.running", generation, undefined);
    await this.repository.saveProfessorRunClaim({ id: claimId, status: "running", revision: generation, payload: { runId: id, generation, leaseToken, workerId: "professor-runtime", leaseUntil, status: "running" }, createdAt: this.now(), updatedAt: this.now() });
    try {
      const result = await executor({ runId: id, generation, snapshot: run.snapshot, prompt: run.prompt, input: run.input, signal: controller.signal });
      const latest = await this.require(id);
      if (latest.generation !== generation || latest.status === "cancelled" || latest.status === "paused") {
        await this.finishClaim(claimId, generation, leaseToken, "fenced", undefined);
        return latest;
      }
      latest.status = "completed"; latest.output = result.output; latest.artifacts = result.artifacts; latest.usage = result.usage; latest.receiptId = `receipt-${randomUuid()}`; latest.terminalAt = this.now(); await this.persist(id, latest); await this.finishClaim(claimId, generation, leaseToken, "completed", latest.receiptId); await this.recordEvent(id, "completed", { generation, receiptId: latest.receiptId }); await this.recordAudit(latest, "run.completed", generation, latest.receiptId); return latest;
    } catch (error) {
      const latest = await this.require(id); if (latest.generation !== generation || latest.status === "cancelled" || latest.status === "paused") { await this.finishClaim(claimId, generation, leaseToken, "fenced", undefined); return latest; }
      latest.status = "failed"; latest.error = error instanceof Error ? error.message : String(error); latest.receiptId = `receipt-${randomUuid()}`; latest.terminalAt = this.now(); await this.persist(id, latest); await this.finishClaim(claimId, generation, leaseToken, "failed", latest.receiptId); await this.recordEvent(id, "failed", { generation, receiptId: latest.receiptId, error: latest.error }); await this.recordAudit(latest, "run.failed", generation, latest.receiptId); return latest;
    } finally { this.controllers.delete(id); }
  }

  async spawnSubagent(parentRunId: string, input: Omit<ProfessorRunInput, "professorId" | "promptLayers" | "skillDigests" | "permissionDigest" | "effort" | "codeRevisions"> & { input?: Record<string, unknown> }): Promise<ProfessorRun> {
    const parent = await this.require(parentRunId);
    if (parent.snapshot.subagentsEnabled !== true) throw new Error("PROFESSOR_SUBAGENTS_DISABLED");
    await this.assertSubagentsBinding(parent.professorId);
    return this.start({ professorId: parent.professorId, task: input.task, taskId: input.taskId, projectId: input.projectId,
      promptLayers: [{ id: `inherited:${parentRunId}`, scope: "work-item", body: parent.prompt, digest: digestBytes(canonicalBytes(parent.prompt)), revision: parent.generation, enabled: true, updatedBy: parent.professorId, updatedAt: this.now() }],
      skillDigests: parent.snapshot.skillDigests, ...(parent.snapshot.toolBindingIds ? { toolBindingIds: parent.snapshot.toolBindingIds } : {}), ...(parent.snapshot.toolPackRevision ? { toolPackRevision: parent.snapshot.toolPackRevision } : {}), permissionDigest: parent.snapshot.permissionDigest, effort: parent.snapshot.effort,
      // A child is an implementation run created by the runtime itself. The
      // work-item classification keeps it in complex mode after the parent
      // intent is no longer accepted as a caller-owned policy hint.
      executionIntent: parent.snapshot.executionIntent ?? "complex_work", executionSource: "work-item", workItemType: "task", subagentsEnabled: true,
      codeRevisions: parent.snapshot.codeRevisions, workItemRevision: parent.snapshot.workItemRevision, environmentRevision: parent.snapshot.environmentRevision, input: input.input }, { parentRunId });
  }

  /** Create a new immutable run when a consultation discovers a complex problem. */
  async escalateToSubagents(parentRunId: string, reason: string, input: Partial<Pick<ProfessorRunInput, "task" | "taskId" | "projectId" | "input">> = {}): Promise<ProfessorRun> {
    const parent = await this.require(parentRunId);
    if (terminal.has(parent.status)) throw new Error("PROFESSOR_RUN_NOT_ESCALATABLE");
    if (parent.snapshot.subagentsEnabled === true) return parent;
    if (parent.snapshot.allowAutonomousEscalation === false) throw new Error("PROFESSOR_AUTONOMOUS_ESCALATION_DISABLED");
    await this.assertSubagentsBinding(parent.professorId);
    const normalizedReason = typeof reason === "string" && reason.trim() ? reason.trim() : "complexity discovered";
    const receiptId = `professor-escalation:${randomUuid()}`;
    const child = await this.start({
      professorId: parent.professorId,
      task: input.task ?? parent.task,
      taskId: input.taskId ?? parent.taskId,
      projectId: input.projectId ?? parent.projectId,
      skillDigests: parent.snapshot.skillDigests,
      ...(parent.snapshot.skillVersionIds ? { skillVersionIds: parent.snapshot.skillVersionIds } : {}),
      ...(parent.snapshot.skillProvenanceDigests ? { skillProvenanceDigests: parent.snapshot.skillProvenanceDigests } : {}),
      ...(parent.snapshot.toolBindingIds ? { toolBindingIds: parent.snapshot.toolBindingIds } : {}),
      ...(parent.snapshot.toolPackRevision ? { toolPackRevision: parent.snapshot.toolPackRevision } : {}),
      permissionDigest: parent.snapshot.permissionDigest,
      effort: parent.snapshot.effort,
      executionIntent: "complex_work",
      executionSource: "work-item",
      workItemType: "task",
      subagentsEnabled: true,
      allowAutonomousEscalation: true,
      executionPolicyReason: `${normalizedReason} [${receiptId}]`,
      codeRevisions: parent.snapshot.codeRevisions,
      workItemRevision: parent.snapshot.workItemRevision,
      environmentRevision: parent.snapshot.environmentRevision,
      input: { ...parent.input, ...(input.input ?? {}), escalationReceiptId: receiptId, escalationReason: normalizedReason },
    }, { parentRunId });
    await this.recordEvent(parentRunId, "execution.escalated", { generation: parent.generation, receiptId, childRunId: child.id, reason: normalizedReason });
    await this.recordAudit(parent, "run.execution.escalated", parent.generation, receiptId);
    return child;
  }

  async sendMessage(senderId: string, recipientId: string, body: unknown, options: { projectId?: string; idempotencyKey?: string } = {}) {
    if (!senderId || !recipientId || senderId === recipientId) throw new Error("PROFESSOR_MESSAGE_PARTICIPANTS_INVALID");
    const key = options.idempotencyKey?.trim();
    if (key) { const existing = (await this.repository.list("professor_messages", "payload LIKE ?", [`%${key}%`]))[0]; if (existing) return existing.payload; }
    const id = `pmsg-${randomUuid()}`;
    const value = { senderId, recipientId, body, ...(options.projectId ? { projectId: options.projectId } : {}), ...(key ? { idempotencyKey: key } : {}), status: "delivered", deliveredAt: this.now() };
    await this.repository.saveProfessorMessage({ id, status: "delivered", revision: 1, payload: value, createdAt: this.now(), updatedAt: this.now() });
    return value;
  }

  private async require(id: string) { const run = await this.get(id); if (!run) throw new Error("PROFESSOR_RUN_NOT_FOUND"); return run; }
  private async assertSubagentsBinding(professorId: string): Promise<void> {
    const professor = await this.repository.get("professor_agents", professorId);
    if (professor && typeof professor.payload.subagentsEnabled === "boolean" && professor.payload.subagentsEnabled === false) {
      throw new Error("PROFESSOR_SUBAGENTS_DISABLED");
    }
  }
  private async persist(id: string, run: ProfessorRun) { await this.repository.saveProfessorRun({ id, status: run.status, revision: run.generation, payload: run as unknown as Record<string, unknown>, updatedAt: this.now() }); }
  private async finishClaim(claimId: string, generation: number, leaseToken: string, status: string, terminalReceipt?: string) {
    const current = await this.repository.get("professor_run_claims", claimId);
    if (current && String(current.payload.leaseToken ?? "") !== leaseToken) return;
    await this.repository.saveProfessorRunClaim({ id: claimId, status, revision: generation, payload: { ...(current?.payload ?? {}), runId: claimId.split(":")[0], generation, leaseToken, workerId: "professor-runtime", leaseUntil: null, status, ...(terminalReceipt ? { terminalReceipt } : {}) }, createdAt: current?.createdAt ?? this.now(), updatedAt: this.now() });
  }
  private async recordAudit(run: ProfessorRun, action: string, revision: number, receiptId?: string) {
    const projectId = run.projectId;
    const payload = { runId: run.id, professorId: run.professorId, status: run.status, generation: run.generation, action, ...(receiptId ? { receiptId } : {}) };
    const digest = digestBytes(canonicalBytes(payload));
    await this.repository.saveProfessorAuditEvent({ id: `paudit-${randomUuid()}`, status: "recorded", revision, payload: { ...payload, projectId, actorId: run.professorId, target: run.id, beforeRevision: Math.max(0, revision - 1), afterRevision: revision, digest }, createdAt: this.now(), updatedAt: this.now() });
  }
  private async recordEvent(runId: string, eventType: string, payload: Record<string, unknown>) {
    await this.repository.saveProfessorRunEvent({ id: `pre-${randomUuid()}`, payload: { runId, eventType, ...payload }, createdAt: this.now() });
  }
}

export type ProfessorRuntimeWorkerOptions = {
  executor?: ProfessorExecutor;
  resolveExecutor?: ProfessorExecutorResolver;
  maxConcurrent?: number;
};

/**
 * Host-owned Professor scheduler. The control plane persists run state and
 * receipts, while the caller injects the actual Harness executor. This keeps
 * model/API calls out of the control plane and makes restart recovery explicit.
 */
export class ProfessorRuntimeWorker {
  private readonly active = new Map<string, Promise<ProfessorRun>>();
  private readonly waiting: string[] = [];
  private readonly queued = new Map<string, { promise: Promise<ProfessorRun>; resolve: (run: ProfessorRun) => void; reject: (error: unknown) => void }>();
  private readonly dispatching = new Map<string, Promise<ProfessorRun>>();
  private readonly maxConcurrent: number;
  private stopped = false;
  constructor(readonly runtime: ProfessorRuntime, private readonly options: ProfessorRuntimeWorkerOptions) {
    if (!options.executor && !options.resolveExecutor) throw new Error("PROFESSOR_EXECUTOR_REQUIRED");
    this.maxConcurrent = Number.isSafeInteger(options.maxConcurrent) && Number(options.maxConcurrent) > 0 ? Number(options.maxConcurrent) : 1;
  }

  async dispatch(runId: string): Promise<ProfessorRun> {
    const dispatching = this.dispatching.get(runId);
    if (dispatching) return dispatching;
    const task = this.dispatchInternal(runId);
    this.dispatching.set(runId, task);
    void task.finally(() => { if (this.dispatching.get(runId) === task) this.dispatching.delete(runId); });
    return task;
  }

  private async dispatchInternal(runId: string): Promise<ProfessorRun> {
    if (this.stopped) throw new Error("PROFESSOR_WORKER_STOPPED");
    const existing = this.active.get(runId);
    if (existing) return existing;
    const queued = this.queued.get(runId);
    if (queued) return queued.promise;
    const run = await this.runtime.get(runId);
    if (!run) throw new Error("PROFESSOR_RUN_NOT_FOUND");
    if (terminal.has(run.status) || run.status === "paused") return run;
    if (this.active.size >= this.maxConcurrent) {
      let resolve!: (value: ProfessorRun) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<ProfessorRun>((res, rej) => { resolve = res; reject = rej; });
      this.queued.set(runId, { promise, resolve, reject });
      this.waiting.push(runId);
      return promise;
    }
    return this.start(run);
  }

  async recover(): Promise<ProfessorRun[]> {
    const runs = await this.runtime.list();
    const recovered: ProfessorRun[] = [];
    for (const run of runs) {
      if (run.status === "running") {
        // A running run has no live controller after a worker restart. Fence
        // that generation, then enqueue a fresh generation for safe replay.
        await this.runtime.pause(run.id!);
        await this.runtime.resume(run.id!);
      }
      const current = await this.runtime.get(run.id!);
      if (current?.status === "queued") recovered.push(await this.dispatch(run.id!));
    }
    return Promise.all(recovered);
  }

  async drain(): Promise<void> {
    while (!this.stopped && this.active.size < this.maxConcurrent && this.waiting.length) {
      const id = this.waiting.shift()!;
      const queued = this.queued.get(id);
      if (!queued) continue;
      this.queued.delete(id);
      try {
        const run = await this.runtime.get(id);
        if (!run) throw new Error("PROFESSOR_RUN_NOT_FOUND");
        if (terminal.has(run.status) || run.status === "paused") queued.resolve(run);
        else this.start(run).then(queued.resolve, queued.reject);
      } catch (error) { queued.reject(error); }
    }
    if (this.active.size) await Promise.all([...this.active.values()]);
  }

  stop(): void {
    this.stopped = true;
    this.waiting.length = 0;
    for (const queued of this.queued.values()) queued.reject(new Error("PROFESSOR_WORKER_STOPPED"));
    this.queued.clear();
  }

  private start(run: ProfessorRun): Promise<ProfessorRun> {
    const runId = run.id!;
    const task = this.execute(run);
    this.active.set(runId, task);
    void task.finally(() => {
      if (this.active.get(runId) === task) this.active.delete(runId);
      void this.drain();
    });
    return task;
  }

  private async execute(run: ProfessorRun): Promise<ProfessorRun> {
    const executor = this.options.executor ?? (async (context: ProfessorTurnContext) => {
      const resolved = await this.options.resolveExecutor!(run, context);
      return resolved(context);
    });
    return this.runtime.execute(run.id!, executor);
  }
}

export function professorRunSnapshotStable(before: ProfessorRunSnapshot, after: ProfessorRunSnapshot): boolean { return snapshotMatches(before, after); }

