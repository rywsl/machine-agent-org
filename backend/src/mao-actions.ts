import { FactoryError } from "./legacy/errors";
import type { EnvironmentKind } from "./development-environments";

export type ActionActorRole = "foreman" | "professor" | "operator" | "viewer";
export type ActionRunStatus = "queued" | "running" | "succeeded" | "failed" | "unknown" | "cancelled";

export type ActionStep = {
  id: string;
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  allowFailure?: boolean;
};

export type MaoActionDefinition = {
  id: string;
  projectId: string;
  name: string;
  revision: string;
  environment: EnvironmentKind;
  steps: ActionStep[];
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  rollbackActionId?: string;
  enabled: boolean;
};

export type ActionRun = {
  id: string;
  definitionId: string;
  definitionRevision: string;
  projectId: string;
  environment: EnvironmentKind;
  repositoryRevisions: Record<string, string>;
  status: ActionRunStatus;
  inputDigest: string;
  outputDigest?: string;
  receiptId?: string;
  error?: string;
  rollbackTarget?: string;
  /** Durable row revision used for runtime fencing. */
  revision?: number;
};

function fail(code: string, message: string, detail: Record<string, unknown> = {}): never {
  throw new FactoryError(code, message, detail);
}

function identifier(value: unknown, max = 192): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]*$/.test(value);
}

function validateArg(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\x00\r\n]/.test(value);
}

export function validateActionStep(value: unknown): ActionStep {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("MAO_ACTION_STEP_INVALID", "Action step 必须是对象");
  const row = value as Record<string, unknown>;
  if (!identifier(row.id, 64) || !Array.isArray(row.argv) || row.argv.length < 1 || row.argv.length > 64 || !row.argv.every(validateArg)) {
    fail("MAO_ACTION_STEP_INVALID", "Action step 必须使用有界 argv 数组");
  }
  if (Object.hasOwn(row, "command") || Object.hasOwn(row, "shell") || Object.hasOwn(row, "shellCommand") || Object.hasOwn(row, "shell_true")) {
    fail("MAO_ACTION_SHELL_FORBIDDEN", "MAO Action 不允许 shell 字符串或 shell=True");
  }
  if (row.cwd !== undefined && (!validateArg(row.cwd) || String(row.cwd).includes(".."))) fail("MAO_ACTION_CWD_INVALID", "Action cwd 无效");
  const env = row.env;
  if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env)
    || Object.keys(env).length > 64 || Object.entries(env).some(([key, item]) => !/^[A-Z_][A-Z0-9_]{0,63}$/.test(key) || !validateArg(item)))) {
    fail("MAO_ACTION_ENV_INVALID", "Action 环境变量无效");
  }
  if (row.timeoutMs !== undefined && (!Number.isSafeInteger(row.timeoutMs) || Number(row.timeoutMs) < 1 || Number(row.timeoutMs) > 86_400_000)) fail("MAO_ACTION_TIMEOUT_INVALID", "Action 超时无效");
  if (row.allowFailure !== undefined && typeof row.allowFailure !== "boolean") fail("MAO_ACTION_STEP_INVALID", "allowFailure 必须是布尔值");
  return { id: row.id, argv: [...row.argv], ...(row.cwd !== undefined && { cwd: row.cwd as string }), ...(env !== undefined && { env: { ...(env as Record<string, string>) } }), ...(row.timeoutMs !== undefined && { timeoutMs: row.timeoutMs as number }), ...(row.allowFailure === true && { allowFailure: true }) };
}

export function validateActionDefinition(value: unknown): MaoActionDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("MAO_ACTION_INVALID", "MAO Action 定义必须是对象");
  const row = value as Record<string, unknown>;
  if (!identifier(row.id) || !identifier(row.projectId) || !identifier(row.name, 128) || !identifier(row.revision, 256)
    || !["development", "test", "production"].includes(String(row.environment)) || !Array.isArray(row.steps) || row.steps.length < 1 || row.steps.length > 128
    || !row.inputSchema || typeof row.inputSchema !== "object" || Array.isArray(row.inputSchema)
    || !row.outputSchema || typeof row.outputSchema !== "object" || Array.isArray(row.outputSchema)
    || typeof row.enabled !== "boolean") fail("MAO_ACTION_INVALID", "MAO Action 定义无效");
  const steps = row.steps.map(validateActionStep);
  if (new Set(steps.map(step => step.id)).size !== steps.length) fail("MAO_ACTION_STEP_DUPLICATE", "Action step id 不能重复");
  if (row.rollbackActionId !== undefined && !identifier(row.rollbackActionId)) fail("MAO_ACTION_ROLLBACK_INVALID", "rollback Action 无效");
  return { id: row.id, projectId: row.projectId, name: row.name, revision: row.revision, environment: row.environment as EnvironmentKind,
    steps, inputSchema: { ...(row.inputSchema as Record<string, unknown>) }, outputSchema: { ...(row.outputSchema as Record<string, unknown>) },
    ...(row.rollbackActionId !== undefined && { rollbackActionId: row.rollbackActionId as string }), enabled: row.enabled };
}

export function assertActionPermission(role: ActionActorRole, environment: EnvironmentKind, options: { productionApproved?: boolean; boundOperator?: boolean } = {}): void {
  if (role === "viewer") fail("MAO_ACTION_FORBIDDEN", "viewer 不能执行 MAO Action");
  if (environment !== "production") return;
  if (role === "professor") fail("MAO_ACTION_PRODUCTION_READ_ONLY", "Professor 不能直接执行生产 Action");
  if (role === "operator" && (!options.productionApproved || !options.boundOperator)) fail("MAO_ACTION_PRODUCTION_APPROVAL_REQUIRED", "生产 Action 需要 Foreman 审批和绑定 Operator");
}

export type ActionRunEvent =
  | { type: "start" }
  | { type: "succeed"; outputDigest: string; receiptId: string }
  | { type: "fail"; error: string; receiptId?: string }
  | { type: "unknown"; error?: string }
  | { type: "cancel" }
  | { type: "reconcile"; outcome: "succeeded" | "failed"; outputDigest?: string; receiptId: string; error?: string };

function digest(value: unknown): string {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value)) fail("MAO_ACTION_DIGEST_INVALID", "Action digest 无效");
  return value;
}

export function transitionActionRun(run: ActionRun, event: ActionRunEvent): ActionRun {
  if (event.type === "start") {
    if (run.status !== "queued") fail("MAO_ACTION_RUN_TRANSITION_INVALID", "只有 queued Action 可以启动");
    return { ...run, status: "running" };
  }
  if (event.type === "succeed") {
    if (run.status !== "running") fail("MAO_ACTION_RUN_TRANSITION_INVALID", "只有 running Action 可以成功");
    return { ...run, status: "succeeded", outputDigest: digest(event.outputDigest), receiptId: event.receiptId };
  }
  if (event.type === "fail") {
    if (run.status !== "running") fail("MAO_ACTION_RUN_TRANSITION_INVALID", "只有 running Action 可以失败");
    if (!event.error || event.error.length > 2000) fail("MAO_ACTION_ERROR_INVALID", "Action 错误无效");
    return { ...run, status: "failed", ...(event.receiptId && { receiptId: event.receiptId }), error: event.error };
  }
  if (event.type === "unknown") {
    if (run.status !== "running") fail("MAO_ACTION_RUN_TRANSITION_INVALID", "只有 running Action 可以进入 unknown");
    return { ...run, status: "unknown", ...(event.error && { error: event.error }) };
  }
  if (event.type === "cancel") {
    if (run.status !== "queued" && run.status !== "running") fail("MAO_ACTION_RUN_TRANSITION_INVALID", "当前状态不能取消");
    return { ...run, status: "cancelled" };
  }
  if (run.status !== "unknown") fail("MAO_ACTION_RECONCILE_REQUIRED", "只有 unknown Action 可以 reconcile");
  if (!event.receiptId) fail("MAO_ACTION_RECEIPT_REQUIRED", "reconcile 必须提供回执");
  return event.outcome === "succeeded"
    ? { ...run, status: "succeeded", outputDigest: event.outputDigest ? digest(event.outputDigest) : undefined, receiptId: event.receiptId, error: undefined }
    : { ...run, status: "failed", receiptId: event.receiptId, error: event.error ?? "reconciled failure" };
}

export function assertActionPromotion(definition: MaoActionDefinition, run: ActionRun, target: EnvironmentKind): void {
  if (!definition.enabled || run.definitionId !== definition.id || run.definitionRevision !== definition.revision) fail("MAO_ACTION_REVISION_MISMATCH", "Action run 与定义 revision 不一致");
  if (run.projectId !== definition.projectId) fail("MAO_ACTION_PROJECT_MISMATCH", "Action run 与定义项目不一致");
  if (run.environment !== definition.environment) fail("MAO_ACTION_ENVIRONMENT_MISMATCH", "Action run 与定义环境不一致");
  if (run.status !== "succeeded") fail("MAO_ACTION_NOT_VERIFIED", "只有成功 Action 可以生成晋升候选");
  if (!run.outputDigest || !run.receiptId) fail("MAO_ACTION_RECEIPT_REQUIRED", "成功 Action 必须存在输出摘要和终端回执");
  if (target === "production" && definition.environment !== "production") fail("MAO_ACTION_ENVIRONMENT_MISMATCH", "生产晋升必须使用 production Action");
  if (target !== definition.environment) fail("MAO_ACTION_ENVIRONMENT_MISMATCH", "Action 目标环境不匹配");
}

