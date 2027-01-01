import { FactoryError } from "./legacy/errors";

export type EnvironmentKind = "development" | "test" | "production";
export type EnvironmentStatus = "declared" | "building" | "ready" | "blocked" | "promoted" | "rolled_back";

export type ProjectEnvironment = {
  id: string;
  projectId: string;
  kind: EnvironmentKind;
  enabled: boolean;
  tagName: string;
  repositoryIds: string[];
  currentRevision?: string;
  previousRevision?: string;
  status: EnvironmentStatus;
  configDigest?: string;
  dataPolicy: "read-only" | "action-managed";
};

export type EnvironmentPlan = {
  projectId: string;
  includeTest?: boolean;
  tags?: Partial<Record<EnvironmentKind, string>>;
  repositoryIds?: Partial<Record<EnvironmentKind, string[]>>;
  productionDataPolicy?: "read-only" | "action-managed";
};

const defaultTags: Record<EnvironmentKind, string> = {
  development: "mao/dev",
  test: "mao/test",
  production: "mao/prod",
};

function fail(code: string, message: string, detail: Record<string, unknown> = {}): never {
  throw new FactoryError(code, message, detail);
}

function validTag(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255
    && !/[\x00-\x20\x7f~^:?*\[\]\\]/.test(value) && !value.endsWith(".") && !value.endsWith("/")
    && !value.includes("..") && !value.includes("@");
}

function normalizeTag(kind: EnvironmentKind, value: string | undefined): string {
  const tag = value ?? defaultTags[kind];
  if (!validTag(tag)) fail("PROJECT_ENVIRONMENT_TAG_INVALID", "环境 tag 无效", { kind, tag });
  return tag;
}

function normalizeRepositories(value: string[] | undefined): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || value.some(item => typeof item !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}$/.test(item))) {
    fail("PROJECT_ENVIRONMENT_REPOSITORIES_INVALID", "环境仓库绑定无效");
  }
  return [...new Set(value)].sort();
}

export function defaultEnvironmentTags(): Record<EnvironmentKind, string> {
  return { ...defaultTags };
}

export function createProjectEnvironments(plan: EnvironmentPlan): ProjectEnvironment[] {
  if (!plan || typeof plan.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,191}$/.test(plan.projectId)) {
    fail("PROJECT_ENVIRONMENT_PROJECT_INVALID", "项目标识无效");
  }
  const kinds: EnvironmentKind[] = ["development", ...(plan.includeTest === false ? [] : ["test" as const]), "production"];
  const tags = kinds.map(kind => normalizeTag(kind, plan.tags?.[kind]));
  if (new Set(tags).size !== tags.length) fail("PROJECT_ENVIRONMENT_TAG_CONFLICT", "同一项目的环境 tag 不能重复");
  return kinds.map((kind, index) => ({
    id: `${plan.projectId}:${kind}`,
    projectId: plan.projectId,
    kind,
    enabled: true,
    tagName: tags[index]!,
    repositoryIds: normalizeRepositories(plan.repositoryIds?.[kind]),
    status: "declared",
    dataPolicy: kind === "production" ? (plan.productionDataPolicy ?? "read-only") : "action-managed",
  }));
}

export type EnvironmentEvent =
  | { type: "build_started" }
  | { type: "action_succeeded"; revision: string; configDigest?: string }
  | { type: "action_failed"; reason: string }
  | { type: "promote"; revision: string }
  | { type: "rollback"; revision: string };

function revision(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(value)) fail("PROJECT_ENVIRONMENT_REVISION_INVALID", "环境 revision 无效");
  return value;
}

export function transitionEnvironment(environment: ProjectEnvironment, event: EnvironmentEvent): ProjectEnvironment {
  if (!environment || !environment.enabled) fail("PROJECT_ENVIRONMENT_DISABLED", "环境未启用");
  if (event.type === "build_started") {
    if (!["declared", "blocked", "rolled_back"].includes(environment.status)) fail("PROJECT_ENVIRONMENT_TRANSITION_INVALID", "当前状态不能开始构建");
    return { ...environment, status: "building" };
  }
  if (event.type === "action_succeeded") {
    if (environment.status !== "building") fail("PROJECT_ENVIRONMENT_TRANSITION_INVALID", "当前状态不能收货 Action");
    return { ...environment, status: "ready", currentRevision: revision(event.revision), configDigest: event.configDigest };
  }
  if (event.type === "action_failed") {
    if (environment.status !== "building") fail("PROJECT_ENVIRONMENT_TRANSITION_INVALID", "当前状态不能记录 Action 失败");
    if (!event.reason || event.reason.length > 2000) fail("PROJECT_ENVIRONMENT_REASON_INVALID", "环境失败原因无效");
    return { ...environment, status: "blocked" };
  }
  if (event.type === "promote") {
    if (environment.status !== "ready") fail("PROJECT_ENVIRONMENT_TRANSITION_INVALID", "只有 ready 环境可以晋升");
    const next = revision(event.revision);
    if (environment.currentRevision !== next) fail("PROJECT_ENVIRONMENT_REVISION_MISMATCH", "晋升 revision 与环境收货 revision 不一致");
    return { ...environment, status: "promoted", previousRevision: environment.currentRevision };
  }
  if (environment.status !== "promoted" && environment.status !== "ready" && environment.status !== "blocked") {
    fail("PROJECT_ENVIRONMENT_TRANSITION_INVALID", "当前状态不能回滚");
  }
  const rollback = revision(event.revision);
  return { ...environment, status: "rolled_back", previousRevision: environment.currentRevision, currentRevision: rollback };
}

export function assertEnvironmentPromotionOrder(environments: readonly ProjectEnvironment[], target: EnvironmentKind): void {
  const byKind = new Map(environments.map(environment => [environment.kind, environment]));
  const targetEnvironment = byKind.get(target);
  if (!targetEnvironment || !targetEnvironment.enabled) fail("PROJECT_ENVIRONMENT_MISSING", "目标环境不存在或未启用", { target });
  if (target === "development") return;
  const prior = target === "test" ? byKind.get("development") : byKind.get("test") ?? byKind.get("development");
  if (!prior || prior.status !== "promoted") fail("PROJECT_ENVIRONMENT_ORDER_INVALID", "前置环境尚未晋升", { target, prior: prior?.kind });
}

