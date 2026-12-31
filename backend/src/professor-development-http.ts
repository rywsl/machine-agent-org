import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import type { ProfessorRuntime, ProfessorRunInput } from "./professor-runtime";
import type { ProfessorRuntimeWorker } from "./professor-runtime";
import type { MaoActionRuntime } from "./mao-action-runtime";
import { professorSubscriptionDispatcher, persistedDevelopmentWorkItem, type DevelopmentSubscriptionDispatcher } from "./development-subscription-dispatcher";
import { transitionDevelopmentWorkItem, type DevelopmentWorkItemStatus, type WorkItemTransitionActor } from "./development-work-items";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import {
  assertExternalGitGrant,
  createGitOAuthPkceStart,
  oauthCallbackExpectation,
  parseGitTokenCredential,
  repositoryCreateRequest,
  validateGitOAuthCallback,
  type ExternalGitGrant,
  type OAuthPkceStart,
  type ProjectRepository,
} from "./project-repositories";

type Principal = { role?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean; productionApproved?: boolean; boundOperator?: boolean };
type Respond = (body: unknown, status?: number) => Response;

const tableFor = (kind: string): string | undefined => ({
  professors: "professor_agents",
  skills: "professor_skills",
  workItems: "development_work_items",
  repositories: "project_repositories",
  environments: "project_environments",
  actions: "mao_action_definitions",
  meetings: "expert_meetings",
}[kind]);
const projectAllowed = (principal: Principal, projectId?: string) => !projectId || !principal.scoped || principal.role === "admin" || Boolean(principal.projects?.has("*") || principal.projects?.has(projectId));
const canWrite = (principal: Principal) => principal.role === "admin" || principal.role === "foreman" || principal.role === "professor";
const readBody = async (request: Request): Promise<Record<string, unknown>> => {
  const value = await request.json().catch(() => ({}));
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
const idOf = (value: string | undefined) => value ? decodeURIComponent(value) : "";
const toEntity = (id: string, body: Record<string, unknown>, defaults: Record<string, unknown>, at: string): PersistedEntity => {
  const payload = { ...defaults, ...body };
  return { id, status: typeof payload.status === "string" ? payload.status : "active", revision: 1, payload, createdAt: at, updatedAt: at };
};
const defaultClock = new SystemClock();
type GitRepositoryHttpOptions = {
  oauth?: Partial<Record<"github" | "gitlab", { clientId: string; authorizationUrl: string }>> & { redirectUri?: string; scopes?: string[]; ttlMs?: number };
  exchangeOAuthCode?: (input: { start: OAuthPkceStart; code: string; repository: ProjectRepository }) => Promise<{ identityId: string; verified?: boolean }>;
  storeTokenCredential?: (input: { credential: ReturnType<typeof parseGitTokenCredential>; repository: ProjectRepository }) => Promise<{ identityId: string }>;
  verifyRepository?: (input: { repository: ProjectRepository; identityId?: string }) => Promise<{ verified: boolean; reason?: string }>;
  foremanGrant?: (input: { repository: ProjectRepository; action: "read" | "write" | "create"; principal: Principal }) => Promise<ExternalGitGrant | undefined>;
};
type ProfessorDevelopmentHttpOptions = { clock?: Clock; uuid?: () => string; subscriptionDispatcher?: DevelopmentSubscriptionDispatcher; runtimeWorker?: ProfessorRuntimeWorker } & GitRepositoryHttpOptions;

type OAuthFlow = { id: string; repositoryId: string; projectId: string; start: OAuthPkceStart; consumed?: { identityId?: string; verified: boolean; repositoryId: string } };
const oauthFlows = new Map<string, OAuthFlow>();

/** Minimal HTTP adapter for the Professor/development persistence boundary. */
export async function handleProfessorDevelopmentHttp(
  request: Request,
  pathname: string,
  principal: Principal,
  repository: ProfessorDevelopmentRepository,
  respond: Respond,
  prefix: "/api/v1" | "/api/async",
  runtime?: ProfessorRuntime,
  options: ProfessorDevelopmentHttpOptions = {},
  actionRuntime?: MaoActionRuntime,
): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/`)) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? defaultClock;
  const uuid = options.uuid ?? randomUuid;
  const now = () => clock.now().toISOString();
  const nextId = (body: Record<string, unknown>) => typeof body.id === "string" && body.id ? body.id : uuid();
  const entity = (id: string, body: Record<string, unknown>, defaults: Record<string, unknown> = {}) => toEntity(id, body, defaults, now());
  const subscriptionDispatcher = options.subscriptionDispatcher ?? professorSubscriptionDispatcher(repository, { clock, uuid });
  const dispatchWorkItemEvent = async (record: PersistedEntity, previousStatus?: string) => {
    const item = persistedDevelopmentWorkItem(record);
    const eventType = item.status === "todo" && previousStatus !== "todo" ? "work_item.todo" : previousStatus === undefined ? "work_item.created" : "work_item.updated";
    await subscriptionDispatcher.dispatch({ type: eventType, workItem: item, at: now() });
  };
  const professors = new RegExp("^/professors(?:/([^/]+))?(?:/(messages))?$").exec(relative);
  const runs = new RegExp("^/professors/([^/]+)/runs(?:/([^/]+)(?:/(pause|resume|cancel))?)?$").exec(relative);
  const professorRunAlias = new RegExp("^/professor-runs/([^/]+)(?:/(pause|resume|cancel))?$").exec(relative);
  const skills = new RegExp("^/professor-skills(?:/([^/]+))?$").exec(relative);
  const workItems = new RegExp("^/projects/([^/]+)/work-items(?:/([^/]+))?$").exec(relative);
  const developmentProject = new RegExp("^/development/projects/([^/]+)$").exec(relative);
  const projectResource = new RegExp("^/projects/([^/]+)/(repositories|environments|actions)$").exec(relative);
  const meetings = new RegExp("^/expert-meetings(?:/([^/]+))?$").exec(relative);
  const meetingAction = new RegExp("^/expert-meetings/([^/]+)/(forks|approve)$").exec(relative);
  const subscriptions = new RegExp("^/projects/([^/]+)/subscriptions$").exec(relative);
  const claims = new RegExp("^/work-items/([^/]+)/claims$").exec(relative);
  const professorGroups = new RegExp("^/professor-groups(?:/([^/]+))?$").exec(relative);
  const professorAction = new RegExp("^/professors/([^/]+)/(enable|disable|effort)$").exec(relative);
  const professorPrompts = new RegExp("^/professors/([^/]+)/prompts(?:/([^/]+))?$").exec(relative);
  const professorOwnedSkills = new RegExp("^/professors/([^/]+)/skills(?:/([^/]+))?$").exec(relative);
  const skillAction = new RegExp("^/professor-skills/([^/]+)/(trial|activate|hide|trash|restore|versions|usage)$").exec(relative);
  const canonicalWorkItems = new RegExp("^/development/projects/([^/]+)/work-items(?:/([^/]+))?$").exec(relative);
  const canonicalWorkItemAction = new RegExp("^/development/work-items/([^/]+)/(claim|status|manual-todo|events)$").exec(relative);
  const canonicalProjectResource = new RegExp("^/development/projects/([^/]+)/(repositories|environments|actions)$").exec(relative);
  const developmentEnvironment = new RegExp("^/development/projects/([^/]+)/environments/([^/]+)$").exec(relative);
  const developmentAction = new RegExp("^/development/actions/([^/]+)$").exec(relative);
  const developmentActionRun = new RegExp("^/development/actions/([^/]+)/run$").exec(relative);
  const developmentActionRunById = new RegExp("^/development/action-runs/([^/]+)(?:/(reconcile))?$").exec(relative);
  const developmentRepositoryAction = new RegExp("^/development/repositories/([^/]+)/(verify|token|request-external-access|create-remote)$").exec(relative);
  const developmentRepositoryOAuthStart = new RegExp("^/development/repositories/([^/]+)/oauth/start$").exec(relative);
  const gitOAuthCallback = new RegExp("^/git/oauth/([^/]+)/callback$").exec(relative);
  const developmentEnvironmentAction = new RegExp("^/development/environments/([^/]+)/(verify|promote|rollback)$").exec(relative);
  const forbidden = () => respond({ code: "FORBIDDEN_ROLE" }, 403);
  const jsonWithHeaders = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
  const repositoryFromEntity = (current: PersistedEntity): ProjectRepository => {
    const payload = current.payload;
    return {
      id: current.id,
      projectId: String(payload.projectId ?? payload.project_id ?? ""),
      provider: String(payload.provider ?? "github") as "github" | "gitlab",
      host: String(payload.host ?? (String(payload.provider ?? "github") === "github" ? "github.com" : "gitlab.com")),
      owner: String(payload.owner ?? ""),
      name: String(payload.name ?? ""),
      remoteUrl: String(payload.remoteUrl ?? payload.remote_url ?? ""),
      purpose: String(payload.purpose ?? "other") as ProjectRepository["purpose"],
      defaultBranch: String(payload.defaultBranch ?? payload.default_branch ?? "main"),
      ...(typeof payload.currentRevision === "string" ? { currentRevision: payload.currentRevision } : {}),
      private: payload.private !== false,
      ...(typeof payload.identityId === "string" ? { identityId: payload.identityId } : {}),
      writeAllowed: payload.writeAllowed === true,
      verificationStatus: String(payload.verificationStatus ?? current.status ?? "unverified") as ProjectRepository["verificationStatus"],
      ...(typeof payload.verifiedAt === "string" ? { verifiedAt: payload.verifiedAt } : {}),
    };
  };
  const requireExternalGitGrant = async (repo: ProjectRepository, action: "read" | "write" | "create") => {
    if (principal.role === "admin" || principal.role === "foreman") return;
    if (!options.foremanGrant) throw new Error("PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED");
    const grant = await options.foremanGrant({ repository: repo, action, principal });
    assertExternalGitGrant({ grant, repository: repo, action, now: clock.now().getTime() });
  };
  if (gitOAuthCallback) {
    if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const flow = oauthFlows.get(idOf(gitOAuthCallback[1]));
    if (!flow) return respond({ code: "PROJECT_REPOSITORY_OAUTH_FLOW_NOT_FOUND" }, 404);
    if (!projectAllowed(principal, flow.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (flow.consumed) return respond(flow.consumed, 200);
    const current = await repository.get("project_repositories", flow.repositoryId);
    if (!current) return respond({ code: "PROJECT_REPOSITORY_NOT_FOUND" }, 404);
    try { await requireExternalGitGrant(repositoryFromEntity(current), "write"); }
    catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403); }
    const url = new URL(request.url);
    const cookieHeader = request.headers.get("cookie") ?? "";
    const cookie = url.searchParams.get("cookie") ?? cookieHeader.match(/(?:^|;\\s*)mao_git_oauth=([^;]+)/)?.[1] ?? "";
    try {
      validateGitOAuthCallback({ state: url.searchParams.get("state"), code: url.searchParams.get("code"), cookieValue: cookie, now: clock.now().getTime() }, oauthCallbackExpectation(flow.start));
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_OAUTH_CALLBACK_INVALID" }, 400);
    }
    const repo = repositoryFromEntity(current);
    try {
      const exchanged = options.exchangeOAuthCode ? await options.exchangeOAuthCode({ start: flow.start, code: url.searchParams.get("code")!, repository: repo }) : { identityId: `vault://git/oauth/${flow.id}`, verified: false };
      current.payload = { ...current.payload, identityId: exchanged.identityId, credentialKind: "oauth2", verificationStatus: exchanged.verified ? "verified" : "unverified", ...(exchanged.verified ? { verifiedAt: now() } : {}) };
      current.status = String(current.payload.verificationStatus);
      current.revision = Number(current.revision ?? 0) + 1;
      current.updatedAt = now();
      await repository.saveRepository(current);
      flow.consumed = { repositoryId: flow.repositoryId, identityId: exchanged.identityId, verified: exchanged.verified === true };
      return respond(flow.consumed, 200);
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_OAUTH_EXCHANGE_FAILED" }, 400);
    }
  }
  if (developmentRepositoryOAuthStart) {
    const repositoryId = idOf(developmentRepositoryOAuthStart[1]);
    if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (!canWrite(principal)) return forbidden();
    const current = await repository.get("project_repositories", repositoryId);
    if (!current) return respond({ code: "PROJECT_REPOSITORY_NOT_FOUND" }, 404);
    const repo = repositoryFromEntity(current);
    if (!projectAllowed(principal, repo.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    try { await requireExternalGitGrant(repo, "write"); }
    catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403); }
    const body = await readBody(request);
    const configured = options.oauth?.[repo.provider];
    const clientId = String(body.clientId ?? configured?.clientId ?? "");
    const authorizationUrl = String(body.authorizationUrl ?? configured?.authorizationUrl ?? "");
    const redirectUri = String(body.redirectUri ?? options.oauth?.redirectUri ?? "");
    if (!clientId || !authorizationUrl || !redirectUri) return respond({ code: "PROJECT_REPOSITORY_OAUTH_CONFIG_REQUIRED" }, 503);
    try {
      const start = createGitOAuthPkceStart({ provider: repo.provider, clientId, authorizationUrl, redirectUri, scopes: Array.isArray(body.scopes) ? body.scopes.filter((scope): scope is string => typeof scope === "string") : options.oauth?.scopes, now: clock.now().getTime(), ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : options.oauth?.ttlMs });
      const flowId = nextId(body);
      oauthFlows.set(flowId, { id: flowId, repositoryId, projectId: repo.projectId, start });
      return jsonWithHeaders({ flowId, repositoryId, provider: repo.provider, authorizationUrl: start.authorizationUrl, state: start.state, expiresAt: start.expiresAt }, 201, {
        "set-cookie": `mao_git_oauth=${start.cookieValue}; HttpOnly; SameSite=Lax; Path=${prefix}/git/oauth/${encodeURIComponent(flowId)}`,
      });
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_OAUTH_START_FAILED" }, 400);
    }
  }
  if (professorGroups) {
    const groupId = idOf(professorGroups[1]);
    if (method === "GET") {
      const item = groupId ? await repository.get("professor_groups", groupId) : await repository.list("professor_groups");
      return item ? respond(item) : groupId ? respond({ code: "PROFESSOR_GROUP_NOT_FOUND" }, 404) : respond(item);
    }
    if (!canWrite(principal)) return forbidden();
    const body = await readBody(request); const id = groupId || nextId(body); const existing = groupId ? await repository.get("professor_groups", id) : undefined;
    const record = entity(id, body, existing?.payload ?? { id, scope: "platform", enabled: true }); record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt;
    await repository.saveProfessorGroup(record); return respond(record, existing ? 200 : 201);
  }
  if (professorAction) {
    const professorId = idOf(professorAction[1]); if (!canWrite(principal)) return forbidden();
    if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    const current = await repository.get("professor_agents", professorId); if (!current) return respond({ code: "PROFESSOR_NOT_FOUND" }, 404);
    const body = await readBody(request); const action = professorAction[2];
    current.payload = { ...current.payload, ...(action === "effort" ? { effort: body.effort } : { status: action === "enable" ? "active" : "disabled" }) };
    current.status = String(current.payload.status ?? current.status); current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveProfessorAgent(current); return respond(current);
  }
  if (professorPrompts) {
    const professorId = idOf(professorPrompts[1]); if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method === "GET") return respond(await repository.list("professor_prompt_revisions", "scope_id=?", [professorId]));
    if (method !== "PUT" || !canWrite(principal)) return method === "PUT" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await readBody(request); const layer = idOf(professorPrompts[2]) || String(body.id ?? "default"); const record = entity(`${professorId}:${layer}`, body, { id: `${professorId}:${layer}`, scope: "professor", scopeId: professorId, digest: String(body.digest ?? "") });
    await repository.saveProfessorPromptRevision(record); return respond(record, 200);
  }
  if (professorOwnedSkills) {
    const professorId = idOf(professorOwnedSkills[1]); if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method === "GET") return respond(await repository.list("professor_skill_bindings", "professor_id=?", [professorId]));
    if (method !== "PUT" || !canWrite(principal)) return method === "PUT" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await readBody(request); const skillId = idOf(professorOwnedSkills[2]) || String(body.skillId ?? ""); if (!skillId) return respond({ code: "PROFESSOR_SKILL_ID_REQUIRED" }, 400);
    const record = entity(`${professorId}:${skillId}`, { ...body, professorId, skillId }, { professorId, skillId, enabled: body.enabled !== false, hiddenByProfessor: body.hiddenByProfessor === true, pinnedVersion: String(body.pinnedVersion ?? body.version ?? "") });
    await repository.saveProfessorSkillBinding(record); return respond(record, 200);
  }
  if (skillAction) {
    const skillId = idOf(skillAction[1]); const action = skillAction[2]; const current = await repository.get("professor_skills", skillId);
    if (!current) return respond({ code: "PROFESSOR_SKILL_NOT_FOUND" }, 404);
    if (!canWrite(principal)) return forbidden();
    const body = await readBody(request);
    if (action === "versions" || action === "usage") return respond({ skillId, versions: Array.isArray(current.payload.versions) ? current.payload.versions : [], usage: current.payload.usage ?? [] });
    if (action === "hide") current.payload = { ...current.payload, hiddenByProfessor: true, hiddenReason: body.reason ?? "" };
    else if (action === "restore") current.payload = { ...current.payload, hiddenByProfessor: false };
    else current.payload = { ...current.payload, status: action === "trial" ? "trial" : action === "activate" ? "active" : "trash" };
    current.status = String(current.payload.status ?? current.status); current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveProfessorSkill(current); return respond(current);
  }
  if (canonicalWorkItems) {
    const projectId = idOf(canonicalWorkItems[1]); const itemId = idOf(canonicalWorkItems[2]);
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET") {
      const item = itemId ? await repository.get("development_work_items", itemId) : await repository.list("development_work_items", "project_id=?", [projectId]);
      if (itemId && item && String(item.payload.projectId ?? item.payload.project_id ?? "") !== projectId) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return item ? respond(item) : itemId ? respond({ code: "WORK_ITEM_NOT_FOUND" }, 404) : respond(item);
    }
    if (!canWrite(principal)) return forbidden(); const body = await readBody(request); const id = itemId || nextId(body); const existing = itemId ? await repository.get("development_work_items", id) : undefined;
    if (body.status === "todo" && principal.role === "professor") return respond({ code: "DEVELOPMENT_WORK_ITEM_TODO_REQUIRES_REVIEW" }, 409);
    const previousStatus = existing ? String(existing.payload.status ?? existing.status ?? "suspend") : undefined;
    const record = entity(id, body, existing?.payload ?? { id, projectId, status: "suspend" }); record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt; await repository.saveWorkItem(record); await dispatchWorkItemEvent(record, previousStatus); return respond(record, existing ? 200 : 201);
  }
  if (canonicalWorkItemAction) {
    const itemId = idOf(canonicalWorkItemAction[1]); const action = canonicalWorkItemAction[2]; const current = await repository.get("development_work_items", itemId);
    if (!current) return respond({ code: "WORK_ITEM_NOT_FOUND" }, 404);
    if (action === "events") return respond(await repository.list("development_work_item_events", "work_item_id=?", [itemId]));
    if (!canWrite(principal)) return forbidden(); const body = await readBody(request);
    if (action === "claim") {
      const claim = entity(nextId(body), { ...body, workItemId: itemId }, { workItemId: itemId, status: "claimed" }); await repository.saveClaim(claim); return respond(claim, 201);
    }
    const nextStatus = action === "manual-todo" ? "todo" : typeof body.status === "string" ? body.status : undefined;
    if (!nextStatus) return respond({ code: "WORK_ITEM_STATUS_REQUIRED" }, 400);
    const previousStatus = String(current.payload.status ?? current.status ?? "suspend");
    try {
      const actor: WorkItemTransitionActor = { kind: principal.role === "foreman" ? "foreman" : principal.role === "professor" ? "professor" : "user", id: principal.professorId ?? principal.role ?? "user", ...(action === "manual-todo" ? { reason: String(body.reason ?? "") } : {}) };
      const transitioned = transitionDevelopmentWorkItem(persistedDevelopmentWorkItem(current), nextStatus as DevelopmentWorkItemStatus, actor, Number(current.revision ?? 1), now());
      current.payload = { ...current.payload, ...transitioned.item, ...(action === "manual-todo" ? { manualOverride: { by: principal.professorId ?? principal.role, reason: String(body.reason ?? "") } } : {}) };
      current.status = transitioned.item.status; current.revision = transitioned.item.revision; current.updatedAt = now(); await repository.saveWorkItem(current);
      const event = entity(`${itemId}:${current.revision}`, transitioned.event as unknown as Record<string, unknown>, { workItemId: itemId, eventType: action }); await repository.saveWorkItemEvent(event);
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "DEVELOPMENT_WORK_ITEM_TRANSITION_INVALID" }, 409);
    }
    await dispatchWorkItemEvent(current, previousStatus);
    return respond(current);
  }
  if (canonicalProjectResource) {
    const projectId = idOf(canonicalProjectResource[1]); const kind = canonicalProjectResource[2]!;
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const table = tableFor(kind)!;
    if (method === "GET") return respond(await repository.list(table, "project_id=?", [projectId]));
    if (!canWrite(principal)) return forbidden(); const body = await readBody(request); const record = entity(nextId(body), body, { projectId });
    if (kind === "repositories") await repository.saveRepository(record);
    else if (kind === "environments") {
      const environment = String(body.kind ?? body.environment ?? "").toLowerCase(); if (principal.role === "professor" && environment === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
      await repository.saveEnvironment(record);
    } else await repository.saveActionDefinition(record);
    return respond(record, 201);
  }
  if (developmentEnvironment) {
    const projectId = idOf(developmentEnvironment[1]); const kind = idOf(developmentEnvironment[2]);
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const rows = await repository.list("project_environments", "project_id=? AND environment_kind=?", [projectId, kind]);
    const current = rows[0];
    if (method === "GET") return current ? respond(current) : respond({ code: "PROJECT_ENVIRONMENT_NOT_FOUND" }, 404);
    if (!canWrite(principal)) return forbidden(); const body = await readBody(request); const record = current ?? entity(`${projectId}:${kind}`, { ...body, kind }, { projectId, kind });
    record.payload = { ...record.payload, ...body, projectId, kind }; record.status = String(record.payload.status ?? record.status); record.revision = Number(record.revision ?? 0) + 1; record.updatedAt = now(); await repository.saveEnvironment(record); return respond(record, current ? 200 : 201);
  }
  if (developmentEnvironmentAction) {
    const id = idOf(developmentEnvironmentAction[1]); const action = developmentEnvironmentAction[2]; const current = await repository.get("project_environments", id);
    if (!current) return respond({ code: "PROJECT_ENVIRONMENT_NOT_FOUND" }, 404);
    if (!canWrite(principal)) return forbidden();
    if (principal.role === "professor" && action === "promote" && String(current.payload.kind ?? current.payload.environment ?? "") === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
    current.status = action === "verify" ? "ready" : action === "promote" ? "promoted" : "rolled_back"; current.payload = { ...current.payload, status: current.status, ...(action === "promote" ? { currentRevision: String((await readBody(request)).revision ?? current.payload.currentRevision ?? "") } : {}) }; current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveEnvironment(current); return respond(current);
  }
  if (developmentActionRun) {
    const definitionId = idOf(developmentActionRun[1]); const definition = await repository.get("mao_action_definitions", definitionId);
    if (!definition) return respond({ code: "MAO_ACTION_NOT_FOUND" }, 404);
    const environment = String(definition.payload.environment ?? definition.payload.kind ?? "development"); if (principal.role === "professor" && environment === "production") return respond({ code: "MAO_ACTION_PRODUCTION_READ_ONLY" }, 403);
    if (!canWrite(principal)) return forbidden(); const body = await readBody(request);
    const run = entity(nextId(body), { ...body, definitionId, projectId: definition.payload.projectId, environment }, { definitionId, projectId: definition.payload.projectId, environment, status: "queued", definitionRevision: definition.payload.revision ?? "1" });
    if (actionRuntime) {
      const actionDefinition = {
        ...definition.payload,
        id: definition.id,
        projectId: String(definition.payload.projectId),
        name: String(definition.payload.name ?? definition.id),
        revision: String(definition.payload.revision ?? "1"),
        environment: environment as "development" | "test" | "production",
        steps: Array.isArray(definition.payload.steps) ? definition.payload.steps : [],
        inputSchema: (definition.payload.inputSchema ?? {}) as Record<string, unknown>,
        outputSchema: (definition.payload.outputSchema ?? {}) as Record<string, unknown>,
        enabled: definition.payload.enabled !== false,
      } as import("./mao-actions").MaoActionDefinition;
      try {
        const started = await actionRuntime.start(actionDefinition, {
          actor: principal.role === "professor" ? "professor" : principal.role === "foreman" ? "foreman" : "operator",
          productionApproved: principal.productionApproved === true || principal.role === "foreman" || principal.role === "admin",
          boundOperator: principal.boundOperator === true,
          input: body,
          runId: run.id,
        });
        void actionRuntime.execute(started.id, actionDefinition);
        return respond({ ...run, payload: started }, 202);
      } catch (error) {
        return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_START_FAILED" }, 400);
      }
    }
    await repository.saveActionRun(run); return respond(run, 202);
  }
  if (developmentActionRunById) {
    const runId = idOf(developmentActionRunById[1]); const run = await repository.get("mao_action_runs", runId); if (!run) return respond({ code: "MAO_ACTION_RUN_NOT_FOUND" }, 404);
    if (!developmentActionRunById[2] && method === "GET") return respond(run);
    if (developmentActionRunById[2] === "reconcile" && method === "POST") {
      if (!canWrite(principal)) return forbidden();
      const body = await readBody(request);
      if (actionRuntime) {
        try {
          const reconciled = await actionRuntime.reconcile(runId, body.outcome === "succeeded" ? "succeeded" : "failed", {
            receiptId: String(body.receiptId ?? ""),
            ...(body.output !== undefined ? { output: body.output } : {}),
            ...(typeof body.error === "string" ? { error: body.error } : {}),
          });
          return respond({ ...run, status: reconciled.status, payload: reconciled });
        } catch (error) {
          return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_RECONCILE_FAILED" }, 400);
        }
      }
      if (run.status !== "unknown") return respond({ code: "MAO_ACTION_RECONCILE_REQUIRED" }, 409);
      run.status = body.outcome === "succeeded" ? "succeeded" : "failed";
      run.payload = { ...run.payload, ...body, status: run.status, receiptId: body.receiptId };
      run.revision = Number(run.revision ?? 0) + 1;
      run.updatedAt = now();
      await repository.saveActionRun(run);
      return respond(run);
    }
    return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  }
  if (developmentAction) {
    const actionId = idOf(developmentAction[1]); const current = await repository.get("mao_action_definitions", actionId); if (!current) return respond({ code: "MAO_ACTION_NOT_FOUND" }, 404);
    if (method === "GET") return respond(current); if (!canWrite(principal)) return forbidden(); const body = await readBody(request); current.payload = { ...current.payload, ...body }; current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveActionDefinition(current); return respond(current);
  }
  if (developmentRepositoryAction) {
    const repositoryId = idOf(developmentRepositoryAction[1]); const action = developmentRepositoryAction[2]; const current = await repository.get("project_repositories", repositoryId); if (!current) return respond({ code: "PROJECT_REPOSITORY_NOT_FOUND" }, 404);
    const repo = repositoryFromEntity(current);
    if (!projectAllowed(principal, repo.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (!canWrite(principal)) return forbidden();
    if (action === "verify") {
      try { await requireExternalGitGrant(repo, "read"); }
      catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403); }
      if (!options.verifyRepository) return respond({ code: "PROJECT_REPOSITORY_VERIFIER_UNAVAILABLE" }, 503);
      try {
        const result = await options.verifyRepository({ repository: repo, ...(repo.identityId ? { identityId: repo.identityId } : {}) });
        current.payload = { ...current.payload, verificationStatus: result.verified ? "verified" : "failed", ...(result.verified ? { verifiedAt: now() } : {}), ...(result.reason ? { verificationReason: result.reason } : {}) };
        current.status = String(current.payload.verificationStatus); current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveRepository(current);
        return respond(current, result.verified ? 200 : 422);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_VERIFY_FAILED" }, 400); }
    }
    const body = await readBody(request);
    if (action === "token") {
      try { await requireExternalGitGrant(repo, "write"); }
      catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403); }
      try {
        const credential = parseGitTokenCredential({ ...body, provider: body.provider ?? repo.provider, host: body.host ?? repo.host });
        if (credential.provider !== repo.provider || credential.host !== repo.host) return respond({ code: "PROJECT_REPOSITORY_CREDENTIAL_SCOPE_MISMATCH" }, 400);
        const stored = options.storeTokenCredential ? await options.storeTokenCredential({ credential, repository: repo }) : { identityId: `vault://git/token/${repositoryId}` };
        current.payload = { ...current.payload, identityId: stored.identityId, credentialKind: "token", credentialAccount: credential.account, verificationStatus: "unverified" };
        current.status = "unverified"; current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveRepository(current);
        return respond({ repositoryId, identityId: stored.identityId, verificationStatus: "unverified" }, 202);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_TOKEN_INVALID" }, 400); }
    }
    if (action === "request-external-access") {
      const requestedAction = body.action === "write" || body.action === "create" ? body.action : "read";
      return respond({ repositoryId, action, requestedAction, status: "queued", requestId: nextId(body), requires: "foreman_grant" }, 202);
    }
    if (action === "create-remote") {
      if (principal.role !== "foreman" && principal.role !== "admin") return respond({ code: "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403);
      try {
        if (!options.foremanGrant) throw new Error("PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED");
        const requestInput = repositoryCreateRequest({ ...body, provider: body.provider ?? repo.provider, host: body.host ?? repo.host, owner: body.owner ?? repo.owner });
        const grant = await options.foremanGrant({ repository: repo, action: "create", principal });
        assertExternalGitGrant({ grant, repository: repo, action: "create", now: clock.now().getTime() });
        return respond({ repositoryId, action, requestId: nextId(body), status: "queued", private: requestInput.private !== false, request: requestInput }, 202);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_CREATE_REMOTE_INVALID" }, 400); }
    }
    return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  }
  if (developmentProject && method === "GET") {
    const projectId = idOf(developmentProject[1]);
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const [workItems, repositories, environments, actions, meetings, professors, subscriptions, allSkills, workItemEvents, actionRuns] = await Promise.all([
      repository.list("development_work_items", "project_id=?", [projectId]), repository.list("project_repositories", "project_id=?", [projectId]),
      repository.list("project_environments", "project_id=?", [projectId]), repository.list("mao_action_definitions", "project_id=?", [projectId]), repository.list("expert_meetings", "project_id=?", [projectId]),
      repository.list("professor_agents", "project_id=? OR project_id IS NULL", [projectId]),
      repository.list("professor_subscriptions", "project_id=?", [projectId]),
      // professor_skills stores project ownership in payload and has no
      // project_id column. Query it without a SQL predicate and filter the
      // projection by the canonical payload scope.
      repository.list("professor_skills"),
      repository.list("development_work_item_events", "work_item_id IN (SELECT id FROM development_work_items WHERE project_id=?)", [projectId]),
      repository.list("mao_action_runs", "project_id=?", [projectId]),
    ]);
    const skills = allSkills.filter((skill) => {
      const payload = skill.payload ?? {};
      const ownerProject = payload.projectId ?? payload.project_id;
      const scope = String(payload.scope ?? "");
      return ownerProject === undefined || ownerProject === null || ownerProject === projectId || scope === "platform" || scope === "group";
    });
    const audit = [...workItemEvents, ...actionRuns].sort((left, right) => String(right.createdAt ?? right.updatedAt ?? "").localeCompare(String(left.createdAt ?? left.updatedAt ?? "")));
    return respond({ projectId, workItems, repositories, environments, actions, actionRuns, meetings, professors, subscriptions, skills, audit });
  }
  if (subscriptions) {
    const projectId = idOf(subscriptions[1]); if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET") return respond(await repository.list("professor_subscriptions", "project_id=?", [projectId]));
    if (!canWrite(principal)) return forbidden(); const body = await readBody(request); const id = nextId(body);
    const record = entity(id, body, { id, projectId, status: "active" }); await repository.saveSubscription(record); return respond(record, 201);
  }
  if (claims) {
    const workItemId = idOf(claims[1]); if (method === "GET") return respond(await repository.list("development_work_item_claims", "work_item_id=?", [workItemId]));
    if (!canWrite(principal)) return forbidden(); const body = await readBody(request); const id = nextId(body); const record = entity(id, body, { id, workItemId, status: "claimed" });
    await repository.saveClaim(record); return respond(record, 201);
  }
  if (meetingAction) {
    const meetingId = idOf(meetingAction[1]); if (!canWrite(principal)) return forbidden();
    if (meetingAction[2] === "forks" && method === "GET") return respond(await repository.list("expert_meeting_forks", "meeting_id=?", [meetingId]));
    if (meetingAction[2] === "forks" && method === "POST") {
      const body = await readBody(request); const professorId = String(body.professorId ?? principal.professorId ?? ""); const forkDigest = String(body.forkDigest ?? "");
      if (!professorId || !/^sha256:[0-9a-f]{64}$/.test(forkDigest)) return respond({ code: "PROFESSOR_MEETING_FORK_REQUIRED" }, 400);
      const id = nextId(body); const record = entity(id, body, { id, meetingId, professorId, forkDigest }); await repository.saveExpertMeetingFork(record); return respond(record, 201);
    }
    if (meetingAction[2] === "approve" && method === "POST") {
      const current = await repository.get("expert_meetings", meetingId); if (!current) return respond({ error: "meeting was not found" }, 404);
      const forks = await repository.list("expert_meeting_forks", "meeting_id=?", [meetingId]); if (!forks.length) return respond({ code: "PROFESSOR_MEETING_FORK_REQUIRED" }, 409);
      current.status = "approved"; current.payload = { ...current.payload, status: "approved", approvedBy: principal.professorId ?? principal.role }; await repository.saveExpertMeeting(current); return respond(current);
    }
  }
  if (runs) {
    if (!runtime) return respond({ code: "PROFESSOR_RUNTIME_UNAVAILABLE" }, 503);
    const professorId = idOf(runs[1]); const runId = idOf(runs[2]); const action = runs[3];
    if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method === "GET" && !runId) return respond(await runtime.list(professorId));
    if (method === "GET" && runId) { const run = await runtime.get(runId); return run ? respond(run) : respond({ code: "PROFESSOR_RUN_NOT_FOUND" }, 404); }
    if (action) {
      if (method !== "POST" || !canWrite(principal)) return method === "POST" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const run = action === "pause" ? await runtime.pause(runId) : action === "resume" ? await runtime.resume(runId) : await runtime.cancel(runId);
      return respond(run);
    }
    if (method !== "POST" || !canWrite(principal)) return method === "POST" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await readBody(request);
    if (typeof body.permissionDigest !== "string" || !body.permissionDigest || typeof body.effort !== "string" || !body.effort) return respond({ code: "PROFESSOR_RUN_INPUT_INVALID" }, 400);
    const input = { ...body, professorId, promptLayers: Array.isArray(body.promptLayers) ? body.promptLayers : [] } as unknown as ProfessorRunInput;
    try {
      const run = await runtime.start(input);
      if (options.runtimeWorker && run.id) void options.runtimeWorker.dispatch(run.id).catch(() => undefined);
      return respond(run, 201);
    }
    catch (error) { return respond({ code: error instanceof Error ? error.message : String(error) }, 400); }
  }
  if (professorRunAlias) {
    if (!runtime) return respond({ code: "PROFESSOR_RUNTIME_UNAVAILABLE" }, 503);
    const runId = idOf(professorRunAlias[1]); const action = professorRunAlias[2]; const run = await runtime.get(runId);
    if (!run) return respond({ code: "PROFESSOR_RUN_NOT_FOUND" }, 404);
    if (principal.role === "professor" && principal.professorId !== run.professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (!action && method === "GET") return respond(run);
    if (!action || method !== "POST" || !canWrite(principal)) return respond({ code: method === "POST" ? "FORBIDDEN_ROLE" : "METHOD_NOT_ALLOWED" }, method === "POST" ? 403 : 405);
    const next = action === "pause" ? await runtime.pause(runId) : action === "resume" ? await runtime.resume(runId) : await runtime.cancel(runId); return respond(next);
  }
  if (professors) {
    const professorId = idOf(professors[1]);
    if (professors[2] === "messages") {
      if (!professorId) return respond({ code: "PROFESSOR_ID_REQUIRED" }, 400);
      if (method === "GET") return respond(await repository.list("professor_messages", "recipient_id=? OR sender_id=?", [professorId, professorId]));
      if (method !== "POST" || !canWrite(principal)) return method === "POST" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const body = await readBody(request); const senderId = principal.professorId ?? String(body.senderId ?? "");
      if (!senderId || (principal.role === "professor" && senderId !== principal.professorId)) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
      const idempotencyKey = typeof body.idempotencyKey === "string" && body.idempotencyKey.trim() ? body.idempotencyKey.trim() : undefined;
      if (idempotencyKey) {
        const prior = await repository.list("professor_messages", "payload LIKE ?", [`%${idempotencyKey}%`]);
        if (prior[0]) return respond(prior[0], 200);
      }
      if (runtime && typeof (runtime as ProfessorRuntime & { sendMessage?: unknown }).sendMessage === "function") {
        const result = await runtime.sendMessage(senderId, professorId, body.body ?? body.message ?? "", { ...(body.projectId ? { projectId: String(body.projectId) } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) });
        return respond(result, 201);
      }
      const id = nextId(body);
      const record = entity(id, body, { senderId, recipientId: professorId, status: "queued" });
      await repository.saveProfessorMessage(record);
      return respond({ ...record, payload: record.payload }, 201);
    }
    if (method === "GET") {
      if (professorId) { const item = await repository.get("professor_agents", professorId); return item ? respond(item) : respond({ error: "professor was not found" }, 404); }
      return respond(await repository.list("professor_agents"));
    }
    if (!["POST", "PUT", "PATCH"].includes(method) || !canWrite(principal)) return method === "GET" ? respond({ code: "METHOD_NOT_ALLOWED" }, 405) : forbidden();
    const body = await readBody(request); const id = professorId || nextId(body);
    if (principal.role === "professor" && principal.professorId && id !== principal.professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    const existing = await repository.get("professor_agents", id); const record = entity(id, body, existing?.payload ?? { id, role: "developer", enabled: true });
    record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt;
    await repository.saveProfessorAgent(record); return respond(record, existing ? 200 : 201);
  }
  if (skills) {
    const skillId = idOf(skills[1]);
    if (method === "GET") { const item = skillId ? await repository.get("professor_skills", skillId) : await repository.list("professor_skills"); return item ? respond(item) : skillId ? respond({ error: "skill was not found" }, 404) : respond(item); }
    if (!canWrite(principal)) return forbidden();
    const body = await readBody(request); const id = skillId || nextId(body);
    if (method === "DELETE") {
      const current = await repository.get("professor_skills", id); if (!current) return respond({ error: "skill was not found" }, 404);
      const scope = String(current.payload.scope ?? "personal"); const owner = String(current.payload.ownerProfessorId ?? current.payload.owner_professor_id ?? "");
      if (scope !== "personal" || (principal.role === "professor" && owner !== principal.professorId)) return respond({ code: "PROFESSOR_SKILL_DELETE_FORBIDDEN" }, 403);
      current.status = "trash"; current.payload = { ...current.payload, status: "trash" }; await repository.saveProfessorSkill(current); return respond(current);
    }
    const existing = await repository.get("professor_skills", id); const record = entity(id, body, existing?.payload ?? { id, scope: "personal", ownerProfessorId: principal.professorId, status: "draft" });
    record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt; await repository.saveProfessorSkill(record); return respond(record, existing ? 200 : 201);
  }
  if (workItems) {
    const projectId = idOf(workItems[1]); const itemId = idOf(workItems[2]);
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET") {
      const item = itemId ? await repository.get("development_work_items", itemId) : await repository.list("development_work_items", "project_id=?", [projectId]);
      if (itemId && item && String(item.payload.projectId ?? item.payload.project_id ?? "") !== projectId) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return item ? respond(item) : itemId ? respond({ error: "work item was not found" }, 404) : respond(item);
    }
    if (!canWrite(principal)) return forbidden();
    const body = await readBody(request); const id = itemId || nextId(body); const existing = itemId ? await repository.get("development_work_items", id) : undefined;
    const previousStatus = existing ? String(existing.payload.status ?? existing.status ?? "suspend") : undefined;
    const record = entity(id, body, existing?.payload ?? { id, projectId, status: "suspend" }); record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt; await repository.saveWorkItem(record); await dispatchWorkItemEvent(record, previousStatus); return respond(record, existing ? 200 : 201);
  }
  if (projectResource) {
    const projectId = idOf(projectResource[1]); if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const kind = projectResource[2]!; const table = tableFor(kind)!;
    if (method === "GET") return respond(await repository.list(table, "project_id=?", [projectId]));
    if (!canWrite(principal)) return forbidden();
    const body = await readBody(request);
    const environment = String(body.kind ?? body.environment ?? body.environmentKind ?? "").toLowerCase();
    if (principal.role === "professor" && environment === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
    const id = nextId(body); const record = entity(id, body, { id, projectId });
    if (kind === "repositories") await repository.saveRepository(record); else if (kind === "environments") await repository.saveEnvironment(record); else await repository.saveActionDefinition(record);
    return respond(record, 201);
  }
  if (meetings) {
    const meetingId = idOf(meetings[1]);
    if (method === "GET") { const item = meetingId ? await repository.get("expert_meetings", meetingId) : await repository.list("expert_meetings"); return item ? respond(item) : meetingId ? respond({ error: "meeting was not found" }, 404) : respond(item); }
    if (!canWrite(principal)) return forbidden();
    const body = await readBody(request); const id = meetingId || nextId(body); const existing = meetingId ? await repository.get("expert_meetings", id) : undefined; const record = entity(id, body, existing?.payload ?? { id, status: "open" }); record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt; await repository.saveExpertMeeting(record); return respond(record, existing ? 200 : 201);
  }
  return undefined;
}
