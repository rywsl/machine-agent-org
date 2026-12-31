import { canonicalBytes, digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { assertActionPermission, transitionActionRun, validateActionDefinition, type ActionRun, type ActionActorRole, type ActionStep, type MaoActionDefinition } from "./mao-actions";
import { professorDevelopmentRepository, type PersistedEntity, type ProfessorDevelopmentRepository } from "./professor-development-store";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";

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
  };
}

export class MaoActionRuntime {
  private readonly repository: ProfessorDevelopmentRepository;
  private readonly clock: Clock;
  private readonly uuid: () => string;
  private readonly runner: ActionStepRunner;
  private readonly active = new Set<Promise<unknown>>();
  constructor(private readonly db: ActionRuntimeDatabase, options: { clock?: Clock; uuid?: () => string; runner?: ActionStepRunner; workRoot?: string } = {}) {
    this.repository = professorDevelopmentRepository(db, { clock: options.clock, uuid: options.uuid });
    this.clock = options.clock ?? clockDefault;
    this.uuid = options.uuid ?? randomUuid;
    this.runner = options.runner ?? defaultActionStepRunner(options.workRoot, this.clock);
  }

  async start(definitionInput: MaoActionDefinition, options: ActionStartOptions): Promise<ActionRun> {
    const definition = validateActionDefinition(definitionInput);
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
    const task = this.executeInternal(runId, definitionInput, options);
    this.active.add(task);
    try { return await task; } finally { this.active.delete(task); }
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  private async executeInternal(runId: string, definitionInput: MaoActionDefinition, options: ActionExecuteOptions = {}): Promise<ActionRun> {
    const current = await this.get(runId);
    if (!current) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    const definition = validateActionDefinition(definitionInput);
    if (current.definitionId !== definition.id || current.definitionRevision !== definition.revision) throw new Error("MAO_ACTION_REVISION_MISMATCH");
    if (current.status === "succeeded" || current.status === "failed" || current.status === "cancelled") return current;
    const started = transitionActionRun(current, { type: "start" });
    await this.persist(started);
    await this.recordEvent(runId, "started", {});
    const outputs: ActionStepResult[] = [];
    try {
      for (const step of definition.steps) {
        if (options.signal?.aborted) throw Object.assign(new Error("MAO_ACTION_CANCELLED"), { unknownEffect: false });
        const result = await (options.runner ?? this.runner)(step, { runId, projectId: current.projectId, environment: current.environment, signal: options.signal });
        outputs.push(result);
        await this.recordEvent(runId, "step", { stepId: step.id, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr });
        if (result.exitCode !== 0 && !step.allowFailure) {
          const latest = await this.get(runId);
          if (!latest || latest.status !== "running") return latest ?? started;
          const failed = transitionActionRun(started, { type: "fail", error: `step ${step.id} exited with ${result.exitCode}`, receiptId: receiptId(this.uuid) });
          await this.persist(failed); await this.recordEvent(runId, "failed", { receiptId: failed.receiptId, outputs }); return failed;
        }
      }
      const outputDigest = digestBytes(canonicalBytes(outputs));
      const latest = await this.get(runId);
      if (!latest || latest.status !== "running") return latest ?? started;
      const succeeded = transitionActionRun(started, { type: "succeed", outputDigest, receiptId: receiptId(this.uuid) });
      await this.persist(succeeded); await this.recordEvent(runId, "succeeded", { receiptId: succeeded.receiptId, outputDigest, outputs }); return succeeded;
    } catch (error) {
      const unknown = Boolean(error && typeof error === "object" && (error as { unknownEffect?: unknown }).unknownEffect);
      if (unknown) {
        const latest = await this.get(runId);
        if (!latest || latest.status !== "running") return latest ?? started;
        const next = transitionActionRun(started, { type: "unknown", error: error instanceof Error ? error.message : String(error) });
        await this.persist(next); await this.recordEvent(runId, "unknown", { error: next.error, outputs }); return next;
      }
      const latest = await this.get(runId);
      if (!latest || latest.status !== "running") return latest ?? started;
      const next = transitionActionRun(started, { type: "fail", error: error instanceof Error ? error.message : String(error), receiptId: receiptId(this.uuid) });
      await this.persist(next); await this.recordEvent(runId, "failed", { error: next.error, receiptId: next.receiptId, outputs }); return next;
    }
  }

  async reconcile(runId: string, outcome: "succeeded" | "failed", receipt: { receiptId: string; output?: unknown; error?: string }): Promise<ActionRun> {
    const current = await this.get(runId); if (!current) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    const outputDigest = receipt.output === undefined ? undefined : inputDigest(receipt.output);
    const next = transitionActionRun(current, { type: "reconcile", outcome, receiptId: receipt.receiptId, ...(outputDigest ? { outputDigest } : {}), ...(receipt.error ? { error: receipt.error } : {}) });
    await this.persist(next); await this.recordEvent(runId, "reconciled", { receiptId: receipt.receiptId, outcome, outputDigest, error: receipt.error }); return next;
  }

  async cancel(runId: string): Promise<ActionRun> {
    const current = await this.get(runId); if (!current) throw new Error("MAO_ACTION_RUN_NOT_FOUND");
    const next = transitionActionRun(current, { type: "cancel" }); await this.persist(next); await this.recordEvent(runId, "cancelled", {}); return next;
  }

  private async persist(run: ActionRun) {
    const previous = await this.repository.get("mao_action_runs", run.id);
    const at = nowIso(this.clock);
    await this.repository.saveActionRun({
      id: run.id,
      status: run.status,
      revision: Number(previous?.revision ?? 0) + 1,
      payload: run as unknown as Record<string, unknown>,
      ...(previous?.createdAt ? { createdAt: previous.createdAt } : {}),
      updatedAt: at,
    });
  }
  private async recordEvent(runId: string, eventType: string, payload: Record<string, unknown>) {
    await this.repository.saveActionEvent({ id: `action-event-${this.uuid()}`, payload: { runId, eventType, ...payload }, createdAt: nowIso(this.clock) });
  }
}

function defaultActionStepRunner(workRoot = import.meta.dir, clock: Clock = clockDefault): ActionStepRunner {
  return async (step, context) => {
    const started = clock.now().getTime();
    const child = Bun.spawn(step.argv, { cwd: step.cwd ? `${workRoot}/${step.cwd}` : workRoot, env: { ...process.env, ...(step.env ?? {}) }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: step.timeoutMs });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (context.signal?.aborted) throw Object.assign(new Error("MAO_ACTION_CANCELLED"), { unknownEffect: true });
    return { stepId: step.id, exitCode, stdout: stdout.slice(0, 1_000_000), stderr: stderr.slice(0, 1_000_000), durationMs: clock.now().getTime() - started };
  };
}

export { inputDigest as maoActionInputDigest };
