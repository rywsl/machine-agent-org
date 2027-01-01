import { canonicalBytes, digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { assertActionPermission, transitionActionRun, validateActionDefinition, type ActionRun, type ActionActorRole, type ActionStep, type MaoActionDefinition } from "./mao-actions";
import { professorDevelopmentRepository, type PersistedEntity, type ProfessorDevelopmentRepository } from "./professor-development-store";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { validateInlineSchema } from "../mrl/factory/schema";

export type ActionStepResult = {
  stepId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
};
export type ActionStepRunner = (step: ActionStep, context: { runId: string; projectId: string; environment: string; signal?: AbortSignal }) => Promise<ActionStepResult>;
export type ActionStartOptions = {
  actor: ActionActorRole;
  productionApproved?: boolean;
  boundOperator?: boolean;
  repositoryRevisions?: Record<string, string>;
  input?: unknown;
  runId?: string;
};
export type ActionExecuteOptions = { signal?: AbortSignal; runner?: ActionStepRunner };
export type ActionRuntimeDatabase = StateDatabase | AsyncStateDatabase;

const clockDefault = new SystemClock();
const nowIso = (clock: Clock) => clock.now().toISOString();
const inputDigest = (value: unknown) => digestBytes(canonicalBytes(value ?? {}));
const receiptId = (uuid: () => string) => `action-receipt-${uuid()}`;

function safeText(value: unknown, secrets: readonly string[] = []): string {
  let text = value instanceof Error ? value.message : String(value ?? "");
  for (const secret of secrets) if (secret.length > 0) text = text.split(secret).join("[REDACTED]");
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 2000);
}

function schemaError(stepId: string, errors: Array<{ path: string; message: string }>): Error {
  const detail = errors.slice(0, 3).map(item => `${item.path || "$"} ${item.message}`).join("; ");
  return new Error(`MAO_ACTION_SCHEMA_DRIFT:${stepId}${detail ? `:${detail}` : ""}`);
}

function parseRun(entity: PersistedEntity): ActionRun {
  const payload = entity.payload as unknown as Partial<ActionRun>;
  if (typeof payload.definitionId !== "string" || typeof payload.projectId !== "string" || typeof payload.environment !== "string") throw new Error("MAO_ACTION_RUN_CORRUPT");
  return {
    id: entity.id,
    definitionId: payload.definitionId,
    definitionRevision: String(payload.definitionRevision ?? ""),
    projectId: payload.projectId,
    environment: payload.environment as ActionRun["environment"],
    repositoryRevisions: payload.repositoryRevisions && typeof payload.repositoryRevisions === "object" ? payload.repositoryRevisions as Record<string, string> : {},
    status: (payload.status ?? entity.status ?? "queued") as ActionRun["status"],
    inputDigest: String(payload.inputDigest ?? ""),
    ...(payload.outputDigest ? { outputDigest: String(payload.outputDigest) } : {}),
    ...(payload.receiptId ? { receiptId: String(payload.receiptId) } : {}),
    ...(payload.error ? { error: String(payload.error) } : {}),
    ...(payload.rollbackTarget ? { rollbackTarget: String(payload.rollbackTarget) } : {}),
    ...(entity.revision !== undefined ? { revision: Number(entity.revision) } : {}),
  };
}

export class MaoActionRuntime {
  private readonly repository: ProfessorDevelopmentRepository;
  private readonly clock: Clock;
  private readonly uuid: () => string;
  private readonly runner: ActionStepRunner;
  private readonly active = new Set<Promise<unknown>>();
  private readonly controllers = new Map<string, AbortController>();
  constructor(private readonly db: ActionRuntimeDatabase, options: { clock?: Clock; uuid?: () => string; runner?: ActionStepRunner; workRoot?: string } = {}) {
    this.repository = professorDevelopmentRepository(db, { clock: options.clock, uuid: options.uuid });
    this.clock = options.clock ?? clockDefault;
    this.uuid = options.uuid ?? randomUuid;
    this.runner = options.runner ?? defaultActionStepRunner(options.workRoot, this.clock);
  }

  async start(definitionInput: MaoActionDefinition, options: ActionStartOptions): Promise<ActionRun> {
    const definition = validateActionDefinition(definitionInput);
    if (!definition.enabled) throw new Error("MAO_ACTION_DISABLED");
    assertActionPermission(options.actor, definition.environment, options);
    const id = options.runId ?? `action-run-${this.uuid()}`;
    const run: ActionRun = {
      id,
      definitionId: definition.id,
      definitionRevision: definition.revision,
      projectId: definition.projectId,
      environment: definition.environment,
      repositoryRevisions: { ...(options.repositoryRevisions ?? {}) },
      status: "queued",
      inputDigest: inputDigest(options.input),
      revision: 1,
    };
    const at = nowIso(this.clock);
    await this.repository.saveActionRun({ id, status: run.status, revision: 1, payload: { ...run, input: options.input ?? {} }, createdAt: at, updatedAt: at });
    await this.recordEvent(id, "queued", { actor: options.actor, inputDigest: run.inputDigest });
    return run;
  }

  async get(id: string): Promise<ActionRun | undefined> {
    const entity = await this.repository.get("mao_action_runs", id);
    return entity ? parseRun(entity) : undefined;
  }

  async list(projectId?: string): Promise<ActionRun[]> {
    const rows = await this.repository.list("mao_action_runs", projectId ? "project_id=?" : "1=1", projectId ? [projectId] : []);
    return rows.map(parseRun);
  }

  async execute(runId: string, definitionInput: MaoActionDefinition, options: ActionExecuteOptions = {}): Promise<ActionRun> {
    const controller = new AbortController();
    this.controllers.set(runId, controller);
    const signal = options.signal ? anySignal(options.signal, controller.signal) : controller.signal;
    const task = this.executeInternal(runId, definitionInput, { ...options, signal });
    this.active.add(task);
    try { return await task; } finally { this.active.delete(task); this.controllers.delete(runId); }
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  /** Alias used by worker shutdown paths. */
  async drain(): Promise<void> { await this.close(); }

  /** Resume queued or running rows after a process restart. */
  async recoverPending(resolveDefinition: (definitionId: string, revision: string) => Promise<MaoActionDefinition | undefined>): Promise<ActionRun[]> {
    const pending = (await this.list()).filter(run => run.status === "queued" || run.status === "running");
    const results: ActionRun[] = [];
    for (const run of pending) {
      const definition = await resolveDefinition(run.definitionId, run.definitionRevision);
      if (!definition) continue;
      results.push(await this.execute(run.id, definition));
    }
    return results;
  }

  /** Recover from the durable definition table after a process restart. */
  async recoverPendingFromStore(): Promise<ActionRun[]> {
    return this.recoverPending(async (definitionId, revision) => {
      const row = await this.repository.get("mao_action_definitions", definitionId);
      if (!row) return undefined;
      try {
        const payload = row.payload;
        return validateActionDefinition({ ...payload, id: row.id, projectId: String(payload.projectId ?? payload.project_id ?? ""),
          name: String(payload.name ?? row.id), revision: String(payload.revision ?? revision), environment: String(payload.environment ?? payload.kind ?? "development"),
          steps: Array.isArray(payload.steps) ? payload.steps : [], inputSchema: payload.inputSchema ?? {}, outputSchema: payload.outputSchema ?? {}, enabled: payload.enabled !== false });
      } catch { return undefined; }
    });
  }

  private async executeInternal(runId: string, definitionInput: MaoActionDefinition, options: ActionExecuteOptions = {}): Promise<ActionRun> {
    const current = await this.get(runId);
    if (!current) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    const definition = validateActionDefinition(definitionInput);
    if (current.definitionId !== definition.id || current.definitionRevision !== definition.revision) throw new Error("MAO_ACTION_REVISION_MISMATCH");
    if (current.status === "succeeded" || current.status === "failed" || current.status === "cancelled") return current;
    const started = transitionActionRun(current, { type: "start" });
    await this.persist(started, current.revision);
    await this.recordEvent(runId, "started", {});
    const outputs: ActionStepResult[] = [];
    let activeStep: ActionStep | undefined;
    const secrets = definition.steps.flatMap(step => Object.values(step.env ?? {}));
    try {
      for (const step of definition.steps) {
        activeStep = step;
        if (options.signal?.aborted) throw Object.assign(new Error("MAO_ACTION_CANCELLED"), { cancelled: true });
        const result = await (options.runner ?? this.runner)(step, { runId, projectId: current.projectId, environment: current.environment, signal: options.signal });
        const schemaErrors = validateInlineSchema(result, definition.outputSchema);
        if (schemaErrors.length > 0) {
          await this.recordStepReceipt(runId, current.projectId, step, result, "schema_drift", schemaErrors[0]?.message ?? "output schema mismatch");
          throw schemaError(step.id, schemaErrors);
        }
        outputs.push(result);
        const artifact = await this.recordStepReceipt(runId, current.projectId, step, result, result.exitCode === 0 ? "succeeded" : "failed");
        await this.recordEvent(runId, "step", { stepId: step.id, exitCode: result.exitCode, artifactDigest: artifact.artifactDigest, stdoutDigest: artifact.stdoutDigest, stderrDigest: artifact.stderrDigest, stdoutSize: artifact.stdoutSize, stderrSize: artifact.stderrSize });
        if (result.exitCode !== 0 && !step.allowFailure) {
          const latest = await this.get(runId);
          if (!latest || latest.status !== "running") return latest ?? started;
          const failed = transitionActionRun(latest, { type: "fail", error: `step ${step.id} exited with ${result.exitCode}`, receiptId: receiptId(this.uuid) });
          await this.persist(failed, latest.revision); await this.recordEvent(runId, "failed", { receiptId: failed.receiptId, outputDigest: digestBytes(canonicalBytes(outputs)) }); return failed;
        }
      }
      const outputDigest = digestBytes(canonicalBytes(outputs));
      const latest = await this.get(runId);
      if (!latest || latest.status !== "running") return latest ?? started;
      const succeeded = transitionActionRun(latest, { type: "succeed", outputDigest, receiptId: receiptId(this.uuid) });
      await this.persist(succeeded, latest.revision); await this.recordEvent(runId, "succeeded", { receiptId: succeeded.receiptId, outputDigest }); return succeeded;
    } catch (error) {
      const cancelled = Boolean(error && typeof error === "object" && (error as { cancelled?: unknown }).cancelled) || (error instanceof Error && error.message === "MAO_ACTION_CANCELLED");
      const unknown = Boolean(error && typeof error === "object" && (error as { unknownEffect?: unknown }).unknownEffect);
      const latest = await this.get(runId);
      if (cancelled) {
        if (!latest || latest.status !== "running") return latest ?? started;
        const next = transitionActionRun(latest, { type: "cancel" });
        await this.recordStepReceipt(runId, latest.projectId, activeStep, undefined, "cancelled", "MAO_ACTION_CANCELLED");
        try {
          await this.persist(next, latest.revision);
          await this.recordEvent(runId, "cancelled", { stepId: activeStep?.id });
          return next;
        } catch (persistError) {
          if (persistError instanceof Error && persistError.message === "MAO_ACTION_REVISION_CONFLICT") return (await this.get(runId)) ?? next;
          throw persistError;
        }
      }
      if (unknown) {
        if (!latest || latest.status !== "running") return latest ?? started;
        const unknownReceipt = await this.recordStepReceipt(runId, latest.projectId, activeStep, undefined, "unknown", safeText(error, secrets));
        const next = transitionActionRun(latest, { type: "unknown", error: safeText(error, secrets) });
        await this.persist(next, latest.revision); await this.recordEvent(runId, "unknown", { error: next.error, receiptId: unknownReceipt.receiptId, stepId: activeStep?.id }); return next;
      }
      if (!latest || latest.status !== "running") return latest ?? started;
      const next = transitionActionRun(latest, { type: "fail", error: safeText(error, secrets), receiptId: receiptId(this.uuid) });
      await this.persist(next, latest.revision); await this.recordEvent(runId, "failed", { error: next.error, receiptId: next.receiptId, outputDigest: digestBytes(canonicalBytes(outputs)) }); return next;
    }
  }

  async reconcile(runId: string, outcome: "succeeded" | "failed", receipt: { receiptId: string; output?: unknown; error?: string }): Promise<ActionRun> {
    const current = await this.get(runId); if (!current) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    if (!receipt.receiptId || receipt.receiptId.length > 256) throw new Error("MAO_ACTION_RECEIPT_REQUIRED");
    const outputDigest = receipt.output === undefined ? undefined : inputDigest(receipt.output);
    const next = transitionActionRun(current, { type: "reconcile", outcome, receiptId: receipt.receiptId, ...(outputDigest ? { outputDigest } : {}), ...(receipt.error ? { error: receipt.error } : {}) });
    await this.repository.saveActionReceipt({ id: receipt.receiptId, projectId: current.projectId, runId, step: "__run__", attempt: 1, effectState: "reconciled", ...(outputDigest ? { outputDigest } : {}), reconcileReceipt: receipt.receiptId, payload: { runId, outcome, ...(outputDigest ? { outputDigest } : {}), ...(receipt.error ? { error: safeText(receipt.error) } : {}) }, createdAt: nowIso(this.clock), updatedAt: nowIso(this.clock) });
    await this.persist(next, current.revision); await this.recordEvent(runId, "reconciled", { receiptId: receipt.receiptId, outcome, outputDigest, error: receipt.error ? safeText(receipt.error) : undefined }); return next;
  }

  async cancel(runId: string): Promise<ActionRun> {
    const current = await this.get(runId); if (!current) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    this.controllers.get(runId)?.abort();
    if (current.status === "cancelled") return current;
    const next = transitionActionRun(current, { type: "cancel" });
    await this.persist(next, current.revision); await this.recordEvent(runId, "cancelled", {}); return next;
  }

  async rollback(runId: string, rollbackDefinition: MaoActionDefinition, options: ActionStartOptions & ActionExecuteOptions): Promise<ActionRun> {
    const current = await this.get(runId); if (!current) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    if (current.status !== "succeeded" && current.status !== "failed" && current.status !== "cancelled") throw new Error("MAO_ACTION_ROLLBACK_REQUIRES_TERMINAL");
    if (current.rollbackTarget) return current;
    const rollbackRun = await this.start(rollbackDefinition, { ...options, input: { rollbackRunId: runId, ...(options.input && typeof options.input === "object" ? options.input as Record<string, unknown> : {}) } });
    const latest = await this.get(runId); if (!latest) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    const marked = { ...latest, rollbackTarget: rollbackRun.id };
    await this.persist(marked, latest.revision); await this.recordEvent(runId, "rollback_started", { rollbackRunId: rollbackRun.id });
    await this.execute(rollbackRun.id, rollbackDefinition, options);
    return (await this.get(runId)) ?? marked;
  }

  private async persist(run: ActionRun, expectedRevision?: number) {
    const previous = await this.repository.get("mao_action_runs", run.id);
    if (expectedRevision !== undefined && Number(previous?.revision ?? 0) !== expectedRevision) throw new Error("MAO_ACTION_REVISION_CONFLICT");
    const nextRevision = Number(previous?.revision ?? 0) + 1;
    const at = nowIso(this.clock);
    await this.repository.saveActionRun({
      id: run.id,
      status: run.status,
      revision: nextRevision,
      payload: { ...run, revision: nextRevision } as unknown as Record<string, unknown>,
      ...(previous?.createdAt ? { createdAt: previous.createdAt } : {}),
      updatedAt: at,
    });
  }
  private async recordEvent(runId: string, eventType: string, payload: Record<string, unknown>) {
    await this.repository.saveActionEvent({ id: `action-event-${this.uuid()}`, payload: { runId, eventType, ...payload }, createdAt: nowIso(this.clock) });
  }

  private async recordStepReceipt(runId: string, projectId: string, step: ActionStep | undefined, result: ActionStepResult | undefined, effectState: string, error?: string) {
    const stdout = result?.stdout ?? "";
    const stderr = result?.stderr ?? "";
    const stdoutDigest = digestBytes(canonicalBytes(stdout));
    const stderrDigest = digestBytes(canonicalBytes(stderr));
    const artifactDigest = digestBytes(canonicalBytes({ stdoutDigest, stderrDigest }));
    const id = receiptId(this.uuid);
    await this.repository.saveActionReceipt({ id, projectId, runId, step: step?.id ?? "__run__", attempt: 1, effectState,
      outputDigest: artifactDigest, errorClass: error ? safeText(error) : undefined,
      payload: { runId, projectId, step: step?.id ?? "__run__", effectState, artifactDigest, stdoutDigest, stderrDigest, stdoutSize: stdout.length, stderrSize: stderr.length, ...(result ? { exitCode: result.exitCode, durationMs: result.durationMs } : {}), ...(error ? { error: safeText(error) } : {}) },
      createdAt: nowIso(this.clock), updatedAt: nowIso(this.clock) });
    return { receiptId: id, artifactDigest, stdoutDigest, stderrDigest, stdoutSize: stdout.length, stderrSize: stderr.length };
  }
}

function anySignal(left: AbortSignal, right: AbortSignal): AbortSignal {
  if (left.aborted || right.aborted) return AbortSignal.abort();
  const controller = new AbortController();
  const abort = () => controller.abort();
  left.addEventListener("abort", abort, { once: true });
  right.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

function defaultActionStepRunner(workRoot = import.meta.dir, clock: Clock = clockDefault): ActionStepRunner {
  return async (step, context) => {
    const started = clock.now().getTime();
    const child = Bun.spawn(step.argv, { cwd: step.cwd ? `${workRoot}/${step.cwd}` : workRoot, env: { ...process.env, ...(step.env ?? {}) }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: step.timeoutMs });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (context.signal?.aborted) throw Object.assign(new Error("MAO_ACTION_CANCELLED"), { cancelled: true });
    return { stepId: step.id, exitCode, stdout: stdout.slice(0, 1_000_000), stderr: stderr.slice(0, 1_000_000), durationMs: clock.now().getTime() - started };
  };
}

export { inputDigest as maoActionInputDigest };
