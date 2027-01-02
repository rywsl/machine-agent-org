import { canonicalBytes, clockTimestamp, digestBytes, randomUuid, SystemClock } from "./legacy/foundation";
import { createProfessorRunSnapshot, resolveProfessorPrompt, snapshotMatches, type ProfessorRunSnapshot, type PromptLayer } from "./professor-domain";
import { resolveProfessorExecutionPolicy, type ProfessorExecutionIntent } from "./professor-execution-policy";
import { professorDevelopmentRepository, type PersistedEntity, type ProfessorDevelopmentRepository } from "./professor-development-store";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { persistedDevelopmentWorkItem, withReviewTransaction } from "./human-lock-context";
import { workItemAutomationGate } from "./development-subscription-dispatcher";
import { professorToolBindingDigest, type ProfessorToolBinding } from "./professor-catalog";
import { getActivePlatformSettings, type PlatformLocale } from "./platform-settings";
import { deliverProfessorMessage } from "./professor-message-service";
import { dispatchDelegation, recordRunDelegation, recordRunProgress } from "./delegation-service";

export type ProfessorRunStatus = "queued" | "running" | "paused" | "completed" | "failed" | "cancelled" | "escalated";
export type ProfessorRunInput = {
  professorId: string;
  /** Host-derived assignment, never forwarded from an HTTP body. */
  claimId?: string;
  delegationId?: string;
  senderPrincipalId?: string;
  senderPrincipalKind?: string;
  senderRunId?: string;
  parentDelegationId?: string;
  dependencies?: { delegationId: string; replyId?: string; relation: string; artifactId?: string }[];
  requestId?: string;
  rootTaskId?: string;
  businessSystemId?: string;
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
  task?: string;
  repository?: ProfessorDevelopmentRepository;
  projectId?: string;
  professorId?: string;
  delegationId?: string;
  senderPrincipalId?: string;
  senderPrincipalKind?: string;
  leaseToken?: string;
  dispatchDelegation?: (id: string) => void | Promise<void>;
  snapshot: ProfessorRunSnapshot;
  prompt: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
};
export type ProfessorTurnResult = { output: unknown; originalBody?: string; artifacts?: string[]; usage?: Record<string, unknown> };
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
  delegationId?: string;
  senderPrincipalId?: string;
  senderPrincipalKind?: string;
  escalatedRunId?: string;
  parentRunId?: string;
  terminalAt?: string;
};

type RuntimeDatabase = StateDatabase | AsyncStateDatabase;
const terminal = new Set<ProfessorRunStatus>(["completed", "failed", "cancelled", "escalated"]);
const runtimeClock = new SystemClock();
const atNow = () => clockTimestamp(runtimeClock);
function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>) {
  if (typeof timer === "object" && timer) (timer as { unref?: () => void }).unref?.();
}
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
  promptLocale?: PlatformLocale,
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
  const selected = rows.map(row => {
    const layer = promptLayerFromEntity(row);
    if (!layer || professorPayload.kind !== "perf" || layer.id !== `prompt:${input.professorId}:1` ||
        layer.scopeId !== input.professorId || layer.revision !== 1) return layer;
    const localized = asObject(row.payload.translations);
    const source = asObject(localized["en-US"]);
    // An edited identity or a legacy prompt has its own body and remains authoritative.
    if (layer.body !== source.body || layer.digest !== source.digest) return layer;
    const locale = promptLocale ?? getActivePlatformSettings().promptLocale;
    const { body, digest } = asObject(localized[locale]);
    if (typeof body !== "string" || typeof digest !== "string" || digest !== digestBytes(canonicalBytes(["mao.professor-prompt/1", input.professorId, body]))) {
      throw new Error("PROFESSOR_PROMPT_TRANSLATION_INVALID");
    }
    return { ...layer, body, digest };
  }).filter((layer): layer is PromptLayer => {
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
  private readonly promptLocale: () => PlatformLocale;
  constructor(private readonly db: RuntimeDatabase, options: { now?: () => string; promptLocale?: () => PlatformLocale } = {}) {
    this.repository = professorDevelopmentRepository(db);
    this.now = options.now ?? atNow;
    this.promptLocale = options.promptLocale ?? (() => getActivePlatformSettings().promptLocale);
  }

  async start(input: ProfessorRunInput, options: { parentRunId?: string } = {}): Promise<ProfessorRun> {
    if (typeof input.professorId !== "string" || !input.professorId.trim()) throw new Error("PROFESSOR_ID_REQUIRED");
    if (input.promptLayers !== undefined && !Array.isArray(input.promptLayers)) throw new Error("PROFESSOR_PROMPT_LAYERS_INVALID");
    return this.update(async repo => {
      const work = await this.workContext(repo, input);
      const scoped = { ...input, ...work };
      if (options.parentRunId) {
        const row = await repo.get("professor_runs", options.parentRunId);
        if (!row) throw new Error("PROFESSOR_PARENT_RUN_NOT_FOUND");
        const parent = parseRun(row);
        if (parent.professorId !== input.professorId) throw new Error("PROFESSOR_SUBAGENT_OWNER_MISMATCH");
        if (parent.projectId !== scoped.projectId) throw new Error("FORBIDDEN_SCOPE");
        if (parent.status !== "queued" && parent.status !== "running") throw new Error("PROFESSOR_PARENT_RUN_NOT_ACTIVE");
        if (!parent.snapshot.subagentsEnabled) throw new Error("PROFESSOR_SUBAGENTS_DISABLED");
      }
      const tools = await repo.list("professor_tool_bindings", "professor_id=?", [input.professorId]);
      const enabledTools = tools.filter(row => row.status === "active" && row.payload.enabled === true && row.payload.status !== "disabled"
        && row.payload.professorId === input.professorId).map(row => row.payload as ProfessorToolBinding);
      const toolBindingIds = tools.length ? enabledTools.map(binding => `${binding.professorId}:${binding.toolId}`).sort() : input.toolBindingIds;
      const toolPackRevision = tools.length ? professorToolBindingDigest(enabledTools) : input.toolPackRevision;
      const professor = await repo.get("professor_agents", input.professorId);
      const professorPayload = asObject(professor?.payload);
      if (professorPayload.kind === "perf" && (professor?.status !== "active" || professorPayload.status !== "active")) {
        throw new Error("PROFESSOR_NOT_ACTIVE");
      }
      if (professorPayload.scope === "project" && professorPayload.projectId !== scoped.projectId) throw new Error("FORBIDDEN_SCOPE");
      if (options.parentRunId && professorPayload.subagentsEnabled === false) throw new Error("PROFESSOR_SUBAGENTS_DISABLED");
      // `executionIntent` is retained on the input type for compatibility with
      // older callers, but the host must derive policy from the trusted source,
      // task and work-item facts.  A direct caller must not be able to turn a
      // consultation into complex execution by asserting an intent value.
      const policy = resolveProfessorExecutionPolicy({
        professorKind: professorPayload.kind,
        source: input.executionSource,
        task: input.task,
        workItemType: scoped.workItemType,
        workItemId: scoped.workItemId,
        configuredEffort: typeof professorPayload.effort === "string" && professorPayload.effort.trim()
          ? professorPayload.effort
          : input.effort,
        professorSubagentsEnabled: typeof professorPayload.subagentsEnabled === "boolean"
          ? professorPayload.subagentsEnabled
          : undefined,
      });
      const promptLocale = professorPayload.kind === "perf" ? this.promptLocale() : undefined;
      const promptLayers = await resolveProfessorPromptLayers(repo, scoped, promptLocale);
      const resolved = resolveProfessorPrompt(promptLayers, this.now());
      const snapshot = createProfessorRunSnapshot({
        professorId: input.professorId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(scoped.workItemId ? { workItemId: scoped.workItemId } : {}),
        ...(scoped.claimId ? { claimId: scoped.claimId } : {}),
        humanLockIds: work.humanLockIds,
        humanLockSnapshotDigest: work.humanLockSnapshotDigest,
        promptDigest: resolved.digest,
        ...(promptLocale ? { promptLocale } : {}),
        skillDigests: input.skillDigests ?? [],
        ...(input.skillVersionIds ? { skillVersionIds: input.skillVersionIds } : {}),
        ...(input.skillProvenanceDigests ? { skillProvenanceDigests: input.skillProvenanceDigests } : {}),
        promptLayerIds: resolved.layers.map(layer => layer.id),
        promptLayerRevisions: resolved.layers.map(layer => String(layer.revision)),
        promptLayerVersions: resolved.layers.map(layer => layer.version ?? `revision:${layer.revision}`),
        ...(toolBindingIds ? { toolBindingIds } : {}),
        ...(toolPackRevision ? { toolPackRevision } : {}),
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
        ...(scoped.workItemRevision ? { workItemRevision: scoped.workItemRevision } : {}),
        ...(input.environmentRevision ? { environmentRevision: input.environmentRevision } : {}),
        createdAt: this.now(),
      });
      const id = `prun-${randomUuid()}`;
      const value: ProfessorRun = { id, professorId: input.professorId, ...(input.task ? { task: input.task } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(scoped.projectId ? { projectId: scoped.projectId } : {}), prompt: resolved.body, snapshot, input: input.input ?? {}, generation: 1, status: "queued", ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}) };
      const at = this.now();
      Object.assign(value, await recordRunDelegation(repo, value, scoped, at));
      await this.persist(repo, value);
      await this.recordEvent(repo, id, "queued", { professorId: input.professorId, generation: 1, delegationId: value.delegationId });
      return value;
    });
  }

  /** Resolve board identity and lock state only from durable host records. */
  private async workContext(repo: ProfessorDevelopmentRepository,
    input: Pick<ProfessorRunInput, "professorId" | "projectId" | "workItemId" | "taskId" | "workItemRevision" | "claimId">, runId?: string) {
    const id = input.workItemId ?? input.taskId;
    const item = id ? await repo.get("development_work_items", id) : undefined;
    if (!item) {
      if (input.claimId) throw new Error("PROFESSOR_CLAIM_TARGET_MISSING");
      return {};
    }
    const boardItem = persistedDevelopmentWorkItem(item);
    const { projectId, type: workItemType, revision } = boardItem;
    const workItemRevision = String(revision);
    if (!projectId || (input.projectId && input.projectId !== projectId)) throw new Error("FORBIDDEN_SCOPE");
    if (input.workItemRevision && String(input.workItemRevision) !== workItemRevision) throw new Error("PROFESSOR_WORK_ITEM_STALE");
    const claim = input.claimId ? await repo.get("development_work_item_claims", input.claimId) : undefined;
    const at = this.now();
    if (input.claimId && (!claim || claim.status !== (runId ? "dispatched" : "claimed")
      || claim.payload.workItemId !== id || claim.payload.projectId !== projectId
      || String(claim.payload.workItemRevision) !== workItemRevision
      || (claim.payload.professorId && claim.payload.professorId !== input.professorId)
      || (runId && claim.payload.runId !== runId)
      || !claim.payload.leaseToken || !(Date.parse(String(claim.payload.leaseUntil ?? claim.payload.expiresAt)) > Date.parse(at)))) {
      throw new Error("PROFESSOR_CLAIM_STALE");
    }
    const lock = await workItemAutomationGate(repo, boardItem, at, claim?.payload.subscriptionId as string | undefined);
    if (claim) {
      if (lock.reason) throw new Error(lock.reason);
      if (claim.payload.humanLockSnapshotDigest !== lock.snapshotDigest) throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
    }
    return { projectId, workItemId: item.id, workItemType, workItemRevision,
      humanLockSnapshotDigest: lock.snapshotDigest, humanLockIds: lock.matchedLocks.map(rule => rule.lockId) };
  }
  async get(id: string): Promise<ProfessorRun | undefined> {
    const entity = await this.repository.get<ProfessorRun>("professor_runs", id);
    return entity ? parseRun(entity) : undefined;
  }

  async list(professorId?: string): Promise<ProfessorRun[]> {
    const rows = await this.repository.list<ProfessorRun>("professor_runs", professorId ? "professor_id=?" : "1=1", professorId ? [professorId] : []);
    return rows.map(parseRun);
  }

  async pause(id: string) { return this.control(id, "paused"); }
  async resume(id: string) { return this.control(id, "queued"); }
  async cancel(id: string, expectedGeneration?: number, onCancelled?: (repo: ProfessorDevelopmentRepository) => Promise<void>) {
    return this.control(id, "cancelled", expectedGeneration, onCancelled);
  }

  private async control(id: string, target: "paused" | "queued" | "cancelled", expectedGeneration?: number,
    onCancelled?: (repo: ProfessorDevelopmentRepository) => Promise<void>) {
    const updated = await this.update(async repo => {
      const run = await this.require(id, repo);
      if (expectedGeneration !== undefined && expectedGeneration !== run.generation) throw new Error("DELEGATION_GENERATION_CONFLICT");
      if (target === "cancelled" && terminal.has(run.status)) {
        await onCancelled?.(repo);
        return run;
      }
      if (target === "paused" && run.status === target) return run;
      if (target === "paused" && run.status !== "running" && run.status !== "queued") throw new Error("PROFESSOR_RUN_NOT_PAUSABLE");
      if (target === "queued" && run.status !== "paused") throw new Error("PROFESSOR_RUN_NOT_PAUSED");
      if (target === "queued" && run.error === "PROFESSOR_CLAIM_RECONCILE_REQUIRED") throw new Error(run.error);
      if (run.status === "running") await this.finishClaim(repo, run, "fenced");
      run.status = target;
      run.generation++;
      if (target === "cancelled") {
        run.receiptId = `receipt-${randomUuid()}`;
        run.terminalAt = this.now();
      }
      await this.progress(repo, run, target === "queued" ? "resumed" : target);
      await onCancelled?.(repo);
      return run;
    });
    if (target !== "queued") this.controllers.get(id)?.abort(new Error(`PROFESSOR_TURN_${target.toUpperCase()}`));
    return updated;
  }

  /** Recheck the observed generation and lease inside the same transaction
   * that fences an abandoned turn. A live heartbeat or user pause wins. */
  async recoverRunning(observed: ProfessorRun) {
    return this.update(async repo => {
      const run = await this.require(observed.id!, repo);
      if (run.status !== "running" || run.generation !== observed.generation) return 0;
      const claim = await repo.get("professor_run_claims", `${run.id}:${run.generation}`);
      const remaining = Date.parse(String(claim?.payload.leaseUntil)) - Date.parse(this.now());
      if (claim?.payload.status === "running" && remaining > 0) return remaining;
      if (run.snapshot.claimId) {
        // A board turn can already have changed code or submitted artifacts.
        // Losing its lease is not proof that those effects did not happen.
        const error = "PROFESSOR_CLAIM_RECONCILE_REQUIRED";
        const receiptId = `receipt-${randomUuid()}`;
        await this.finishClaim(repo, { ...run, receiptId }, "unknown");
        await this.progress(repo, { ...run, status: "paused", generation: run.generation + 1, error, receiptId },
          "paused", { error, claimId: run.snapshot.claimId });
        return 0;
      }
      await this.finishClaim(repo, run, "fenced");
      await this.progress(repo, { ...run, status: "paused", generation: run.generation + 1 }, "paused");
      await this.progress(repo, { ...run, status: "queued", generation: run.generation + 2 }, "resumed");
      return 0;
    });
  }

  async execute(id: string, executor: ProfessorExecutor, dispatch?: ProfessorTurnContext["dispatchDelegation"]): Promise<ProfessorRun> {
    const leaseToken = `prlease-${randomUuid()}`;
    let expectedGeneration: number | undefined;
    const run = await this.update(async repo => {
      const current = await this.require(id, repo);
      expectedGeneration ??= current.generation;
      if (terminal.has(current.status) || current.generation !== expectedGeneration) return current;
      if (current.status === "paused") throw new Error("PROFESSOR_RUN_PAUSED");
      if (current.status !== "queued") throw new Error("PROFESSOR_RUN_ALREADY_CLAIMED");
      const generation = current.generation;
      const at = this.now();
      const leaseUntil = new Date(Date.parse(at) + 5 * 60_000).toISOString();
      current.status = "running";
      await repo.saveProfessorRunClaim({ id: `${id}:${generation}`, status: "running", revision: generation,
        payload: { runId: id, generation, leaseToken, workerId: "professor-runtime", leaseUntil, status: "running" },
        createdAt: at, updatedAt: at });
      await this.progress(repo, current, "running", { leaseToken });
      return current;
    });
    if (terminal.has(run.status) || run.generation !== expectedGeneration) return run;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const generation = run.generation;
    const heartbeat = setInterval(() => {
      void this.update(async repo => {
        const claim = await this.assertLease(repo, run, leaseToken);
        const at = this.now();
        const leaseUntil = new Date(Date.parse(at) + 5 * 60_000).toISOString();
        await repo.saveProfessorRunClaim({ ...claim, payload: { ...claim.payload, leaseUntil }, updatedAt: at });
      }).catch(error => controller.abort(error));
    }, 60_000);
    unrefTimer(heartbeat);
    let result: ProfessorTurnResult | undefined;
    let failure: string | undefined;
    try {
      if (run.snapshot.promptLocale) {
        const active = await this.repository.get("professor_agents", run.professorId);
        if (active?.status !== "active" || active.payload.status !== "active") throw new Error("PROFESSOR_NOT_ACTIVE");
        if (active.payload.scope === "project" && active.payload.projectId !== run.projectId) throw new Error("FORBIDDEN_SCOPE");
      }
      if (run.snapshot.subagentsEnabled) await this.assertSubagentsBinding(run.professorId);
      if (run.snapshot.claimId) {
        const current = await this.workContext(this.repository, { ...run.snapshot, projectId: run.projectId }, id);
        if (current.humanLockSnapshotDigest !== run.snapshot.humanLockSnapshotDigest) throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
      }
      result = await executor({ runId: id, generation, repository: this.repository, dispatchDelegation: dispatch,
        projectId: run.projectId, professorId: run.professorId, task: run.task, delegationId: run.delegationId, leaseToken,
        senderPrincipalId: run.senderPrincipalId, senderPrincipalKind: run.senderPrincipalKind,
        snapshot: run.snapshot, prompt: run.prompt, input: run.input, signal: controller.signal });
      controller.signal.throwIfAborted();
      const output = asObject(result.output);
      if (output.kind === "professor.escalate") {
        if (output.runId !== id || output.generation !== generation || typeof output.reason !== "string" ||
            Object.keys(output).some(key => !["kind", "reason", "generation", "runId"].includes(key))) {
          throw new Error("PROFESSOR_ESCALATION_INVALID");
        }
        await this.escalateToSubagents(id, output.reason, { generation, leaseToken, result });
        return await this.require(id);
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      clearInterval(heartbeat);
      if (this.controllers.get(id) === controller) this.controllers.delete(id);
    }
    return this.update(async repo => {
      const latest = await this.require(id, repo);
      if (latest.generation !== generation || latest.status !== "running") return latest;
      await this.assertLease(repo, latest, leaseToken);
      latest.status = failure === undefined ? "completed" : "failed";
      if (failure !== undefined) latest.error = failure;
      else latest.output = result?.output;
      latest.artifacts = result?.artifacts;
      latest.usage = result?.usage;
      latest.receiptId = `receipt-${randomUuid()}`;
      latest.terminalAt = this.now();
      await this.finishClaim(repo, latest, latest.status);
      await this.progress(repo, latest, latest.status, { error: latest.error, usage: latest.usage }, result?.originalBody);
      return latest;
    });
  }

  async spawnSubagent(parentRunId: string, input: Omit<ProfessorRunInput, "professorId" | "promptLayers" | "skillDigests" | "permissionDigest" | "effort" | "codeRevisions"> & { input?: Record<string, unknown> }): Promise<ProfessorRun> {
    const parent = await this.require(parentRunId);
    if (parent.snapshot.subagentsEnabled !== true) throw new Error("PROFESSOR_SUBAGENTS_DISABLED");
    await this.assertSubagentsBinding(parent.professorId);
    if (input.projectId && input.projectId !== parent.projectId) throw new Error("FORBIDDEN_SCOPE");
    return this.start({ professorId: parent.professorId, task: input.task, taskId: input.taskId, projectId: parent.projectId,
      senderPrincipalId: parent.professorId, senderPrincipalKind: "professor", senderRunId: parentRunId, parentDelegationId: parent.delegationId,
      promptLayers: [{ id: `inherited:${parentRunId}`, scope: "work-item", body: parent.prompt, digest: digestBytes(canonicalBytes(parent.prompt)), revision: parent.generation, enabled: true, updatedBy: parent.professorId, updatedAt: this.now() }],
      skillDigests: parent.snapshot.skillDigests, ...(parent.snapshot.toolBindingIds ? { toolBindingIds: parent.snapshot.toolBindingIds } : {}), ...(parent.snapshot.toolPackRevision ? { toolPackRevision: parent.snapshot.toolPackRevision } : {}), permissionDigest: parent.snapshot.permissionDigest, effort: parent.snapshot.effort,
      // A child is an implementation run created by the runtime itself. The
      // work-item classification keeps it in complex mode after the parent
      // intent is no longer accepted as a caller-owned policy hint.
      executionIntent: parent.snapshot.executionIntent ?? "complex_work", executionSource: "work-item", workItemType: "task", subagentsEnabled: true,
      codeRevisions: parent.snapshot.codeRevisions, workItemRevision: parent.snapshot.workItemRevision, environmentRevision: parent.snapshot.environmentRevision, input: input.input }, { parentRunId });
  }

  /** Atomically transfer the same delegation to one new immutable execution.
   * The requester controls only its reason, never project, task, inputs or privileges. */
  async escalateToSubagents(parentRunId: string, reason: string,
    options: { generation?: number; leaseToken?: string; result?: ProfessorTurnResult } = {}): Promise<ProfessorRun> {
    const normalized = typeof reason === "string" ? reason.trim() : "";
    if (!normalized || normalized.length > 1500) throw new Error("PROFESSOR_ESCALATION_REASON_INVALID");
    const child = await this.update(async repo => {
      const parent = await this.require(parentRunId, repo);
      if (options.generation !== undefined && options.generation !== parent.generation) throw new Error("PROFESSOR_GENERATION_STALE");
      if (parent.status === "escalated" && parent.escalatedRunId) return this.require(parent.escalatedRunId, repo);
      if (parent.status !== "queued" && parent.status !== "running" || parent.snapshot.subagentsEnabled) {
        throw new Error("PROFESSOR_RUN_NOT_ESCALATABLE");
      }
      if (options.leaseToken) await this.assertLease(repo, parent, options.leaseToken);
      await this.assertSubagentsBinding(parent.professorId, repo);
      if (parent.snapshot.allowAutonomousEscalation !== true) throw new Error("PROFESSOR_AUTONOMOUS_ESCALATION_DISABLED");
      const receiptId = `professor-escalation:${randomUuid()}`;
      const at = this.now();
      const policy = resolveProfessorExecutionPolicy({ source: "work-item", configuredEffort: parent.snapshot.effort });
      const snapshot = createProfessorRunSnapshot({
        ...parent.snapshot, createdAt: at, executionIntent: policy.intent, executionPolicyReason: `${normalized} [${receiptId}]`,
        executionPolicyRevision: policy.revision, subagentsEnabled: true, effortSelection: policy.effortSelection,
      });
      const next: ProfessorRun = {
        ...parent, id: `prun-${randomUuid()}`, generation: parent.generation + 1, parentRunId, snapshot, status: "queued",
        input: { ...parent.input, escalationReceiptId: receiptId, escalationReason: normalized },
      };
      if (parent.status === "running") await this.finishClaim(repo, { ...parent, receiptId }, "escalated");
      Object.assign(parent, { status: "escalated", escalatedRunId: next.id, terminalAt: at, receiptId,
        artifacts: options.result?.artifacts, usage: options.result?.usage });
      await this.persist(repo, parent);
      await this.recordEvent(repo, parentRunId, "execution.escalated", { generation: parent.generation, receiptId,
        childRunId: next.id, reason: normalized, usage: parent.usage, snapshotDigest: snapshot.snapshotDigest });
      await this.recordAudit(repo, parent, "run.execution.escalated");
      Object.assign(next, await recordRunDelegation(repo, next, {
        professorId: parent.professorId, projectId: parent.projectId, delegationId: parent.delegationId,
        task: parent.task, taskId: parent.taskId, permissionDigest: snapshot.permissionDigest, effort: snapshot.effort,
        senderPrincipalId: parent.senderPrincipalId, senderPrincipalKind: parent.senderPrincipalKind,
      }, at));
      await this.persist(repo, next);
      await this.recordEvent(repo, next.id!, "queued", { generation: next.generation, parentRunId, receiptId, delegationId: next.delegationId });
      return next;
    });
    this.controllers.get(parentRunId)?.abort(new Error("PROFESSOR_TURN_ESCALATED"));
    return child;
  }

  async sendMessage(senderId: string, recipientId: string, body: unknown, options: { projectId?: string; idempotencyKey?: string } = {}) {
    return deliverProfessorMessage(this.repository, {
      role: senderId === "foreman" ? "foreman" : "professor", principalId: senderId, professorId: senderId,
    }, recipientId, body, { ...options, now: this.now() });
  }

  async dispatchDelegation(id: string, worker: ProfessorRuntimeWorker) {
    await dispatchDelegation(this.repository, id, this, worker);
  }

  /** Only retry the local, side-effect-free transaction plan. The Harness turn
   * is outside this callback, so a competing pause or escalation cannot replay it. */
  private async update<T>(work: (repo: ProfessorDevelopmentRepository) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await withReviewTransaction(this.repository, work); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "COMMAND_REVISION_CONFLICT" || attempt >= 2) throw error;
      }
    }
  }

  private async require(id: string, repo = this.repository) {
    const row = await repo.get("professor_runs", id);
    if (!row) throw new Error("PROFESSOR_RUN_NOT_FOUND");
    return parseRun(row);
  }

  private async assertSubagentsBinding(professorId: string, repo = this.repository): Promise<void> {
    const professor = await repo.get("professor_agents", professorId);
    if (professor?.payload.subagentsEnabled === false) throw new Error("PROFESSOR_SUBAGENTS_DISABLED");
  }

  private async persist(repo: ProfessorDevelopmentRepository, run: ProfessorRun) {
    await repo.saveProfessorRun({ id: run.id!, status: run.status, revision: run.generation, payload: run, updatedAt: this.now() });
  }

  private async assertLease(repo: ProfessorDevelopmentRepository, run: ProfessorRun, token: string) {
    const claim = await repo.get("professor_run_claims", `${run.id}:${run.generation}`);
    if (!claim || claim.payload.leaseToken !== token || claim.payload.status !== "running" ||
      !(Date.parse(String(claim.payload.leaseUntil)) > Date.parse(this.now()))) throw new Error("PROFESSOR_RUN_LEASE_STALE");
    return claim;
  }

  private async finishClaim(repo: ProfessorDevelopmentRepository, run: ProfessorRun, status: string) {
    const claim = await repo.get("professor_run_claims", `${run.id}:${run.generation}`);
    if (!claim) return;
    await repo.saveProfessorRunClaim({ ...claim, status, payload: { ...claim.payload, status, leaseUntil: null,
      ...(run.receiptId ? { terminalReceipt: run.receiptId } : {}) }, updatedAt: this.now() });
  }

  private async progress(repo: ProfessorDevelopmentRepository, run: ProfessorRun, eventType: string,
    extra: Record<string, unknown> = {}, originalBody?: string) {
    await this.persist(repo, run);
    await this.recordEvent(repo, run.id!, eventType, { generation: run.generation, delegationId: run.delegationId,
      receiptId: run.receiptId, ...extra });
    await this.recordAudit(repo, run, `run.${eventType}`);
    if (run.delegationId) await recordRunProgress(repo, run, this.now(), originalBody);
  }

  private async recordAudit(repo: ProfessorDevelopmentRepository, run: ProfessorRun, action: string) {
    const revision = run.generation;
    const payload = { runId: run.id, professorId: run.professorId, status: run.status, generation: revision, action,
      ...(run.receiptId ? { receiptId: run.receiptId } : {}) };
    const digest = digestBytes(canonicalBytes(payload));
    await repo.saveProfessorAuditEvent({ id: `paudit-${randomUuid()}`, status: "recorded", revision,
      payload: { ...payload, projectId: run.projectId, actorId: run.professorId, target: run.id,
        beforeRevision: Math.max(0, revision - 1), afterRevision: revision, digest }, createdAt: this.now(), updatedAt: this.now() });
  }

  private async recordEvent(repo: ProfessorDevelopmentRepository, runId: string, eventType: string, payload: Record<string, unknown>) {
    await repo.saveProfessorRunEvent({ id: `pre-${randomUuid()}`, payload: { runId, eventType, ...payload }, createdAt: this.now() });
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
  private recoveryTimer?: ReturnType<typeof setTimeout>;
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
    const task = this.dispatchInternal(runId).then(async run => {
      // Resume may arrive while a cancelled generation is still unwinding.
      // Its original caller and the resume caller share this dispatch promise.
      while (run.status === "queued" && !this.stopped) run = await this.dispatchInternal(runId);
      if (run.status === "escalated" && run.escalatedRunId && run.escalatedRunId !== runId) return this.dispatch(run.escalatedRunId);
      return run;
    });
    this.dispatching.set(runId, task);
    const cleanup = () => { if (this.dispatching.get(runId) === task) this.dispatching.delete(runId); };
    void task.then(cleanup, cleanup);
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
    let nextCheck = Number.POSITIVE_INFINITY;
    for (const run of runs) {
      if (run.status === "running") {
        const remaining = await this.runtime.recoverRunning(run);
        if (remaining > 0) {
          if (!this.active.has(run.id!)) nextCheck = Math.min(nextCheck, remaining);
          continue;
        }
      }
      const current = await this.runtime.get(run.id!);
      if (current?.status === "queued") recovered.push(await this.dispatch(run.id!));
    }
    if (!this.stopped && Number.isFinite(nextCheck)) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = setTimeout(() => { void this.recover().catch(() => undefined); }, nextCheck + 1);
      unrefTimer(this.recoveryTimer);
    }
    return recovered;
  }

  async drain(): Promise<void> {
    // dispatch() registers its promise before the initial durable read. Await
    // that promise as well as successors scheduled from inside another turn.
    while (this.dispatching.size) await Promise.all([...this.dispatching.values()]);
  }

  private async pump(): Promise<void> {
    while (!this.stopped && this.active.size < this.maxConcurrent && this.waiting.length) {
      const id = this.waiting.shift()!;
      const queued = this.queued.get(id);
      if (!queued) continue;
      try {
        const run = await this.runtime.get(id);
        if (this.stopped || !this.queued.delete(id)) continue;
        if (!run) throw new Error("PROFESSOR_RUN_NOT_FOUND");
        if (this.active.size >= this.maxConcurrent) {
          this.queued.set(id, queued);
          this.waiting.unshift(id);
          return;
        }
        if (terminal.has(run.status) || run.status === "paused") queued.resolve(run);
        else this.start(run).then(queued.resolve, queued.reject);
      } catch (error) { this.queued.delete(id); queued.reject(error); }
    }
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.recoveryTimer);
    this.waiting.length = 0;
    for (const queued of this.queued.values()) queued.reject(new Error("PROFESSOR_WORKER_STOPPED"));
    this.queued.clear();
  }

  private start(run: ProfessorRun): Promise<ProfessorRun> {
    const runId = run.id!;
    const task = this.execute(run);
    this.active.set(runId, task);
    const cleanup = () => {
      if (this.active.get(runId) === task) this.active.delete(runId);
      void this.pump();
    };
    void task.then(cleanup, cleanup);
    return task;
  }

  private async execute(run: ProfessorRun): Promise<ProfessorRun> {
    const executor = this.options.executor ?? (async (context: ProfessorTurnContext) => {
      const resolved = await this.options.resolveExecutor!(run, context);
      return resolved(context);
    });
    return this.runtime.execute(run.id!, executor, id => this.runtime.dispatchDelegation(id, this));
  }
}

export function professorRunSnapshotStable(before: ProfessorRunSnapshot, after: ProfessorRunSnapshot): boolean { return snapshotMatches(before, after); }

