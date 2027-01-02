import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import { handleDelegationHttp, handleProfessorMessageHttp } from "./delegation-http";
import { handlePerformanceHttp } from "./performance-http";
import { handleDiagnosticHttp } from "./diagnostic-http";
import { handleLearningHttp } from "./learning-http";
import { handleIdeaHttp } from "./idea-http";
import { handleAdversarialReviewHttp } from "./adversarial-review-http";
import { provisionPerfProfessor } from "./professor-defaults";
import { resolveProfessorPromptLayers, type ProfessorRuntime, type ProfessorRunInput } from "./professor-runtime";
import type { ProfessorRuntimeWorker } from "./professor-runtime";
import type { ProfessorClaimWorker } from "./professor-claim-worker";
import type { MaoActionRuntime } from "./mao-action-runtime";
import { createHash } from "node:crypto";
import {
  addExpertMeetingParticipant,
  appendExpertMeetingMessage,
  authorizeSuspendToTodo,
  beginExpertDeliberation,
  createExpertMeeting,
  createProfessorStateFork,
  decideExpertMeeting,
  requestExpertDecision,
  startExpertMeeting,
  archiveExpertMeeting,
  type ExpertMeeting,
} from "./expert-meetings";
import { professorSubscriptionDispatcher, persistedDevelopmentWorkItem, workItemAutomationGate, type DevelopmentSubscriptionDispatcher } from "./development-subscription-dispatcher";
import { developmentWorkItemStatuses, developmentWorkItemTypes, matchesProfessorSubscription, transitionDevelopmentWorkItem, type DevelopmentWorkItemStatus, type WorkItemTransitionActor } from "./development-work-items";
import { projectHumanLocks, withReviewTransaction } from "./human-lock-context";
import { canManagePlatformLocks, isHuman } from "./human-lock-http";
import { replyMeetingDelegation, requestMeetingDelegation, saveMeetingAdvisory, type DelegatedMeeting } from "./expert-meeting-advisory";
import { assertEnvironmentPromotionOrder, transitionEnvironment, type EnvironmentKind, type ProjectEnvironment } from "./development-environments";
import { assertActionPermission, transitionActionRun, validateActionDefinition, type ActionRun } from "./mao-actions";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { addProfessorSkillVersion, assertExternalProfessorSkillDependenciesVerified, assertProfessorSkillCanTrash, createProfessorSkill, createProfessorSkillFromPstackCandidate, hideProfessorSkill, restoreProfessorSkill, transitionProfessorSkillStatus, validateProfessorSkill, type ProfessorSkill, type ProfessorSkillReview } from "./professor-skills";
import { defaultProfessorToolBindings, professorDelegationGrant, professorSkillDigests, professorToolBindingDigest, updateProfessorToolBinding, validateProfessorToolBinding, type ProfessorToolBinding } from "./professor-catalog";
import { loadProfessorSkillDetails, summarizeProfessorSkills, summarizeProfessorTools } from "./professor-capability-pack";
import { normalizeProfessorAgentPayload, resolveProfessorPrompt, transitionProfessorStatus, validateProfessorAgent, type ProfessorAgent } from "./professor-domain";
import { resolveProfessorExecutionPolicy } from "./professor-execution-policy";
import { importPstack, pstackSkillCandidates, PROFESSOR_PSTACK_ROOT } from "./pstack-importer";
import { createGitProviderAdapter, GitProviderTransportError } from "./git-provider-adapter";
import { handleOperatorPerceptionHttp, type OperatorPerceptionHttpOptions } from "./operator-perception-http";
import { projectPerceptionStructure, projectScriptBinding } from "./operator-perception-registry";
import { handleQaProfessorHttp, type QaProfessorHttpOptions } from "./qa-professor-http";
import { projectCurrentQaAcceptance, qaActionBinding } from "./qa-professor-evidence";
import { handleFactorySystemsProfessorHttp } from "./factory-systems-professor-http";
import { handleSkillEvaluationHttp } from "./skill-evaluation-http";
import {
  assertExternalGitGrant,
  createGitOAuthPkceStart,
  oauthCallbackExpectation,
  parseGitTokenCredential,
  repositoryCreateRequest,
  validateGitOAuthCallback,
  validateProjectRepository,
  validateProjectRepositories,
  type ExternalGitGrant,
  type OAuthPkceStart,
  type ProjectRepository,
} from "./project-repositories";

type Principal = { role?: string; principalId?: string; principalKind?: string; principalName?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean; productionApproved?: boolean; boundOperator?: boolean };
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
/** Stable accountability id for Professor records and work-item receipts. */
const principalActorId = (principal: Principal, fallback = "unknown") => principal.principalId ?? principal.professorId ?? principal.role ?? fallback;
const readBody = async (request: Request): Promise<Record<string, unknown>> => {
  const value = await request.json().catch(() => ({}));
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
/**
 * Request bodies are data only. Host-owned identity, capability and proof
 * fields must never be allowed to override the principal resolved by the
 * control plane. Professor callers may still submit ordinary domain fields,
 * while these host facts are ignored and rebuilt from the route/principal.
 */
const professorHostFields = new Set([
  "capabilities", "productionWrite", "author", "authorContext", "grant",
  "professorId", "professor_id", "groupId", "group_id", "groupIds", "group_ids", "scope", "scopeId", "scope_id",
  "projectId", "project_id", "projectIds", "project_ids", "ownerProfessorId", "owner_professor_id",
  "businessSystemId", "business_system_id", "businessSystemIds", "business_system_ids",
  "senderId", "recipientId", "principal", "fork", "forkDigest",
  "perceptionStructure", "outputProof", "promotionProof", "currentStructure",
  "executionIntent", "executionSource", "workItemType", "subagentsEnabled", "allowAutonomousEscalation", "effortSelection", "executionPolicyRevision", "executionPolicyReason",
]);
const readCommandBody = async (request: Request, principal: Principal): Promise<Record<string, unknown>> => {
  const body = await readBody(request);
  if (principal.role !== "professor") return body;
  const sanitized = { ...body };
  for (const field of professorHostFields) delete sanitized[field];
  return sanitized;
};
const idOf = (value: string | undefined) => value ? decodeURIComponent(value) : "";
const redactProjection = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(redactProjection);
  if (!value || typeof value !== "object") return value;
  return redactRecord(value);
};
const redactRecord = (value: object): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    result[key] = lower.includes("secret") || lower.includes("token") || lower.includes("password") || lower.includes("credential") || lower.includes("privatekey") ? "[REDACTED]" : redactProjection(item);
  }
  return result;
};
const publicSshProjection = (row: PersistedEntity) => {
  const value = { id: row.id, ...row.payload, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt } as Record<string, unknown>;
  delete value.credentialRef;
  delete value.leaseToken;
  delete value.leaseUntil;
  if (value.hostKeyPin && typeof value.hostKeyPin === "object") value.hostKeyPin = { fingerprint: (value.hostKeyPin as Record<string, unknown>).fingerprint };
  return value;
};
const toEntity = (id: string, body: Record<string, unknown>, defaults: Record<string, unknown>, at: string): PersistedEntity => {
  const payload = { ...defaults, ...body };
  return { id, status: typeof payload.status === "string" ? payload.status : "active", revision: 1, payload, createdAt: at, updatedAt: at };
};
const defaultClock = new SystemClock();
export type GitRepositoryHttpOptions = {
  oauth?: Partial<Record<"github" | "gitlab", { clientId: string; authorizationUrl: string; clientSecretRef?: string }>> & { redirectUri?: string; scopes?: string[]; ttlMs?: number };
  /** Persists OAuth PKCE material and provider credentials by opaque reference. */
  gitCredentialVault?: {
    put: (reference: string, value: string) => Promise<void>;
    get: (reference: string) => Promise<string | undefined>;
    delete?: (reference: string) => Promise<void>;
  };
  providerFetch?: typeof fetch;
  exchangeOAuthCode?: (input: { start: OAuthPkceStart; code: string; repository: ProjectRepository }) => Promise<{ identityId: string; verified?: boolean }>;
  storeTokenCredential?: (input: { credential: ReturnType<typeof parseGitTokenCredential>; repository: ProjectRepository }) => Promise<{ identityId: string }>;
  verifyRepository?: (input: { repository: ProjectRepository; identityId?: string }) => Promise<{ verified: boolean; reason?: string }>;
  /** Provider adapter for an already-granted external access request. */
  requestExternalAccess?: (input: { repository: ProjectRepository; action: "read" | "write" | "create"; requestId: string }) => Promise<{ status: "accepted" | "queued" | "failed"; providerReceiptId?: string; reason?: string }>;
  /** Provider adapter for creating a remote. The idempotency key must be forwarded to the provider. */
  createRemote?: (input: { repository: ProjectRepository; request: ReturnType<typeof repositoryCreateRequest>; requestId: string; identityId?: string }) => Promise<{ remoteId: string; remoteUrl: string; private: boolean; providerReceiptId: string; defaultBranch?: string }>;
  /** Read-only provider lookup used after a create response is lost. It must never issue a second create. */
  reconcileCreateRemote?: (input: { repository: ProjectRepository; request: ReturnType<typeof repositoryCreateRequest>; requestId: string; identityId?: string }) => Promise<{ remoteId: string; remoteUrl: string; private: boolean; providerReceiptId: string; defaultBranch?: string }>;
  foremanGrant?: (input: { repository: ProjectRepository; action: "read" | "write" | "create"; principal: Principal }) => Promise<ExternalGitGrant | undefined>;
};
type ProfessorDevelopmentHttpOptions = { clock?: Clock; uuid?: () => string; subscriptionDispatcher?: DevelopmentSubscriptionDispatcher; runtimeWorker?: ProfessorRuntimeWorker; claimWorker?: ProfessorClaimWorker; perception?: OperatorPerceptionHttpOptions; qa?: QaProfessorHttpOptions } & GitRepositoryHttpOptions;

type OAuthFlow = { id: string; repositoryId: string; projectId: string; start: OAuthPkceStart; returnTo?: string; consumed?: { identityId?: string; verified: boolean; repositoryId: string }; failed?: { code: string } };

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
  if (relative.startsWith("/performance/")) {
    const worker = options.runtimeWorker;
    return handlePerformanceHttp(request, relative, principal, repository, respond,
      runtime && worker ? id => runtime.dispatchDelegation(id, worker) : undefined);
  }
  const diagnosticRoute = await handleDiagnosticHttp(request, pathname, principal, repository, respond, prefix);
  if (diagnosticRoute) return diagnosticRoute;
  const learningRoute = await handleLearningHttp(request, pathname, principal, repository, respond, prefix, options);
  if (learningRoute) return learningRoute;
  const ideaRoute = await handleIdeaHttp(request, pathname, principal, repository, respond, prefix, options);
  if (ideaRoute) return ideaRoute;
  const adversarialRoute = await handleAdversarialReviewHttp(request, relative, principal, repository, respond, prefix);
  if (adversarialRoute) return adversarialRoute;
  const delegationRoute = await handleDelegationHttp(request, relative, principal, repository, respond, runtime, options.runtimeWorker);
  if (delegationRoute) return delegationRoute;
  const perceptionRoute = await handleOperatorPerceptionHttp(request, pathname, principal, repository, respond, prefix, options.perception);
  if (perceptionRoute) return perceptionRoute;
  const factoryRoute = await handleFactorySystemsProfessorHttp(request, pathname, principal, repository, respond, prefix, options);
  if (factoryRoute) return factoryRoute;
  const skillEvaluationRoute = await handleSkillEvaluationHttp(request, pathname, principal, repository, respond, prefix);
  if (skillEvaluationRoute) return skillEvaluationRoute;
  const clock = options.clock ?? defaultClock;
  const uuid = options.uuid ?? randomUuid;
  const now = () => clock.now().toISOString();
  const nextId = (body: Record<string, unknown>) => typeof body.id === "string" && body.id ? body.id : uuid();
  const entity = (id: string, body: Record<string, unknown>, defaults: Record<string, unknown> = {}) => toEntity(id, body, defaults, now());
  const vaultPut = async (reference: string, value: string) => {
    if (!options.gitCredentialVault) throw new Error("PROJECT_REPOSITORY_VAULT_UNAVAILABLE");
    await options.gitCredentialVault.put(reference, value);
  };
  const vaultGet = async (reference: string) => options.gitCredentialVault?.get(reference);
  const vaultDelete = async (reference: string) => options.gitCredentialVault?.delete?.(reference);
  const providerAdapter = createGitProviderAdapter({ fetch: options.providerFetch, readCredential: vaultGet });
  const saveRepositoryAuth = async (record: PersistedEntity) => {
    const save = (repository as unknown as { saveRepositoryAuth?: (value: PersistedEntity) => Promise<unknown> }).saveRepositoryAuth;
    if (typeof save === "function") await save.call(repository, record);
  };
  const saveGitProviderSession = async (record: PersistedEntity) => {
    const save = (repository as unknown as { saveGitProviderSession?: (value: PersistedEntity) => Promise<unknown> }).saveGitProviderSession;
    if (typeof save === "function") await save.call(repository, record);
  };
  const saveActionReceipt = async (record: PersistedEntity) => {
    const save = (repository as unknown as { saveActionReceipt?: (value: PersistedEntity) => Promise<unknown> }).saveActionReceipt;
    if (typeof save === "function") await save.call(repository, record);
  };
  const saveProfessorTool = async (record: PersistedEntity, tx = repository) => {
    if (typeof tx.saveProfessorToolBinding === "function") return tx.saveProfessorToolBinding(record);
    return tx.save("professor_tool_bindings", record);
  };
  const saveProfessorAudit = async (record: PersistedEntity, tx = repository) => {
    if (typeof tx.saveProfessorAuditEvent === "function") return tx.saveProfessorAuditEvent(record);
    return tx.save("professor_audit_events", record);
  };
  const auditProfessorChange = async (action: string, target: string, actor: Principal, beforeRevision: number | undefined, afterRevision: number, payload: Record<string, unknown> = {}, tx = repository) => {
    const at = now();
    const body = { action, target, actorId: principalActorId(actor), beforeRevision, afterRevision, ...payload };
    await saveProfessorAudit(entity(`${target}:${afterRevision}:${at}`, body, { projectId: payload.projectId ?? null, actorId: principalActorId(actor), action, target, beforeRevision, afterRevision, digest: digestValue(body) }), tx);
  };
  const repositoryReceipt = async (input: {
    id: string; repositoryId: string; projectId: string; action: string; status: string; payload?: Record<string, unknown>;
  }) => {
    const payload = { repositoryId: input.repositoryId, projectId: input.projectId, action: input.action, status: input.status, ...(input.payload ?? {}) };
    await saveActionReceipt(entity(input.id, payload, { projectId: input.projectId, runId: `git:${input.repositoryId}`, step: input.action, attempt: 1, effectState: input.status }));
  };
  const subscriptionDispatcher = options.subscriptionDispatcher ?? professorSubscriptionDispatcher(repository, { clock, uuid });
  const dispatchWorkItemEvent = async (record: PersistedEntity, previousStatus?: string) => {
    const item = persistedDevelopmentWorkItem(record);
    const eventType = item.status === "todo" && previousStatus !== "todo" ? "work_item.todo" : previousStatus === undefined ? "work_item.created" : "work_item.updated";
    const dispatched = await subscriptionDispatcher.dispatch({ type: eventType, workItem: item, at: now() });
    if (options.claimWorker) {
      for (const claim of dispatched.claims) void options.claimWorker.dispatchClaim(claim.id).catch(() => undefined);
    }
  };
  const professors = new RegExp("^/professors(?:/([^/]+))?(?:/(messages))?$").exec(relative);
  const runs = new RegExp("^/professors/([^/]+)/runs(?:/([^/]+)(?:/(pause|resume|cancel|escalate))?)?$").exec(relative);
  const professorRunAlias = new RegExp("^/professor-runs/([^/]+)(?:/(pause|resume|cancel|escalate))?$").exec(relative);
  const skills = new RegExp("^/professor-skills(?:/([^/]+))?$").exec(relative);
  const workItems = new RegExp("^/projects/([^/]+)/work-items(?:/([^/]+))?$").exec(relative);
  const developmentProject = new RegExp("^/development/projects/([^/]+)$").exec(relative);
  const developmentRebindTasks = new RegExp("^/development/projects/([^/]+)/rebind-tasks(?:/([^/]+))?$").exec(relative);
  const developmentRebindTask = new RegExp("^/development/rebind-tasks/([^/]+)$").exec(relative);
  const projectResource = new RegExp("^/projects/([^/]+)/(repositories|environments|actions)$").exec(relative);
  const meetings = new RegExp("^/expert-meetings(?:/([^/]+))?$").exec(relative);
  const meetingAction = new RegExp("^/expert-meetings/([^/]+)/(forks|messages|start|deliberate|request-decision|approve|reject|archive)$").exec(relative);
  const subscriptions = new RegExp("^/projects/([^/]+)/subscriptions$").exec(relative);
  const claims = new RegExp("^/work-items/([^/]+)/claims$").exec(relative);
  const professorGroups = new RegExp("^/professor-groups(?:/([^/]+))?$").exec(relative);
  const professorAction = new RegExp("^/professors/([^/]+)/(enable|disable|pause|effort)$").exec(relative);
  const professorTools = new RegExp("^/professors/([^/]+)/tools(?:/([^/]+))?$ ".trim()).exec(relative);
  const professorSkillCatalog = new RegExp("^/professors/([^/]+)/skills/catalog$").exec(relative);
  const professorSkillDetails = new RegExp("^/professors/([^/]+)/skills/details$").exec(relative);
  const professorToolCatalog = new RegExp("^/professors/([^/]+)/tools/catalog$").exec(relative);
  const professorPrompts = new RegExp("^/professors/([^/]+)/prompts(?:/([^/]+))?$").exec(relative);
  const professorOwnedSkills = new RegExp("^/professors/([^/]+)/skills(?:/([^/]+))?$").exec(relative);
  const skillAction = new RegExp("^/professor-skills/([^/]+)/(trial|activate|review|hide|trash|restore|versions|usage)$").exec(relative);
  const pstackImportRoute = new RegExp("^/professor-skills/import-pstack$").exec(relative);
  const canonicalWorkItems = new RegExp("^/development/projects/([^/]+)/work-items(?:/([^/]+))?$").exec(relative);
  const canonicalWorkItemAction = new RegExp("^/development/work-items/([^/]+)/(claim|status|manual-todo|events)$").exec(relative);
  const canonicalProjectResource = new RegExp("^/development/projects/([^/]+)/(repositories|environments|actions)$").exec(relative);
  const developmentEnvironment = new RegExp("^/development/projects/([^/]+)/environments/([^/]+)$").exec(relative);
  const developmentAction = new RegExp("^/development/actions/([^/]+)$").exec(relative);
  const developmentActionRun = new RegExp("^/development/actions/([^/]+)/run$").exec(relative);
  const developmentActionRunById = new RegExp("^/development/action-runs/([^/]+)(?:/(reconcile|cancel|rollback))?$").exec(relative);
  const developmentRepositoryAction = new RegExp("^/development/repositories/([^/]+)/(verify|token|request-external-access|create-remote)$").exec(relative);
  const developmentRepositoryReconcile = new RegExp("^/development/repositories/([^/]+)/create-remote/reconcile$").exec(relative);
  const developmentRepositoryOAuthStart = new RegExp("^/development/repositories/([^/]+)/oauth/start$").exec(relative);
  const developmentRepositoryInventory = new RegExp("^/development/repositories/([^/]+)/provider-repositories$").exec(relative);
  const gitOAuthCallback = new RegExp("^/git/oauth/(?:([^/]+)/)?callback$").exec(relative);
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
      credentialKind: payload.credentialKind === "oauth2" ? "oauth2" : "token",
      writeAllowed: payload.writeAllowed === true,
      verificationStatus: String(payload.verificationStatus ?? current.status ?? "unverified") as ProjectRepository["verificationStatus"],
      ...(typeof payload.verifiedAt === "string" ? { verifiedAt: payload.verifiedAt } : {}),
    };
  };
  const digestValue = (value: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)).digest("hex")}`;
  const digestOrHash = (value: unknown, fallback: unknown = value) => typeof value === "string" && /^(?:sha256:)?[a-f0-9]{32,128}$/i.test(value) ? (value.startsWith("sha256:") ? value : `sha256:${value}`) : digestValue(fallback);
  const bindRepository = async (projectId: string, body: Record<string, unknown>) => {
    try {
      const repo = validateProjectRepository({
        id: nextId(body), projectId, provider: body.provider, host: body.host, owner: body.owner, name: body.name,
        remoteUrl: body.remoteUrl, purpose: body.purpose, defaultBranch: body.defaultBranch, private: body.private, writeAllowed: body.writeAllowed,
      });
      return await withReviewTransaction(repository, async tx => {
        if (await tx.get("project_repositories", repo.id)) return respond({ code: "PROJECT_REPOSITORY_DUPLICATE_ID" }, 409);
        const existing = await tx.list("project_repositories", "project_id=?", [projectId]);
        validateProjectRepositories([...existing.map(repositoryFromEntity), repo]);
        const record = entity(repo.id, { ...repo, status: "unverified" });
        await tx.saveRepository(record);
        return respond(record, 201);
      });
    } catch (error) {
      if (error instanceof Error && error.message === "COMMAND_REVISION_CONFLICT") return respond({ code: error.message }, 409);
      return respond({ code: error instanceof Error && error.message.startsWith("PROJECT_REPOSITORY_") ? error.message : "PROJECT_REPOSITORY_BIND_FAILED" }, 400);
    }
  };
  const listBindings = async (projectId: string) => {
    const bindings = await repository.list("project_repositories", "project_id=?", [projectId]);
    const receipts = await repository.list("mao_action_receipts", "project_id=? AND step=? AND effect_state=?", [projectId, "create-remote", "unknown"]);
    return bindings.map(row => {
      const pending = receipts.find(receipt => receipt.payload.repositoryId === row.id && receipt.payload.status === "unknown");
      return pending ? { ...row, payload: { ...row.payload, requestId: pending.payload.requestId, needsReconcile: true, receiptId: pending.id } } : row;
    });
  };
  const professorFork = async (professorId: string, projectId: string | undefined, taskId: string | undefined, workItem: PersistedEntity | undefined, meetingId: string) => {
    const professor = await repository.get("professor_agents", professorId);
    if (!professor) throw new Error("PROFESSOR_NOT_FOUND");
    const payload = professor.payload ?? {};
    const promptLayers = await resolveProfessorPromptLayers(repository, { professorId, ...(projectId ? { projectId } : {}), ...(taskId ? { taskId, workItemId: taskId } : {}), promptLayers: [] });
    const promptDigest = resolveProfessorPrompt(promptLayers, now()).digest;
    const bindings = await repository.list("professor_skill_bindings");
    const skills = await repository.list("professor_skills");
    const skillIds = bindings.filter(row => String(row.payload.professorId ?? row.payload.professor_id ?? "") === professorId && row.payload.enabled !== false && row.payload.hiddenByProfessor !== true)
      .map(row => String(row.payload.skillId ?? row.payload.skill_id ?? ""));
    let skillDigests: string[];
    try {
      skillDigests = professorSkillDigests(
        skills.map(row => row.payload as never),
        bindings.filter(row => row.payload.professorId === professorId && skillIds.includes(String(row.payload.skillId ?? row.payload.skill_id ?? ""))).map(row => row.payload as never),
      );
    } catch {
      skillDigests = skillIds.map(skillId => {
        const skill = skills.find(row => row.id === skillId);
        return digestOrHash(skill?.payload.digest ?? skill?.payload.versionDigest ?? skillId, { skillId, skill: skill?.payload ?? {} });
      });
    }
    const grants = await repository.list("professor_grants", "professor_id=?", [professorId]);
    const grantPayloads = grants.filter(row => String(row.payload.professorId ?? row.payload.professor_id ?? "") === professorId).map(row => row.payload);
    const permissionDigest = digestOrHash(grantPayloads[0]?.digest ?? grantPayloads[0]?.revision, { professorId, grants: grantPayloads });
    const repositories = projectId ? await repository.list("project_repositories", "project_id=?", [projectId]) : [];
    const repositoryRevisions: Record<string, string> = {};
    for (const row of repositories) repositoryRevisions[row.id] = digestOrHash(row.payload.currentRevision ?? row.payload.revision ?? row.revision, { id: row.id, payload: row.payload });
    const environmentRows = projectId ? await repository.list("project_environments", "project_id=?", [projectId]) : [];
    const fork = createProfessorStateFork({
      professorId,
      ...(taskId ? { taskId } : {}),
      promptDigest,
      skillDigests,
      effort: String(payload.effort ?? "high"),
      permissionDigest,
      grantDigest: digestValue(grantPayloads),
      subagentConfig: { enabled: payload.subagentsEnabled === true },
      repositoryRevisions,
      ...(workItem ? { workItemRevision: String(workItem.revision ?? workItem.payload.revision ?? "1") } : {}),
      ...(environmentRows[0] ? { environmentRevision: String(environmentRows[0].revision ?? environmentRows[0].payload.revision ?? "1") } : {}),
      artifactRefs: Array.isArray(payload.artifactRefs) ? payload.artifactRefs.filter((value): value is string => typeof value === "string") : [],
      createdAt: now(),
    }, `fork:${meetingId}:${professorId}`);
    return fork;
  };
  const qaRoute = await handleQaProfessorHttp(request, pathname, principal, repository, respond, prefix, { clock, uuid, ...options.qa });
  if (qaRoute) return qaRoute;
  const meetingFromRecord = (record: PersistedEntity): ExpertMeeting | undefined => {
    const payload = record.payload as Partial<ExpertMeeting>;
    const { proposerFork, proposerProfessorId, topic, budget = {} } = payload;
    if (!proposerFork || !proposerProfessorId || !topic) return undefined;
    return {
      ...payload, id: record.id, proposerFork, proposerProfessorId, topic, budget,
      status: String(payload.status ?? record.status) as ExpertMeeting["status"],
      participants: Array.isArray(payload.participants) ? payload.participants : [],
      messages: Array.isArray(payload.messages) ? payload.messages : [],
      createdAt: String(payload.createdAt ?? record.createdAt ?? now()),
      updatedAt: String(payload.updatedAt ?? record.updatedAt ?? now()),
    };
  };
  const saveMeeting = async (meeting: ExpertMeeting, revision: number, existing?: PersistedEntity, target = repository) => {
    const live = await target.get("expert_meetings", meeting.id);
    if (live?.revision !== existing?.revision || !!live !== !!existing) throw new Error("EXPERT_MEETING_REVISION_CONFLICT");
    const record: PersistedEntity = { id: meeting.id, status: meeting.status, revision, payload: { ...meeting, projectId: meeting.projectId, workItemId: meeting.workItemId, status: meeting.status }, createdAt: existing?.createdAt ?? meeting.createdAt, updatedAt: meeting.updatedAt };
    await target.saveExpertMeeting(record);
    return record;
  };
  const saveMeetingFork = async (meetingId: string, fork: ExpertMeeting["proposerFork"], role: string, target = repository) => {
    const record = entity(`${meetingId}:${fork.professorId}`, { meetingId, professorId: fork.professorId, forkDigest: fork.immutableDigest, role, fork }, { meetingId, professorId: fork.professorId, forkDigest: fork.immutableDigest });
    await target.saveExpertMeetingFork(record);
    return record;
  };
  const saveOAuthSession = async (flow: OAuthFlow, status: "pending" | "consumed" | "failed", extra: Record<string, unknown> = {}) => {
    const current = await repository.get("project_repository_auth", flow.repositoryId);
    const payload = {
      repositoryId: flow.repositoryId,
      projectId: flow.projectId,
      provider: flow.start.provider,
      authKind: "oauth2",
      flowId: flow.id,
      stateHash: oauthCallbackExpectation(flow.start).stateHash,
      cookieHash: oauthCallbackExpectation(flow.start).cookieHash,
      verifierRef: `vault://git/oauth/${flow.id}/pkce`,
      expiresAt: flow.start.expiresAt,
      status,
      ...(flow.returnTo ? { returnTo: flow.returnTo } : {}),
      ...extra,
    };
    const record: PersistedEntity = {
      id: flow.repositoryId,
      status,
      revision: Number(current?.revision ?? 0) + 1,
      payload,
      createdAt: current?.createdAt ?? now(),
      updatedAt: now(),
    };
    // A failed reauthorization must not replace the previously working credential.
    if (status === "consumed" || !current?.payload.vaultRef) await saveRepositoryAuth(record);
    await saveGitProviderSession({
      id: flow.id,
      status,
      revision: record.revision,
      payload: {
        repositoryId: flow.repositoryId,
        projectId: flow.projectId,
        provider: flow.start.provider,
        remote: extra.remote ?? undefined,
        stateHash: payload.stateHash,
        cookieHash: payload.cookieHash,
        verifierRef: payload.verifierRef,
        expiresAt: flow.start.expiresAt,
        callbackReceipt: extra.callbackReceipt ?? extra.receiptId ?? undefined,
        ...(flow.returnTo ? { returnTo: flow.returnTo } : {}),
        ...extra,
      },
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
    return record;
  };
  const loadOAuthFlow = async (session: PersistedEntity): Promise<OAuthFlow | undefined> => {
    const { id, payload } = session;
    const consumed = payload.callbackResult as OAuthFlow["consumed"];
    const failed = typeof payload.failureCode === "string" ? { code: payload.failureCode } : undefined;
    let start = {} as OAuthPkceStart;
    if (!consumed && !failed) {
      const serialized = await vaultGet(`vault://git/oauth/${id}/pkce`);
      if (!serialized) return undefined;
      try { start = JSON.parse(serialized) as OAuthPkceStart; } catch { return undefined; }
    }
    return { id, repositoryId: String(payload.repositoryId), projectId: String(payload.projectId), start,
      ...(typeof payload.returnTo === "string" ? { returnTo: payload.returnTo } : {}), consumed, failed };
  };
  const requireExternalGitGrant = async (repo: ProjectRepository, action: "read" | "write" | "create") => {
    if (principal.role === "admin" || principal.role === "foreman") return;
    if (!options.foremanGrant) throw new Error("PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED");
    const grant = await options.foremanGrant({ repository: repo, action, principal });
    assertExternalGitGrant({ grant, repository: repo, action, now: clock.now().getTime() });
  };
  const expectedRevision = (body: Record<string, unknown>, current: PersistedEntity): number => {
    const value = body.expectedRevision ?? body.revision;
    return value === undefined ? Number(current.revision ?? 1) : Number(value);
  };
  const workItemProjectId = (record: PersistedEntity) => String(record.payload.projectId ?? record.payload.project_id ?? "");
  const environmentFromEntity = (record: PersistedEntity): ProjectEnvironment => {
    const payload = record.payload;
    const kind = String(payload.kind ?? payload.environment ?? payload.environmentKind ?? "development") as EnvironmentKind;
    return {
      id: record.id,
      projectId: String(payload.projectId ?? payload.project_id ?? ""),
      kind,
      enabled: payload.enabled !== false,
      tagName: String(payload.tagName ?? payload.tag ?? `mao/${kind}`),
      repositoryIds: Array.isArray(payload.repositoryIds) ? payload.repositoryIds.map(String) : [],
      ...(payload.currentRevision !== undefined ? { currentRevision: String(payload.currentRevision) } : {}),
      ...(payload.previousRevision !== undefined ? { previousRevision: String(payload.previousRevision) } : {}),
      status: String(payload.status ?? record.status ?? "declared") as ProjectEnvironment["status"],
      ...(payload.configDigest !== undefined ? { configDigest: String(payload.configDigest) } : {}),
      dataPolicy: String(payload.dataPolicy ?? (kind === "production" ? "read-only" : "action-managed")) as ProjectEnvironment["dataPolicy"],
    };
  };
  const saveEnvironmentProjection = (record: PersistedEntity, environment: ProjectEnvironment) => {
    record.payload = { ...record.payload, ...environment, kind: environment.kind, projectId: environment.projectId };
    record.status = environment.status;
    record.revision = Number(record.revision ?? 0) + 1;
    record.updatedAt = now();
  };
  const claimForSubscription = async (item: PersistedEntity, body: Record<string, unknown>) => {
    const subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId : "";
    if (!subscriptionId) throw new Error("DEVELOPMENT_CLAIM_SUBSCRIPTION_REQUIRED");
    const subscriptionRow = await repository.get("professor_subscriptions", subscriptionId);
    if (!subscriptionRow) throw new Error("DEVELOPMENT_CLAIM_SUBSCRIPTION_NOT_FOUND");
    const subscription = { ...subscriptionRow.payload, id: subscriptionRow.id } as import("./development-work-items").ProfessorSubscription;
    if (subscriptionRow.status && subscriptionRow.status !== "active") throw new Error("DEVELOPMENT_CLAIM_SUBSCRIPTION_MISMATCH");
    const projectId = workItemProjectId(item);
    if (subscription.projectId && subscription.projectId !== projectId) throw new Error("DEVELOPMENT_CLAIM_PROJECT_MISMATCH");
    if (principal.role === "professor" && subscription.professorId !== principal.professorId) throw new Error("DEVELOPMENT_CLAIM_OWNER_MISMATCH");
    const workItem = persistedDevelopmentWorkItem(item);
    const eventType = typeof body.eventType === "string" && body.eventType ? body.eventType : "work_item.todo";
    if (eventType === "work_item.todo" && workItem.status !== "todo") throw new Error("DEVELOPMENT_CLAIM_STATUS_MISMATCH");
    if (!matchesProfessorSubscription(workItem, subscription, eventType)) throw new Error("DEVELOPMENT_CLAIM_SUBSCRIPTION_MISMATCH");
    const gate = await workItemAutomationGate(repository, workItem, now(), subscription.id);
    if (gate.reason) throw new Error(gate.reason);
    const result = await subscriptionDispatcher.dispatch({ type: eventType, workItem, at: now() }, [subscription]);
    if (result.claims[0]) {
      if (options.claimWorker) void options.claimWorker.dispatchClaim(result.claims[0].id).catch(() => undefined);
      return { claim: result.claims[0], created: true };
    }
    if (result.existing[0]) return { claim: result.existing[0], created: false };
    throw new Error(result.skipped[0]?.reason ?? "DEVELOPMENT_CLAIM_UNAVAILABLE");
  };
  if (pstackImportRoute) {
    if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal);
    const root = typeof body.root === "string" && body.root.trim() ? body.root : PROFESSOR_PSTACK_ROOT;
    if (root !== PROFESSOR_PSTACK_ROOT && principal.role !== "admin") return respond({ code: "PSTACK_ROOT_FORBIDDEN", root: PROFESSOR_PSTACK_ROOT }, 403);
    try {
      const imported = await importPstack(root);
      const created = [];
      const existingSkills = await repository.list("professor_skills");
      for (const candidate of pstackSkillCandidates(imported)) {
        const existing = existingSkills.find(record => {
          const provenance = (record.payload as Record<string, unknown>).provenance;
          return provenance && typeof provenance === "object" && (provenance as Record<string, unknown>).sourceDigest === imported.sourceDigest && (provenance as Record<string, unknown>).originalPath === candidate.sourceRef.split("#")[1];
        });
        if (existing) { created.push(existing); continue; }
        const skill = createProfessorSkillFromPstackCandidate({ id: nextId({}), candidate, imported, createdBy: principalActorId(principal, "foreman"), createdAt: now() });
        const record = entity(skill.id, skill as unknown as Record<string, unknown>, { ...skill, status: skill.status });
        record.status = skill.status;
        await repository.saveProfessorSkill(record);
        for (const version of skill.versions) await repository.saveProfessorSkillVersion({ id: version.id, status: "draft", revision: 1, payload: version, createdAt: version.createdAt, updatedAt: version.createdAt });
        for (const dependency of imported.externalDependencies) await repository.saveProfessorSkillDependency(entity(`${skill.id}:${dependency}`, { skillId: skill.id, dependency, status: "unverified" }));
        created.push(record);
      }
      return respond({ sourceDigest: imported.sourceDigest, pluginVersion: imported.pluginVersion, excludedPaths: imported.excludedPaths, externalDependencies: imported.externalDependencies, skills: created }, 201);
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "PSTACK_IMPORT_FAILED" }, 400);
    }
  }
  if (gitOAuthCallback) {
    if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const url = new URL(request.url);
    const state = url.searchParams.get("state");
    const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)mao_git_oauth=([^;]+)/)?.[1];
    if (!state || !cookie) return respond({ code: "PROJECT_REPOSITORY_OAUTH_CALLBACK_INVALID" }, 400);
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const session = gitOAuthCallback[1] ? await repository.get("git_provider_sessions", idOf(gitOAuthCallback[1]))
      : (await repository.list("git_provider_sessions", "state_hash=?", [hash(state)]))[0];
    if (!session) return respond({ code: "PROJECT_REPOSITORY_OAUTH_FLOW_NOT_FOUND" }, 404);
    if (!projectAllowed(principal, String(session.payload.projectId))) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (session.payload.stateHash !== hash(state) || session.payload.cookieHash !== hash(cookie)) return respond({ code: "PROJECT_REPOSITORY_OAUTH_STATE_MISMATCH" }, 400);
    const flow = await loadOAuthFlow(session);
    if (!flow) return respond({ code: "PROJECT_REPOSITORY_OAUTH_FLOW_NOT_FOUND" }, 404);
    const receiptId = `git-oauth:${flow.id}`;
    const completed = () => flow.returnTo && request.headers.get("accept")?.includes("text/html")
      ? new Response(null, { status: 303, headers: { location: flow.returnTo, "cache-control": "no-store", "referrer-policy": "no-referrer" } })
      : respond({ ...flow.consumed, receiptId, ...(flow.returnTo ? { returnTo: flow.returnTo } : {}) }, 200);
    if (flow.consumed) return completed();
    if (flow.failed) return respond({ code: flow.failed.code, receiptId, ...(flow.returnTo ? { returnTo: flow.returnTo } : {}) }, 400);
    const current = await repository.get("project_repositories", flow.repositoryId);
    if (!current) return respond({ code: "PROJECT_REPOSITORY_NOT_FOUND" }, 404);
    const repo = repositoryFromEntity(current);
    if (repo.projectId !== flow.projectId || repo.provider !== flow.start.provider) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    try { await requireExternalGitGrant(repo, "write"); }
    catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403); }
    // Claim the one-time callback before contacting the provider, including across processes.
    if (typeof repository.stateDatabase === "function") {
      const claim = await repository.stateDatabase().query("UPDATE git_provider_sessions SET callback_receipt=? WHERE id=? AND callback_receipt IS NULL").run(receiptId, flow.id);
      if (!claim.changes) return respond({ code: "PROJECT_REPOSITORY_OAUTH_EXCHANGE_IN_PROGRESS", receiptId }, 409);
    }
    const pkceRef = `vault://git/oauth/${flow.id}/pkce`;
    const failed = async (code: string) => {
      await saveOAuthSession(flow, "failed", { failureCode: code, callbackReceipt: receiptId });
      await repositoryReceipt({ id: receiptId, repositoryId: flow.repositoryId, projectId: flow.projectId, action: "oauth-callback", status: "failed", payload: { receiptId, failureCode: code } });
      return respond({ code, receiptId, ...(flow.returnTo ? { returnTo: flow.returnTo } : {}) }, 400);
    };
    try {
      let code: string;
      try {
        ({ code } = validateGitOAuthCallback({ state, code: url.searchParams.get("code"), cookieValue: cookie, now: clock.now().getTime() }, oauthCallbackExpectation(flow.start)));
      } catch (error) {
        return await failed(error instanceof Error ? error.message : "PROJECT_REPOSITORY_OAUTH_CALLBACK_INVALID");
      }
      let exchanged: { identityId: string; verified?: boolean };
      try {
        if (options.exchangeOAuthCode) {
          exchanged = await options.exchangeOAuthCode({ start: flow.start, code, repository: repo });
        } else {
          const config = options.oauth?.[repo.provider];
          if (!config || config.clientId !== flow.start.clientId || new URL(config.authorizationUrl).origin !== new URL(flow.start.authorizationUrl).origin) {
            return await failed("PROJECT_REPOSITORY_OAUTH_CONFIG_REQUIRED");
          }
          const token = await providerAdapter.exchangeOAuthCode(repo, flow.start, code, config.clientSecretRef);
          exchanged = { identityId: `vault://git/oauth/${flow.id}` };
          await vaultPut(exchanged.identityId, token);
        }
      } catch {
        return await failed("PROJECT_REPOSITORY_OAUTH_EXCHANGE_FAILED");
      }
      current.payload = { ...current.payload, identityId: exchanged.identityId, credentialKind: "oauth2", verificationStatus: exchanged.verified ? "verified" : "unverified", verifiedAt: exchanged.verified ? now() : undefined, verificationReason: undefined };
      current.status = String(current.payload.verificationStatus);
      current.revision = Number(current.revision ?? 0) + 1;
      current.updatedAt = now();
      await repository.saveRepository(current);
      flow.consumed = { repositoryId: flow.repositoryId, identityId: exchanged.identityId, verified: exchanged.verified === true };
      await saveOAuthSession(flow, "consumed", { vaultRef: exchanged.identityId, callbackResult: flow.consumed, credentialKind: "oauth2", callbackReceipt: receiptId });
      await repositoryReceipt({ id: receiptId, repositoryId: flow.repositoryId, projectId: flow.projectId, action: "oauth-callback", status: "succeeded", payload: { receiptId, verified: exchanged.verified === true } });
      return completed();
    } finally {
      await vaultDelete(pkceRef);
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
    const body = await readCommandBody(request, principal);
    const configured = options.oauth?.[repo.provider];
    const clientId = String(configured?.clientId ?? "");
    const authorizationUrl = String(configured?.authorizationUrl ?? "");
    const redirectUri = String(options.oauth?.redirectUri ?? "");
    const returnTo = typeof body.returnTo === "string" ? body.returnTo.trim() : undefined;
    if (returnTo && (!returnTo.startsWith("/") || returnTo.startsWith("//") || /[\\\u0000-\u001f]/.test(returnTo) || returnTo.length > 2048)) return respond({ code: "PROJECT_REPOSITORY_RETURN_TO_INVALID" }, 400);
    if (!clientId || !authorizationUrl || !redirectUri) return respond({ code: "PROJECT_REPOSITORY_OAUTH_CONFIG_REQUIRED" }, 503);
    try {
      const start = createGitOAuthPkceStart({ provider: repo.provider, clientId, authorizationUrl, redirectUri, scopes: options.oauth?.scopes, now: clock.now().getTime(), ttlMs: options.oauth?.ttlMs });
      if (new URL(start.authorizationUrl).origin !== `https://${repo.host}`) return respond({ code: "PROJECT_REPOSITORY_OAUTH_HOST_MISMATCH" }, 400);
      const flowId = uuid();
      const flow: OAuthFlow = { id: flowId, repositoryId, projectId: repo.projectId, start, ...(returnTo ? { returnTo } : {}) };
      await vaultPut(`vault://git/oauth/${flowId}/pkce`, JSON.stringify(start));
      await saveOAuthSession(flow, "pending");
      await repositoryReceipt({ id: `git-oauth:${flowId}:start`, repositoryId, projectId: repo.projectId, action: "oauth-start", status: "pending", payload: { receiptId: `git-oauth:${flowId}:start`, flowId, expiresAt: start.expiresAt } });
      return jsonWithHeaders({ flowId, repositoryId, projectId: repo.projectId, provider: repo.provider, authorizationUrl: start.authorizationUrl, state: start.state, expiresAt: start.expiresAt, ...(returnTo ? { returnTo } : {}) }, 201, {
        "set-cookie": `mao_git_oauth=${start.cookieValue}; HttpOnly; SameSite=Lax; Path=${prefix}/git/oauth/${redirectUri.startsWith("https:") ? "; Secure" : ""}`,
      });
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_OAUTH_START_FAILED" }, 400);
    }
  }
  if (developmentRepositoryInventory) {
    const repositoryId = idOf(developmentRepositoryInventory[1]);
    if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const current = await repository.get("project_repositories", repositoryId);
    if (!current) return respond({ code: "PROJECT_REPOSITORY_NOT_FOUND" }, 404);
    const repo = repositoryFromEntity(current);
    if (!projectAllowed(principal, repo.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    try { await requireExternalGitGrant(repo, "read"); }
    catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403); }
    if (!repo.identityId || !options.gitCredentialVault) return respond({ code: "PROJECT_REPOSITORY_PROVIDER_CREDENTIAL_UNAVAILABLE" }, 409);
    const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
    try {
      const items = await providerAdapter.listRepositories(repo, query);
      const receiptId = `git-provider-list:${repositoryId}:${query || "all"}`;
      await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "provider-list", status: "succeeded", payload: { receiptId, query, count: items.length } });
      return respond({ repositoryId, projectId: repo.projectId, provider: repo.provider, query, items, receiptId });
    } catch (error) {
      const code = error instanceof Error ? error.message : "PROJECT_REPOSITORY_PROVIDER_LIST_FAILED";
      const receiptId = `git-provider-list:${repositoryId}:${query || "all"}`;
      await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "provider-list", status: "failed", payload: { receiptId, query, code } });
      return respond({ code, receiptId }, 502);
    }
  }
  if (professorGroups) {
    const groupId = idOf(professorGroups[1]);
    if (method === "GET") {
      const item = groupId ? await repository.get("professor_groups", groupId) : await repository.list("professor_groups");
      return item ? respond(item) : groupId ? respond({ code: "PROFESSOR_GROUP_NOT_FOUND" }, 404) : respond(item);
    }
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal); const id = groupId || nextId(body); const existing = groupId ? await repository.get("professor_groups", id) : undefined;
    const record = entity(id, body, existing?.payload ?? { id, scope: "platform", enabled: true }); record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt;
    await repository.saveProfessorGroup(record); return respond(record, existing ? 200 : 201);
  }
  if (professorSkillCatalog || professorSkillDetails || professorToolCatalog) {
    const route = professorSkillCatalog ?? professorSkillDetails ?? professorToolCatalog;
    const professorId = idOf(route![1]);
    const currentProfessor = await repository.get("professor_agents", professorId);
    if (!currentProfessor) return respond({ code: "PROFESSOR_NOT_FOUND" }, 404);
    if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method !== "GET") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const query = new URL(request.url).searchParams;
    const projectId = query.get("projectId")?.trim() || undefined;
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const skillRows = await repository.list("professor_skills");
    const bindingRows = await repository.list("professor_skill_bindings", "professor_id=?", [professorId]);
    const skillPayloads = skillRows.map(row => row.payload as never).filter((skill: Record<string, unknown>) => {
      const ownerProject = typeof skill.projectId === "string" ? skill.projectId : undefined;
      return !ownerProject || !projectId || ownerProject === projectId;
    });
    const bindingPayloads = bindingRows.map(row => row.payload as never);
    if (professorSkillCatalog) return respond({ professorId, ...(projectId ? { projectId } : {}), ...summarizeProfessorSkills(skillPayloads, bindingPayloads) });
    if (professorSkillDetails) {
      const ids = (query.get("ids") ?? "").split(",").map(id => id.trim()).filter(Boolean);
      if (!ids.length) return respond({ code: "PROFESSOR_SKILL_IDS_REQUIRED" }, 400);
      try {
        const details = loadProfessorSkillDetails(skillPayloads, bindingPayloads, ids, { requireBinding: principal.role === "professor" });
        return respond({ professorId, ...(projectId ? { projectId } : {}), details });
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_SKILL_DETAIL_INVALID" }, 409); }
    }
    const toolRows = await repository.list("professor_tool_bindings", "professor_id=?", [professorId]);
    let toolPayloads = toolRows.map(row => row.payload as unknown as ProfessorToolBinding);
    if (!toolPayloads.length) toolPayloads = defaultProfessorToolBindings(professorId, String(currentProfessor.payload.kind ?? currentProfessor.payload.role ?? "developer"), now(), principalActorId(principal));
    return respond({ professorId, ...summarizeProfessorTools(toolPayloads) });
  }
  if (professorTools) {
    const professorId = idOf(professorTools[1]);
    const toolId = professorTools[2] ? idOf(professorTools[2]) : undefined;
    const currentProfessor = await repository.get("professor_agents", professorId);
    if (!currentProfessor) return respond({ code: "PROFESSOR_NOT_FOUND" }, 404);
    if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method === "GET") {
      const rows = await repository.list("professor_tool_bindings", "professor_id=?", [professorId]);
      return respond(toolId ? rows.find(row => String(row.payload.toolId ?? row.payload.tool_id ?? row.id.split(":").at(-1)) === toolId) ?? { code: "PROFESSOR_TOOL_NOT_FOUND" } : rows, toolId && !rows.some(row => String(row.payload.toolId ?? row.payload.tool_id ?? row.id.split(":").at(-1)) === toolId) ? 404 : 200);
    }
    if (method !== "PUT" && method !== "PATCH" || !canWrite(principal)) return method === "PUT" || method === "PATCH" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await readCommandBody(request, principal);
    const id = toolId ?? String(body.toolId ?? body.tool_id ?? "");
    if (!id) return respond({ code: "PROFESSOR_TOOL_ID_REQUIRED" }, 400);
    if (id.startsWith("delegation.") && principal.role === "professor") return forbidden();
    if (!projectAllowed(principal, currentProfessor.payload.projectId as string | undefined)) return forbidden();
    const existing = (await repository.list("professor_tool_bindings", "professor_id=?", [professorId])).find(row => String(row.payload.toolId ?? row.payload.tool_id ?? row.id.split(":").at(-1)) === id);
    try {
      const at = now();
      const fallback = defaultProfessorToolBindings(professorId, String(currentProfessor.payload.kind ?? currentProfessor.payload.role ?? "developer"), at, principalActorId(principal)).find(binding => binding.toolId === id);
      const current = (existing?.payload ?? fallback) as unknown as ProfessorToolBinding | undefined;
      if (!current) return respond({ code: "PROFESSOR_TOOL_ID_INVALID" }, 400);
      const next = existing
        ? updateProfessorToolBinding(current, { enabled: typeof body.enabled === "boolean" ? body.enabled : undefined, permission: body.permission as ProfessorToolBinding["permission"] | undefined, expectedRevision: Number(body.expectedRevision ?? existing.revision ?? current.revision), updatedBy: principalActorId(principal), updatedAt: at })
        : validateProfessorToolBinding({ ...current, ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}), ...(body.permission ? { permission: body.permission as ProfessorToolBinding["permission"] } : {}), updatedBy: principalActorId(principal), updatedAt: at });
      const record = entity(existing?.id || `${professorId}:${id}`, { ...next, status: next.enabled ? "active" : "disabled" });
      record.revision = next.revision;
      record.createdAt = existing?.createdAt ?? at;
      await saveProfessorTool(record);
      await auditProfessorChange("professor.tool_binding.update", record.id, principal, existing?.revision, record.revision, { professorId, toolId: id });
      return respond(record, existing ? 200 : 201);
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_TOOL_BINDING_INVALID" }, 409); }
  }
  if (professorAction) {
    const professorId = idOf(professorAction[1]); if (!canWrite(principal)) return forbidden();
    if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    const current = await repository.get("professor_agents", professorId); if (!current) return respond({ code: "PROFESSOR_NOT_FOUND" }, 404);
    const body = await readCommandBody(request, principal); const action = professorAction[2];
    const beforeRevision = Number(current.revision ?? 1);
    const status = action === "enable" ? "active" : action === "pause" ? "paused" : action === "disable" ? "disabled" : undefined;
    if (status) {
      try { transitionProfessorStatus(String(current.payload.status ?? current.status) as never, status as never); }
      catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_STATUS_TRANSITION_INVALID" }, 409); }
    }
    current.payload = { ...current.payload, ...(action === "effort" ? { effort: body.effort } : { status }) };
    current.status = String(current.payload.status ?? current.status); current.revision = beforeRevision + 1; current.updatedAt = now();
    try { validateProfessorAgent(current.payload as unknown as ProfessorAgent); } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_AGENT_INVALID" }, 400); }
    await repository.saveProfessorAgent(current); await auditProfessorChange(`professor.${action}`, professorId, principal, beforeRevision, current.revision); return respond(current);
  }
  if (professorPrompts) {
    const professorId = idOf(professorPrompts[1]); if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method === "GET") {
      const query = new URL(request.url).searchParams;
      const projectId = query.get("projectId")?.trim() || undefined;
      const repositoryId = query.get("repositoryId")?.trim() || undefined;
      const workItemId = query.get("workItemId")?.trim() || query.get("taskId")?.trim() || undefined;
      if (projectId && !projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (projectId || repositoryId || workItemId || query.get("includeInherited") === "true") {
        const layers = await resolveProfessorPromptLayers(repository, { professorId, ...(projectId ? { projectId } : {}), ...(repositoryId ? { repositoryId } : {}), ...(workItemId ? { taskId: workItemId, workItemId } : {}), promptLayers: [] });
        return respond(layers);
      }
      return respond(await repository.list("professor_prompt_revisions", "scope_id=?", [professorId]));
    }
    if (method !== "PUT" || !canWrite(principal)) return method === "PUT" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await readCommandBody(request, principal);
    const layerKey = idOf(professorPrompts[2]) || String(body.layer ?? body.id ?? "default");
    const pathParts = layerKey.split(":");
    const requestedScope = typeof body.scope === "string" ? body.scope : (pathParts[0] === "global" || pathParts[0] === "group" || pathParts[0] === "professor" || pathParts[0] === "project" || pathParts[0] === "repository" || pathParts[0] === "work-item" ? pathParts[0] : "professor");
    const scope = requestedScope as "global" | "group" | "professor" | "project" | "repository" | "work-item";
    if (!["global", "group", "professor", "project", "repository", "work-item"].includes(scope)) return respond({ code: "PROFESSOR_PROMPT_SCOPE_INVALID" }, 400);
    if (principal.role === "professor" && scope !== "professor") return respond({ code: "PROFESSOR_PROMPT_SCOPE_FORBIDDEN" }, 403);
    const fromPath = pathParts.length > 1 ? pathParts.slice(1).join(":") : undefined;
    const scopeId = scope === "global" ? undefined : (typeof body.scopeId === "string" && body.scopeId.trim() ? body.scopeId.trim() : (scope === "professor" ? professorId : fromPath));
    if (scope !== "global" && !scopeId) return respond({ code: "PROFESSOR_PROMPT_SCOPE_ID_REQUIRED" }, 400);
    if (scope === "professor" && scopeId !== professorId) return respond({ code: "PROFESSOR_PROMPT_SCOPE_MISMATCH" }, 403);
    if (scope === "project" && !projectAllowed(principal, scopeId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const promptBody = typeof body.body === "string" ? body.body.trim() : typeof body.text === "string" ? body.text.trim() : "";
    if (!promptBody || promptBody.length > 200_000) return respond({ code: "PROFESSOR_PROMPT_BODY_INVALID" }, 400);
    const where = scopeId === undefined ? "scope=? AND scope_id IS NULL" : "scope=? AND scope_id=?";
    const rows = await repository.list("professor_prompt_revisions", where, scopeId === undefined ? [scope] : [scope, scopeId]);
    const legacyId = `${professorId}:${layerKey}`;
    const legacy = await repository.get("professor_prompt_revisions", legacyId);
    const existing = [...rows, ...(legacy ? [legacy] : [])].sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
    const previousRevision = Number(existing?.revision ?? 0);
    if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== previousRevision) return respond({ code: "PROFESSOR_PROMPT_REVISION_CONFLICT" }, 409);
    const revision = previousRevision + 1;
    const version = typeof body.version === "string" && body.version.trim() ? body.version.trim() : (existing?.payload.version ? `${String(existing.payload.version)}.${revision}` : `1.0.${revision}`);
    const digest = digestValue({ schema: "mao.professor-prompt/1", professorId, scope, ...(scopeId ? { scopeId } : {}), body: promptBody, version, revision });
    const promptId = `prompt:${professorId}:${scope}:${scopeId ?? "global"}:${revision}`;
    const auditReceiptId = `prompt-audit:${promptId}`;
    const payload = { id: promptId, professorId, scope, ...(scopeId ? { scopeId } : {}), body: promptBody, text: promptBody, digest, version, revision, enabled: body.enabled !== false, updatedBy: principalActorId(principal), createdBy: existing?.payload.createdBy ?? principalActorId(principal), auditReceiptId };
    const record = entity(promptId, payload, { id: promptId, scope, scopeId: scopeId ?? null, digest, status: payload.enabled ? "active" : "disabled" });
    record.revision = revision;
    await repository.saveProfessorPromptRevision(record);
    await auditProfessorChange("professor.prompt.update", promptId, principal, previousRevision || undefined, revision, { professorId, promptId: `${professorId}:${layerKey}`, scope, ...(scopeId ? { scopeId } : {}), version, digest, auditReceiptId });
    return respond(record, existing ? 200 : 201);
  }
  if (professorOwnedSkills) {
    const professorId = idOf(professorOwnedSkills[1]); if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method === "GET") return respond(await repository.list("professor_skill_bindings", "professor_id=?", [professorId]));
    if (method !== "PUT" || !canWrite(principal)) return method === "PUT" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await readCommandBody(request, principal); const skillId = idOf(professorOwnedSkills[2]) || String(body.skillId ?? ""); if (!skillId) return respond({ code: "PROFESSOR_SKILL_ID_REQUIRED" }, 400);
    const record = entity(`${professorId}:${skillId}`, { ...body, professorId, skillId }, { professorId, skillId, enabled: body.enabled !== false, hiddenByProfessor: body.hiddenByProfessor === true, pinnedVersion: String(body.pinnedVersion ?? body.version ?? ""), revision: 1, updatedBy: principalActorId(principal) });
    await repository.saveProfessorSkillBinding(record); return respond(record, 200);
  }
  if (skillAction) {
    const skillId = idOf(skillAction[1]); const action = skillAction[2]; const current = await repository.get("professor_skills", skillId);
    if (!current) return respond({ code: "PROFESSOR_SKILL_NOT_FOUND" }, 404);
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal);
    if (action === "versions") {
      const versions = await repository.list("professor_skill_versions", "skill_id=?", [skillId]);
      return respond({ skillId, versions: versions.length ? versions : (Array.isArray(current.payload.versions) ? current.payload.versions : []) });
    }
    if (action === "usage") {
      const bindings = await repository.list("professor_skill_bindings", "skill_id=?", [skillId]);
      const runs = await repository.list("professor_runs", "payload LIKE ?", [`%${skillId}%`]);
      return respond({ skillId, usage: { bindings, runs } });
    }
    try {
      const skill = current.payload as unknown as ProfessorSkill;
      validateProfessorSkill(skill);
      if (action === "review") {
        if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
        const version = skill.versions.find(item => item.version === skill.currentVersion);
        if (!version) return respond({ code: "PROFESSOR_SKILL_CURRENT_VERSION_MISSING" }, 409);
        const decision = body.decision === "approved" || body.decision === "rejected" ? body.decision : undefined;
        if (!decision) return respond({ code: "PROFESSOR_SKILL_REVIEW_DECISION_INVALID" }, 400);
        const reviewerId = principalActorId(principal);
        if (reviewerId === skill.ownerProfessorId && principal.role === "professor") return respond({ code: "PROFESSOR_SKILL_SELF_REVIEW_FORBIDDEN" }, 403);
        const receiptId = `skill-review:${skillId}:${version.id}:${uuid()}`;
        const review: ProfessorSkillReview = { id: `skill-review:${uuid()}`, skillId, versionId: version.id, reviewerId, decision, receiptId, createdAt: now() };
        await repository.saveProfessorSkillReview(entity(review.id, review as unknown as Record<string, unknown>, { skillId, versionId: version.id, reviewerId, decision, receiptId }));
        return respond({ review, receiptId }, 201);
      }
      let next: ProfessorSkill;
      if (action === "hide" || action === "restore") {
        const professorId = String(body.professorId ?? principal.professorId ?? "");
        const binding = (await repository.list("professor_skill_bindings", "professor_id=? AND skill_id=?", [professorId, skillId]))[0];
        if (!binding) return respond({ code: "PROFESSOR_SKILL_BINDING_NOT_FOUND" }, 404);
        const updated = action === "hide"
          ? hideProfessorSkill(binding.payload as never, professorId, String(body.reason ?? "hidden by professor"), now())
          : restoreProfessorSkill(binding.payload as never, professorId, now());
        binding.payload = updated as unknown as Record<string, unknown>; binding.revision = Number(updated.revision ?? Number(binding.revision ?? 0) + 1); binding.updatedAt = now();
        await repository.saveProfessorSkillBinding(binding); return respond(binding);
      }
      if (action === "trash") {
        const refs = await repository.list("professor_skill_bindings", "skill_id=? AND status NOT IN ('trash','disabled')", [skillId]);
        const runRefs = await repository.list("professor_runs", "payload LIKE ?", [`%${skillId}%`]).catch(() => []);
        const forkRefs = await repository.list("expert_meeting_forks", "payload LIKE ?", [`%${skillId}%`]).catch(() => []);
        const subscriptionRefs = await repository.list("professor_subscriptions", "payload LIKE ?", [`%${skillId}%`]).catch(() => []);
        refs.push(...runRefs.map(row => ({ ...row, status: "active", id: `run:${row.id}` })), ...forkRefs.map(row => ({ ...row, status: "active", id: `fork:${row.id}` })), ...subscriptionRefs.map(row => ({ ...row, status: "active", id: `subscription:${row.id}` })));
        assertProfessorSkillCanTrash(skill, principal.professorId ?? "", refs.map(reference => ({ kind: "binding", id: reference.id, active: reference.status !== "disabled" })));
      }
      const reviews = action === "activate"
        ? (await repository.list("professor_skill_reviews", "skill_id=?", [skillId])).map(row => row.payload as unknown as ProfessorSkillReview)
        : [];
      if (action === "activate") {
        const dependencies = await repository.list("professor_skill_dependencies", "skill_id=?", [skillId]);
        assertExternalProfessorSkillDependenciesVerified(skill, dependencies.map(row => row.payload as { dependency?: unknown; status?: unknown }));
      }
      next = transitionProfessorSkillStatus(skill, action === "trial" ? "trial" : action === "activate" ? "active" : "trash", principal.professorId, reviews);
      current.payload = next as unknown as Record<string, unknown>; current.status = next.status; current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveProfessorSkill(current);
      if (action === "trash") await repository.saveProfessorSkillTrash(entity(`${skillId}:${current.revision}`, { skillId, actorId: principalActorId(principal), reason: body.reason ?? "trashed", restoreStatus: "draft" }));
      return respond(current);
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_SKILL_ACTION_INVALID" }, 409); }
  }
  const workItemRoute = canonicalWorkItems ?? workItems;
  if (workItemRoute || canonicalWorkItemAction) {
    const projectId = workItemRoute ? idOf(workItemRoute[1]) : undefined;
    const itemId = idOf(workItemRoute?.[2] ?? canonicalWorkItemAction?.[1]);
    const action = canonicalWorkItemAction?.[2];
    if (projectId && !projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET" && !itemId) return respond(await repository.list("development_work_items", "project_id=?", [projectId]));
    if (action && method !== "POST" && action !== "events") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (method === "GET" || action === "claim" || action === "events") {
      const item = await repository.get("development_work_items", itemId);
      if (!item) return respond({ code: "WORK_ITEM_NOT_FOUND" }, 404);
      if ((projectId && workItemProjectId(item) !== projectId) || !projectAllowed(principal, workItemProjectId(item))) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (action === "events") return method === "GET" ? respond(await repository.list("development_work_item_events", "work_item_id=?", [itemId])) : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      if (!action) return respond(item);
      if (!canWrite(principal)) return forbidden();
      try {
        const result = await claimForSubscription(item, await readCommandBody(request, principal));
        return respond(result.claim, result.created ? 201 : 200);
      } catch (error) {
        return respond({ code: error instanceof Error ? error.message : "DEVELOPMENT_CLAIM_INVALID" }, 409);
      }
    }
    if (!canWrite(principal) && !(action === "manual-todo" && principal.role === "user")) return forbidden();
    const body = await readCommandBody(request, principal);
    if (body.parentId === undefined && body.parent_id !== undefined) body.parentId = body.parent_id;
    if (body.type === undefined) body.type = body.itemType ?? body.item_type;
    if (body.repositoryIds === undefined && body.repositoryId) body.repositoryIds = [body.repositoryId];
    for (const field of ["humanLock", "humanApproved", "approvalAuthority", "lockedBy", "manualOverride", "humanLockSnapshotDigest",
      "createdBy", "createdAt", "updatedAt", "project_id", "parent_id", "item_type", "itemType", "repositoryId"]) delete body[field];
    if (body.type === undefined) delete body.type;
    if (body.parentId != null && (typeof body.parentId !== "string" || !body.parentId.trim())) return respond({ code: "DEVELOPMENT_WORK_ITEM_PARENT_INVALID" }, 400);
    if ([body.labels, body.repositoryIds].some(values => values !== undefined &&
        (!Array.isArray(values) || values.some(value => typeof value !== "string" || !value.trim())))) return respond({ code: "DEVELOPMENT_WORK_ITEM_SELECTORS_INVALID" }, 400);
    const id = itemId || nextId(body);
    if (action === "manual-todo") body.status = "todo";
    if (action === "status" && !body.status) return respond({ code: "WORK_ITEM_STATUS_REQUIRED" }, 400);
    try {
      const result = await withReviewTransaction(repository, async tx => {
        const existing = await tx.get("development_work_items", id);
        if (!existing && action) return respond({ code: "WORK_ITEM_NOT_FOUND" }, 404);
        const scope = projectId ?? workItemProjectId(existing!);
        if (!projectAllowed(principal, scope) || (existing && workItemProjectId(existing) !== scope)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
        const previous = existing && persistedDevelopmentWorkItem(existing);
        const status = (body.status ?? previous?.status ?? "suspend") as DevelopmentWorkItemStatus;
        if (!developmentWorkItemStatuses.includes(status)) throw new Error("DEVELOPMENT_WORK_ITEM_STATUS_INVALID");
        if (existing && body.expectedRevision === undefined && body.revision === undefined) {
          if (!action && status === previous?.status && Object.keys(body).every(key => key === "status") && body.status) return respond(existing);
          throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_REQUIRED");
        }
        if (existing && expectedRevision(body, existing) !== previous?.revision) throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT");
        const at = now();
        const actor: WorkItemTransitionActor = { kind: principal.role === "foreman" ? "foreman" : principal.role === "professor" ? "professor" : "user", id: principalActorId(principal), reason: String(body.reason ?? "") };
        const advances = ["todo", "in_progress", "done"].includes(status);
        if (previous && (action || status !== previous.status)) {
          const gate = await workItemAutomationGate(tx, previous, at);
          if (advances && gate.reason) throw new Error(gate.reason);
          const transition = transitionDevelopmentWorkItem(previous, status, actor, previous.revision, at);
          const record = { ...existing!, status, revision: transition.item.revision, updatedAt: at,
            payload: { ...existing!.payload, ...transition.item, ...(action === "manual-todo" ? { manualOverride: { by: actor.id, reason: actor.reason } } : {}) } };
          await tx.saveWorkItem(record);
          await tx.saveWorkItemEvent(entity(`${id}:${record.revision}`, { ...transition.event, humanLockSnapshotDigest: gate.snapshotDigest }, { workItemId: id, eventType: action ?? "status" }));
          return { record, previousStatus: previous.status };
        }
        const revision = (previous?.revision ?? 0) + 1;
        const record = entity(id, { ...body, id, projectId: scope, status, revision, updatedAt: at, createdAt: existing?.createdAt ?? at,
          createdBy: previous?.createdBy ?? actor.id, type: body.type ?? previous?.type ?? "task" }, existing?.payload);
        record.revision = revision;
        record.createdAt = existing?.createdAt ?? at;
        const proposed = persistedDevelopmentWorkItem(record);
        if (!developmentWorkItemTypes.includes(proposed.type) || previous && previous.type !== proposed.type) throw new Error("DEVELOPMENT_WORK_ITEM_TYPE_INVALID");
        if (previous) {
          const gate = await workItemAutomationGate(tx, previous, at);
          if (gate.locked && (previous.parentId !== proposed.parentId || digestValue(previous.labels) !== digestValue(proposed.labels)
              || digestValue(previous.repositoryIds) !== digestValue(proposed.repositoryIds))) throw new Error("HUMAN_LOCK_SELECTOR_CHANGE_FORBIDDEN");
        }
        const gate = await workItemAutomationGate(tx, proposed, at, undefined, true);
        if (advances && gate.reason) throw new Error(gate.reason);
        if (!previous && advances && principal.role === "professor") throw new Error("DEVELOPMENT_WORK_ITEM_TODO_REQUIRES_REVIEW");
        await tx.saveWorkItem(record);
        return { record, previousStatus: previous?.status };
      });
      if (result instanceof Response) return result;
      await dispatchWorkItemEvent(result.record, result.previousStatus);
      return respond(result.record, result.previousStatus ? 200 : 201);
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "DEVELOPMENT_WORK_ITEM_TRANSITION_INVALID" }, 409);
    }
  }
  if (canonicalProjectResource) {
    const projectId = idOf(canonicalProjectResource[1]); const kind = canonicalProjectResource[2]!;
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const table = tableFor(kind)!;
    if (method === "GET") return respond(kind === "repositories" ? await listBindings(projectId) : await repository.list(table, "project_id=?", [projectId]));
    if (!canWrite(principal)) return forbidden(); const body = await readCommandBody(request, principal); const record = entity(nextId(body), body, { projectId }); record.payload = { ...record.payload, projectId };
    if (kind === "repositories") return bindRepository(projectId, body);
    else if (kind === "environments") {
      const environment = String(body.kind ?? body.environment ?? "").toLowerCase(); if (principal.role === "professor" && environment === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
      await repository.saveEnvironment(record);
    } else {
      const environment = String(body.environment ?? body.kind ?? "development").toLowerCase(); if (principal.role === "professor" && environment === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
      await repository.saveActionDefinition(record);
    }
    return respond(record, 201);
  }
  if (developmentEnvironment) {
    const projectId = idOf(developmentEnvironment[1]); const kind = idOf(developmentEnvironment[2]);
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const rows = await repository.list("project_environments", "project_id=? AND environment_kind=?", [projectId, kind]);
    const current = rows[0];
    if (method === "GET") return current ? respond(current) : respond({ code: "PROJECT_ENVIRONMENT_NOT_FOUND" }, 404);
    if (!canWrite(principal)) return forbidden(); const body = await readCommandBody(request, principal);
    if (principal.role === "professor" && kind === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
    if (current && body.expectedRevision === undefined && body.revision === undefined) return respond({ code: "PROJECT_ENVIRONMENT_REVISION_REQUIRED" }, 409);
    if (current && body.expectedRevision !== undefined && Number(body.expectedRevision) !== Number(current.revision ?? 1)) return respond({ code: "PROJECT_ENVIRONMENT_REVISION_CONFLICT" }, 409);
    const record = current ?? entity(`${projectId}:${kind}`, { ...body, kind }, { projectId, kind });
    record.payload = { ...record.payload, ...body, projectId, kind }; record.status = String(record.payload.status ?? record.status); record.revision = Number(record.revision ?? 0) + 1; record.updatedAt = now(); await repository.saveEnvironment(record); return respond(record, current ? 200 : 201);
  }
  if (developmentEnvironmentAction) {
    const id = idOf(developmentEnvironmentAction[1]); const action = developmentEnvironmentAction[2]; const current = await repository.get("project_environments", id);
    if (!current) return respond({ code: "PROJECT_ENVIRONMENT_NOT_FOUND" }, 404);
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal);
    const environment = environmentFromEntity(current);
    if (!projectAllowed(principal, environment.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (principal.role === "professor" && environment.kind === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
    if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (body.expectedRevision === undefined && body.revision === undefined) return respond({ code: "PROJECT_ENVIRONMENT_REVISION_REQUIRED" }, 409);
    if (expectedRevision(body, current) !== Number(current.revision ?? 1)) return respond({ code: "PROJECT_ENVIRONMENT_REVISION_CONFLICT" }, 409);
    try {
      let next: ProjectEnvironment;
      if (action === "verify") {
        const revision = String(body.revision ?? body.currentRevision ?? environment.currentRevision ?? `verify-${current.revision ?? 1}`);
        const building = environment.status === "building" ? environment : transitionEnvironment(environment, { type: "build_started" });
        next = transitionEnvironment(building, { type: "action_succeeded", revision, ...(typeof body.configDigest === "string" ? { configDigest: body.configDigest } : {}) });
      } else if (action === "promote") {
        const rows = await repository.list("project_environments", "project_id=?", [environment.projectId]);
        assertEnvironmentPromotionOrder(rows.map(environmentFromEntity), environment.kind);
        next = transitionEnvironment(environment, { type: "promote", revision: String(body.revision ?? environment.currentRevision ?? "") });
      } else {
        next = transitionEnvironment(environment, { type: "rollback", revision: String(body.revision ?? environment.previousRevision ?? environment.currentRevision ?? "") });
      }
      saveEnvironmentProjection(current, next); await repository.saveEnvironment(current); return respond(current);
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_ENVIRONMENT_TRANSITION_INVALID" }, 409); }
  }
  if (developmentActionRun) {
    if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const definitionId = idOf(developmentActionRun[1]); const definition = await repository.get("mao_action_definitions", definitionId);
    if (!definition) return respond({ code: "MAO_ACTION_NOT_FOUND" }, 404);
    if (!projectAllowed(principal, String(definition.payload.projectId ?? definition.payload.project_id ?? ""))) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const environment = String(definition.payload.environment ?? definition.payload.kind ?? "development"); if (principal.role === "professor" && environment === "production") return respond({ code: "MAO_ACTION_PRODUCTION_READ_ONLY" }, 403);
    if (!canWrite(principal)) return forbidden(); const body = await readCommandBody(request, principal);
    let actionDefinition: import("./mao-actions").MaoActionDefinition;
    try {
      actionDefinition = validateActionDefinition({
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
      });
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_INVALID" }, 400);
    }
    try {
      const actor = principal.role === "professor" ? "professor" : principal.role === "foreman" || principal.role === "admin" ? "foreman" : "operator";
      assertActionPermission(actor, actionDefinition.environment, {
        productionApproved: principal.productionApproved === true || principal.role === "foreman" || principal.role === "admin",
        boundOperator: principal.boundOperator === true,
      });
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_FORBIDDEN" }, 403);
    }
    const run = entity(nextId(body), { ...body, definitionId, projectId: definition.payload.projectId, environment }, { definitionId, projectId: definition.payload.projectId, environment, status: "queued", definitionRevision: definition.payload.revision ?? "1" });
    if (actionRuntime) {
      try {
        const qa = body.qa === undefined ? undefined : await qaActionBinding(repository, actionDefinition.projectId, body.qa);
        const started = await actionRuntime.start(actionDefinition, {
          actor: principal.role === "professor" ? "professor" : principal.role === "foreman" || principal.role === "admin" ? "foreman" : "operator",
          productionApproved: principal.productionApproved === true || principal.role === "foreman" || principal.role === "admin",
          boundOperator: principal.boundOperator === true,
          ...(qa ?? { input: body, runId: run.id }),
        });
        void actionRuntime.execute(started.id, actionDefinition).catch(() => undefined);
        return respond({ ...run, id: started.id, payload: started }, 202);
      } catch (error) {
        return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_START_FAILED" }, 400);
      }
    }
    await repository.saveActionRun(run); return respond(run, 202);
  }
  if (developmentActionRunById) {
    const runId = idOf(developmentActionRunById[1]); const run = await repository.get("mao_action_runs", runId); if (!run) return respond({ code: "MAO_ACTION_RUN_NOT_FOUND" }, 404);
    if (!projectAllowed(principal, String(run.payload.projectId ?? run.payload.project_id ?? ""))) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (!developmentActionRunById[2] && method === "GET") return respond(run);
    if (!developmentActionRunById[2]) return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const runEnvironment = String(run.payload.environment ?? run.payload.environment_kind ?? "development");
    if (principal.role === "professor" && runEnvironment === "production") return respond({ code: "MAO_ACTION_PRODUCTION_READ_ONLY" }, 403);
    if (developmentActionRunById[2] === "cancel" && method === "POST") {
      if (!canWrite(principal)) return forbidden();
      const body = await readCommandBody(request, principal);
      if (body.expectedRevision === undefined && body.revision === undefined) return respond({ code: "MAO_ACTION_REVISION_REQUIRED" }, 409);
      if (expectedRevision(body, run) !== Number(run.revision ?? 1)) return respond({ code: "MAO_ACTION_REVISION_CONFLICT" }, 409);
      if (actionRuntime) {
        try {
          const cancelled = await actionRuntime.cancel(runId);
          const persisted = await actionRuntime.get(runId);
          return respond({ ...run, status: cancelled.status, revision: persisted?.revision ?? run.revision, payload: persisted ?? cancelled });
        } catch (error) {
          return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_CANCEL_FAILED" }, 400);
        }
      }
      try {
        const current = { ...run.payload, id: run.id, definitionId: String(run.payload.definitionId ?? ""), definitionRevision: String(run.payload.definitionRevision ?? ""), projectId: String(run.payload.projectId ?? ""), environment: runEnvironment as ActionRun["environment"], repositoryRevisions: (run.payload.repositoryRevisions ?? {}) as Record<string, string>, status: String(run.payload.status ?? run.status) as ActionRun["status"], inputDigest: String(run.payload.inputDigest ?? "sha256:" + "0".repeat(64)) } satisfies ActionRun;
        const cancelled = transitionActionRun(current, { type: "cancel" });
        run.status = cancelled.status; run.payload = { ...run.payload, ...cancelled }; run.revision = Number(run.revision ?? 0) + 1; run.updatedAt = now(); await repository.saveActionRun(run);
        return respond(run);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_CANCEL_FAILED" }, 409); }
    }
    if (developmentActionRunById[2] === "rollback" && method === "POST") {
      if (!canWrite(principal)) return forbidden();
      const body = await readCommandBody(request, principal);
      if (body.expectedRevision === undefined && body.revision === undefined) return respond({ code: "MAO_ACTION_REVISION_REQUIRED" }, 409);
      if (expectedRevision(body, run) !== Number(run.revision ?? 1)) return respond({ code: "MAO_ACTION_REVISION_CONFLICT" }, 409);
      if (!actionRuntime) return respond({ code: "MAO_ACTION_RUNTIME_UNAVAILABLE" }, 503);
      const original = await repository.get("mao_action_definitions", String(run.payload.definitionId ?? ""));
      const rollbackId = typeof body.rollbackActionId === "string" && body.rollbackActionId
        ? body.rollbackActionId
        : String(original?.payload.rollbackActionId ?? "");
      if (!rollbackId) return respond({ code: "MAO_ACTION_ROLLBACK_NOT_CONFIGURED" }, 409);
      const rollbackRecord = await repository.get("mao_action_definitions", rollbackId);
      if (!rollbackRecord) return respond({ code: "MAO_ACTION_ROLLBACK_NOT_FOUND" }, 404);
      const rollbackEnvironment = String(rollbackRecord.payload.environment ?? rollbackRecord.payload.kind ?? runEnvironment);
      if (String(rollbackRecord.payload.projectId ?? rollbackRecord.payload.project_id ?? "") !== String(run.payload.projectId ?? run.payload.project_id ?? "")) return respond({ code: "MAO_ACTION_PROJECT_MISMATCH" }, 409);
      try {
        const rollbackDefinition = validateActionDefinition({
          ...rollbackRecord.payload,
          id: rollbackRecord.id,
          projectId: String(rollbackRecord.payload.projectId ?? rollbackRecord.payload.project_id),
          name: String(rollbackRecord.payload.name ?? rollbackRecord.id),
          revision: String(rollbackRecord.payload.revision ?? "1"),
          environment: rollbackEnvironment as "development" | "test" | "production",
          steps: Array.isArray(rollbackRecord.payload.steps) ? rollbackRecord.payload.steps : [],
          inputSchema: (rollbackRecord.payload.inputSchema ?? {}) as Record<string, unknown>,
          outputSchema: (rollbackRecord.payload.outputSchema ?? {}) as Record<string, unknown>,
          enabled: rollbackRecord.payload.enabled !== false,
        });
        const actor = principal.role === "professor" ? "professor" : principal.role === "foreman" || principal.role === "admin" ? "foreman" : "operator";
        const rollback = await actionRuntime.rollback(runId, rollbackDefinition, {
          actor,
          productionApproved: principal.productionApproved === true || principal.role === "foreman" || principal.role === "admin",
          boundOperator: principal.boundOperator === true,
          input: { requestedBy: principalActorId(principal) },
        });
        return respond({ ...run, status: rollback.status, payload: rollback });
      } catch (error) {
        return respond({ code: error instanceof Error ? error.message : "MAO_ACTION_ROLLBACK_FAILED" }, 409);
      }
    }
    if (developmentActionRunById[2] === "reconcile" && method === "POST") {
      if (!canWrite(principal)) return forbidden();
      const body = await readCommandBody(request, principal);
      if (body.outcome !== "succeeded" && body.outcome !== "failed") return respond({ code: "MAO_ACTION_RECONCILE_OUTCOME_INVALID" }, 400);
      if (typeof body.receiptId !== "string" || !body.receiptId) return respond({ code: "MAO_ACTION_RECEIPT_REQUIRED" }, 400);
      if (body.expectedRevision === undefined && body.revision === undefined) return respond({ code: "MAO_ACTION_REVISION_REQUIRED" }, 409);
      if (expectedRevision(body, run) !== Number(run.revision ?? 1)) return respond({ code: "MAO_ACTION_REVISION_CONFLICT" }, 409);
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
      run.payload = { ...run.payload, status: run.status, receiptId: body.receiptId, ...(body.output !== undefined ? { output: body.output } : {}), ...(typeof body.error === "string" ? { error: body.error } : {}) };
      run.revision = Number(run.revision ?? 0) + 1;
      run.updatedAt = now();
      await repository.saveActionRun(run);
      return respond(run);
    }
    return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  }
  if (developmentAction) {
    const actionId = idOf(developmentAction[1]); const current = await repository.get("mao_action_definitions", actionId); if (!current) return respond({ code: "MAO_ACTION_NOT_FOUND" }, 404);
    if (method === "GET") return respond(current);
    if (!canWrite(principal)) return forbidden();
    if (!projectAllowed(principal, String(current.payload.projectId ?? current.payload.project_id ?? ""))) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const body = await readCommandBody(request, principal);
    if (body.expectedRevision === undefined && body.revision === undefined) return respond({ code: "MAO_ACTION_REVISION_REQUIRED" }, 409);
    if (expectedRevision(body, current) !== Number(current.revision ?? 1)) return respond({ code: "MAO_ACTION_REVISION_CONFLICT" }, 409);
    const nextEnvironment = String(body.environment ?? body.kind ?? current.payload.environment ?? current.payload.kind ?? "development").toLowerCase();
    if (principal.role === "professor" && nextEnvironment === "production") return respond({ code: "MAO_ACTION_PRODUCTION_READ_ONLY" }, 403);
    current.payload = { ...current.payload, ...body, projectId: String(current.payload.projectId ?? current.payload.project_id ?? ""), environment: nextEnvironment }; current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveActionDefinition(current); return respond(current);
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
      const verifyRepository = options.verifyRepository
        ? () => options.verifyRepository!({ repository: repo, ...(repo.identityId ? { identityId: repo.identityId } : {}) })
        : repo.identityId && options.gitCredentialVault ? () => providerAdapter.verifyRepository(repo) : undefined;
      if (!verifyRepository) return respond({ code: "PROJECT_REPOSITORY_VERIFIER_UNAVAILABLE" }, 503);
      try {
        const result = await verifyRepository();
        const receiptId = `git-verify:${nextId({})}`;
        current.payload = { ...current.payload, verificationStatus: result.verified ? "verified" : "failed", ...(result.verified ? { verifiedAt: now() } : {}), ...(result.reason ? { verificationReason: result.reason } : {}), receiptId };
        current.status = String(current.payload.verificationStatus); current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveRepository(current);
        await saveRepositoryAuth(entity(repositoryId, { repositoryId, projectId: repo.projectId, provider: repo.provider, authKind: String(current.payload.credentialKind ?? "unknown"), status: result.verified ? "verified" : "failed", vaultRef: current.payload.identityId, verificationStatus: current.payload.verificationStatus, ...(result.reason ? { verificationReason: result.reason } : {}), receiptId }, { repositoryId, projectId: repo.projectId, authKind: String(current.payload.credentialKind ?? "unknown"), status: result.verified ? "verified" : "failed", vaultRef: current.payload.identityId }));
        await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "verify", status: result.verified ? "succeeded" : "failed", payload: { receiptId, verified: result.verified, ...(result.reason ? { reason: result.reason } : {}) } });
        return respond(current, result.verified ? 200 : 422);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_VERIFY_FAILED" }, 400); }
    }
    const body = await readCommandBody(request, principal);
    if (action === "token") {
      try { await requireExternalGitGrant(repo, "write"); }
      catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403); }
      try {
        const credential = parseGitTokenCredential({ ...body, provider: body.provider ?? repo.provider, host: body.host ?? repo.host });
        if (credential.provider !== repo.provider || credential.host !== repo.host) return respond({ code: "PROJECT_REPOSITORY_CREDENTIAL_SCOPE_MISMATCH" }, 400);
        const stored = options.storeTokenCredential ? await options.storeTokenCredential({ credential, repository: repo }) : { identityId: `vault://git/token/${uuid()}` };
        if (!options.storeTokenCredential) await vaultPut(stored.identityId, credential.token);
        current.payload = { ...current.payload, identityId: stored.identityId, credentialKind: "token", credentialAccount: credential.account, verificationStatus: "unverified", verifiedAt: undefined, verificationReason: undefined };
        current.status = "unverified"; current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveRepository(current);
        const receiptId = `git-token:${nextId(body)}`;
        await saveRepositoryAuth(entity(repositoryId, { repositoryId, projectId: repo.projectId, provider: repo.provider, authKind: "token", status: "unverified", vaultRef: stored.identityId, credentialKind: "token", account: credential.account, receiptId }, { repositoryId, projectId: repo.projectId, authKind: "token", status: "unverified", vaultRef: stored.identityId }));
        await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "token", status: "accepted", payload: { receiptId, credentialKind: "token", account: credential.account } });
        return respond({ repositoryId, identityId: stored.identityId, verificationStatus: "unverified", receiptId }, 202);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_TOKEN_INVALID" }, 400); }
    }
    if (action === "request-external-access") {
      const requestedAction = body.action === "write" || body.action === "create" ? body.action : "read";
      const requestId = nextId(body);
      if (options.requestExternalAccess) {
        try {
          const result = await options.requestExternalAccess({ repository: repo, action: requestedAction, requestId });
          const receiptId = `git-grant-request:${requestId}`;
          await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "request-external-access", status: result.status, payload: { requestId, requestedAction, ...(result.providerReceiptId ? { providerReceiptId: result.providerReceiptId } : {}), ...(result.reason ? { reason: result.reason } : {}) } });
          return respond({ repositoryId, action, requestedAction, status: result.status, requestId, ...(result.providerReceiptId ? { providerReceiptId: result.providerReceiptId } : {}), ...(result.reason ? { reason: result.reason } : {}), receiptId }, result.status === "failed" ? 502 : 202);
        } catch (error) {
          const receiptId = `git-grant-request:${requestId}`;
          await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "request-external-access", status: "failed", payload: { requestId, requestedAction, reason: error instanceof Error ? error.message : "provider request failed" } });
          return respond({ code: "PROJECT_REPOSITORY_EXTERNAL_ACCESS_FAILED", requestId, receiptId }, 502);
        }
      }
      await repositoryReceipt({ id: `git-grant-request:${requestId}`, repositoryId, projectId: repo.projectId, action: "request-external-access", status: "queued", payload: { requestId, requestedAction, requires: "foreman_grant" } });
      return respond({ repositoryId, action, requestedAction, status: "queued", requestId, requires: "foreman_grant", receiptId: `git-grant-request:${requestId}` }, 202);
    }
    if (action === "create-remote") {
      if (principal.role !== "foreman" && principal.role !== "admin") return respond({ code: "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403);
      try {
        if (!options.foremanGrant) throw new Error("PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED");
        const requestInput = repositoryCreateRequest({ ...body, provider: body.provider ?? repo.provider, host: body.host ?? repo.host, owner: body.owner ?? repo.owner });
        if (!repo.writeAllowed || requestInput.provider !== repo.provider || requestInput.host !== repo.host ||
          requestInput.owner !== repo.owner || requestInput.name !== repo.name) return respond({ code: "PROJECT_REPOSITORY_CREATE_SCOPE_MISMATCH" }, 403);
        const grant = await options.foremanGrant({ repository: repo, action: "create", principal });
        assertExternalGitGrant({ grant, repository: repo, action: "create", now: clock.now().getTime() });
        const requestId = typeof body.requestId === "string" && body.requestId ? body.requestId : nextId(body);
        const createRemote = options.createRemote ?? (repo.identityId && options.gitCredentialVault
          ? ({ repository, request, requestId }: { repository: ProjectRepository; request: ReturnType<typeof repositoryCreateRequest>; requestId: string }) => providerAdapter.createRemote(repository, request, requestId)
          : undefined);
        if (!createRemote) return respond({ code: "PROJECT_REPOSITORY_PROVIDER_CREDENTIAL_UNAVAILABLE" }, 409);
        const receiptId = `git-create-remote:${requestId}`;
        const runId = `git:${repositoryId}`;
        const intent = { repositoryId, projectId: repo.projectId, runId, action, requestId, request: requestInput, status: "unknown", needsReconcile: true };
        // Until proven otherwise, a crashed writer may already have sent its POST.
        const claimed = await withReviewTransaction(repository, async tx => {
          if (await tx.get("mao_action_receipts", receiptId)) return false;
          const pending = await tx.list("mao_action_receipts", "run_id=? AND step=? AND effect_state IN ('unknown','queued')", [runId, action]);
          if (pending.length) return false;
          await tx.saveActionReceipt(entity(receiptId, intent, { step: action, effectState: intent.status }));
          return true;
        }).catch(error => {
          if (error instanceof Error && error.message === "COMMAND_REVISION_CONFLICT") return false;
          throw error;
        });
        if (!claimed) {
          const existingReceipt = await repository.get("mao_action_receipts", receiptId);
          if (!existingReceipt) return respond({ code: "PROJECT_REPOSITORY_RECONCILE_REQUIRED", needsReconcile: true }, 409);
          const existingPayload = existingReceipt.payload;
          if (existingPayload.projectId !== repo.projectId || existingPayload.repositoryId !== repositoryId ||
            digestValue(existingPayload.request) !== digestValue(requestInput)) return respond({ code: "PROJECT_REPOSITORY_REQUEST_ID_CONFLICT" }, 409);
          const existingStatus = String(existingPayload.status ?? existingReceipt.status ?? "");
          if (existingStatus === "succeeded") return respond({ repositoryId, action, requestId, receiptId, ...existingPayload }, 200);
          if (existingStatus === "failed") return respond({ code: "PROJECT_REPOSITORY_CREATE_REMOTE_FAILED", requestId, receiptId, ...existingPayload }, 502);
          if (existingStatus === "unknown" || existingStatus === "queued") return respond({ repositoryId, action, requestId, receiptId, status: existingStatus, needsReconcile: existingStatus === "unknown", ...existingPayload }, 202);
          return respond({ code: "PROJECT_REPOSITORY_REQUEST_ID_CONFLICT" }, 409);
        }
        let result: Awaited<ReturnType<typeof createRemote>>;
        try {
          result = await createRemote({ repository: repo, request: requestInput, requestId, ...(repo.identityId ? { identityId: repo.identityId } : {}) });
        } catch (error) {
          const reason = error instanceof Error && /^(GIT_PROVIDER|PROJECT_REPOSITORY)_[A-Z0-9_]+$/.test(error.message) ? error.message : "PROJECT_REPOSITORY_CREATE_REMOTE_FAILED";
          const uncertain = error instanceof GitProviderTransportError || (error as { uncertain?: unknown })?.uncertain === true;
          await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "create-remote", status: uncertain ? "unknown" : "failed", payload: { requestId, request: requestInput, reason, ...(uncertain ? { needsReconcile: true } : {}) } });
          if (uncertain) return respond({ repositoryId, action, requestId, receiptId, status: "unknown", needsReconcile: true, reason }, 202);
          return respond({ code: "PROJECT_REPOSITORY_CREATE_REMOTE_FAILED", requestId, receiptId, reason }, 502);
        }
        const payload = { requestId, remoteId: result.remoteId, remoteUrl: result.remoteUrl, private: result.private, providerReceiptId: result.providerReceiptId, request: requestInput, ...(result.defaultBranch ? { defaultBranch: result.defaultBranch } : {}) };
        await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "create-remote", status: "succeeded", payload });
        return respond({ repositoryId, action, receiptId, status: "succeeded", ...payload }, 201);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_CREATE_REMOTE_INVALID" }, 400); }
    }
    return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
  }
  if (developmentRepositoryReconcile) {
    const repositoryId = idOf(developmentRepositoryReconcile[1]);
    const current = await repository.get("project_repositories", repositoryId);
    if (!current) return respond({ code: "PROJECT_REPOSITORY_NOT_FOUND" }, 404);
    const repo = repositoryFromEntity(current);
    if (!projectAllowed(principal, repo.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (principal.role !== "foreman" && principal.role !== "admin") return respond({ code: "PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED" }, 403);
    const body = await readCommandBody(request, principal);
    const requestId = typeof body.requestId === "string" && body.requestId ? body.requestId : typeof body.id === "string" && body.id ? body.id : "";
    if (!requestId) return respond({ code: "PROJECT_REPOSITORY_REQUEST_ID_REQUIRED" }, 400);
    const receiptId = `git-create-remote:${requestId}`;
    const prior = await repository.get("mao_action_receipts", receiptId).catch(() => undefined);
    if (!prior) return respond({ code: "PROJECT_REPOSITORY_CREATE_REMOTE_RECEIPT_NOT_FOUND", requestId, receiptId }, 404);
    const priorPayload = prior.payload ?? {};
    if (priorPayload.projectId !== repo.projectId || priorPayload.repositoryId !== repositoryId) return respond({ code: "PROJECT_REPOSITORY_REQUEST_ID_CONFLICT" }, 409);
    const priorStatus = String(priorPayload.status ?? prior.status ?? "unknown");
    if (priorStatus === "succeeded") return respond({ repositoryId, action: "create-remote", requestId, receiptId, ...priorPayload }, 200);
    if (priorStatus === "failed") return respond({ code: "PROJECT_REPOSITORY_CREATE_REMOTE_FAILED", requestId, receiptId, ...priorPayload }, 502);
    const rawRequest = priorPayload.request && typeof priorPayload.request === "object" ? priorPayload.request as Record<string, unknown> : body;
    let requestInput: ReturnType<typeof repositoryCreateRequest>;
    try {
      requestInput = repositoryCreateRequest({ ...rawRequest, provider: rawRequest.provider ?? repo.provider, host: rawRequest.host ?? repo.host, owner: rawRequest.owner ?? repo.owner });
      const grant = await options.foremanGrant?.({ repository: repo, action: "create", principal });
      if (requestInput.provider !== repo.provider || requestInput.host !== repo.host || requestInput.owner !== repo.owner || requestInput.name !== repo.name) return respond({ code: "PROJECT_REPOSITORY_CREATE_SCOPE_MISMATCH" }, 403);
      assertExternalGitGrant({ grant, repository: repo, action: "create", now: clock.now().getTime() });
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROJECT_REPOSITORY_CREATE_REMOTE_INVALID", requestId, receiptId }, 400); }
    const reconcileRemote = options.reconcileCreateRemote ?? (repo.identityId && options.gitCredentialVault
      ? ({ repository, request, requestId }: { repository: ProjectRepository; request: ReturnType<typeof repositoryCreateRequest>; requestId: string }) => providerAdapter.reconcileCreateRemote(repository, request, requestId)
      : undefined);
    if (!reconcileRemote) return respond({ code: "PROJECT_REPOSITORY_RECONCILER_UNAVAILABLE", requestId, receiptId }, 503);
    try {
      const result = await reconcileRemote({ repository: repo, request: requestInput, requestId, ...(repo.identityId ? { identityId: repo.identityId } : {}) });
      const payload = { requestId, remoteId: result.remoteId, remoteUrl: result.remoteUrl, private: result.private, providerReceiptId: result.providerReceiptId, reconciled: true, request: requestInput, ...(result.defaultBranch ? { defaultBranch: result.defaultBranch } : {}) };
      await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "create-remote", status: "succeeded", payload });
      return respond({ repositoryId, action: "create-remote", receiptId, status: "succeeded", ...payload }, 200);
    } catch (error) {
      const reason = error instanceof Error && /^(GIT_PROVIDER|PROJECT_REPOSITORY)_[A-Z0-9_]+$/.test(error.message) ? error.message : "PROJECT_REPOSITORY_RECONCILE_FAILED";
      await repositoryReceipt({ id: receiptId, repositoryId, projectId: repo.projectId, action: "create-remote", status: "unknown", payload: { requestId, request: requestInput, reason, needsReconcile: true } });
      return respond({ repositoryId, action: "create-remote", requestId, receiptId, status: "unknown", needsReconcile: true, reason }, 202);
    }
  }
  if (developmentProject && method === "GET") {
    const projectId = idOf(developmentProject[1]);
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const [workItems, repositories, environments, actions, meetings, professors, subscriptions, allSkills, workItemEvents, actionRuns, allStructures, allBindings, toolBindings, qaAcceptances, qaPublications, qaReviewers, qaQuestions, qaReceipts, qaBlockers, rebindTasks, sshServers, sshMachines, sshTransfers, sshCalls, researchTasks, researchReports, researchDelegations, ideas, creativeAdvisories, factorySandboxes, factoryUnits, factoryLines, factoryExperiments, factoryCandidates, factoryReceipts, releaseCandidates, releaseApprovals, releasePublications, releaseEmergencyActions, reviewComments, reviewCycles, reviewRecords, reviewReworkTasks, humanReviewBlockers, reviewReceipts, humanLocks, humanLockActionRequests, humanLockReceipts, platformSubscriptions] = await Promise.all([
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
      repository.list("operator_perception_structures", "project_id=?", [projectId]),
      repository.list("operator_script_bindings", "project_id=?", [projectId]),
      repository.list("professor_tool_bindings"),
      repository.list("qa_acceptances", "project_id=?", [projectId]).catch(() => []),
      repository.list("qa_task_publications", "project_id=?", [projectId]).catch(() => []),
      repository.list("qa_reviewer_snapshots", "project_id=?", [projectId]).catch(() => []),
      repository.list("qa_questions", "project_id=?", [projectId]).catch(() => []),
      repository.list("qa_verification_receipts", "project_id=?", [projectId]).catch(() => []),
      repository.list("human_action_blockers", "project_id=?", [projectId]).catch(() => []),
      repository.list("professor_archive_rebind_tasks", "project_id=?", [projectId]).catch(() => []),
      repository.list("ssh_servers", "project_id=?", [projectId]).catch(() => []),
      repository.list("ssh_machines", "project_id=?", [projectId]).catch(() => []),
      repository.list("ssh_transfers", "project_id=?", [projectId]).catch(() => []),
      repository.list("ssh_call_receipts", "project_id=?", [projectId]).catch(() => []),
      repository.list("research_tasks", "project_id=?", [projectId]).catch(() => []),
      repository.list("research_reports", "task_id IN (SELECT id FROM research_tasks WHERE project_id=?)", [projectId]).catch(() => []),
      repository.list("research_delegations", "task_id IN (SELECT id FROM research_tasks WHERE project_id=?)", [projectId]).catch(() => []),
      repository.list("ideas", "project_id=?", [projectId]).catch(() => []),
      repository.list("creative_advisories", "project_id=?", [projectId]).catch(() => []),
      repository.list("factory_sandboxes", "project_id=?", [projectId]).catch(() => []),
      repository.list("factory_production_units", "project_id=?", [projectId]).catch(() => []),
      repository.list("factory_production_lines", "project_id=?", [projectId]).catch(() => []),
      repository.list("factory_experiments", "project_id=?", [projectId]).catch(() => []),
      repository.list("factory_production_candidates", "project_id=?", [projectId]).catch(() => []),
      repository.list("factory_receipts", "project_id=?", [projectId]).catch(() => []),
      repository.list("production_candidates", "project_id=?", [projectId]).catch(() => []),
      repository.list("candidate_approvals", "project_id=?", [projectId]).catch(() => []),
      repository.list("production_publications_pipeline", "project_id=?", [projectId]).catch(() => []),
      repository.list("production_emergency_actions", "project_id=?", [projectId]).catch(() => []),
      repository.list("review_comments", "project_id=?", [projectId]).catch(() => []),
      repository.list("review_cycles", "project_id=?", [projectId]).catch(() => []),
      repository.list("review_records", "project_id=?", [projectId]).catch(() => []),
      repository.list("review_rework_tasks", "project_id=?", [projectId]).catch(() => []),
      repository.list("human_review_blockers", "project_id=?", [projectId]).catch(() => []),
      repository.list("review_receipts", "project_id=?", [projectId]).catch(() => []),
      repository.list("human_locks", "project_id=? OR project_id IS NULL", [projectId]),
      repository.list("human_lock_action_requests", "project_id=?", [projectId]),
      repository.list("human_lock_receipts", "project_id=?", [projectId]),
      repository.list("professor_subscriptions", "project_id IS NULL"),
    ]);
    const skills = allSkills.filter((skill) => {
      const payload = skill.payload ?? {};
      const ownerProject = payload.projectId ?? payload.project_id;
      const scope = String(payload.scope ?? "");
      return ownerProject === undefined || ownerProject === null || ownerProject === projectId || scope === "platform" || scope === "group";
    });
    const audit = [...workItemEvents, ...actionRuns].sort((left, right) => String(right.createdAt ?? right.updatedAt ?? "").localeCompare(String(left.createdAt ?? left.updatedAt ?? "")));
    const structures = allStructures.map(projectPerceptionStructure);
    const bindings = allBindings.map(projectScriptBinding);
    const perceptionReceipts = (await repository.list("mao_action_receipts", "project_id=? AND step IN ('capture','bind','perception.capture','perception.bind')", [projectId])).slice(0, 100).map(row => ({
      id: row.id, runId: row.payload.runId, step: row.payload.step, effectState: row.payload.effectState,
      outputDigest: row.payload.outputDigest, createdAt: row.createdAt, updatedAt: row.updatedAt,
    }));
    const visibleProfessorIds = new Set(professors.map(professor => professor.id));
    const visibleTools = toolBindings.filter(binding => visibleProfessorIds.has(String(binding.payload.professorId ?? binding.payload.professor_id ?? "")));
    const latestQa = [...qaAcceptances].sort((a, b) => String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? "")))[0];
    const qaPayload = latestQa ? (await projectCurrentQaAcceptance(repository, latestQa)).payload : undefined;
    const qaVerification = latestQa && qaPayload ? {
      ...qaPayload,
      id: latestQa.id,
      updatedAt: latestQa.updatedAt,
      publisherFork: qaPayload.publication?.publisherFork,
      reviewerFork: qaPayload.reviewer?.reviewerFork,
      publisherForkId: qaPayload.publication?.publisherFork?.forkId,
      publisherForkDigest: qaPayload.publication?.publisherFork?.forkDigest,
      reviewerForkId: qaPayload.reviewer?.reviewerFork?.forkId,
      reviewerForkDigest: qaPayload.reviewer?.reviewerFork?.forkDigest,
      qaRunSnapshotDigest: qaPayload.qaRunSnapshotDigest,
      headCommit: qaPayload.reviewer?.headCommit,
      diffDigest: qaPayload.reviewer?.diffDigest,
      acceptanceCriteriaDigest: qaPayload.currentAcceptanceCriteriaDigest,
      professorName: professors.find(professor => String(professor.payload.id ?? professor.id) === String(qaPayload.qaProfessorId ?? "professor.qa_verification"))?.payload.name ?? "QA/Verification Professor",
      publisher: qaPublications.find(row => row.id === String(qaPayload.publicationId ?? qaPayload.publication?.id))?.payload,
      reviewer: qaReviewers.find(row => row.id === String(qaPayload.reviewerSnapshotId ?? qaPayload.reviewerId))?.payload ?? qaPayload.reviewer,
      questions: qaQuestions.filter(row => String(row.payload.taskId ?? row.payload.task_id ?? "") === String(qaPayload.taskId ?? "")).map(row => ({ id: row.id, ...row.payload })),
      blockers: qaBlockers.filter(row => String(row.payload.taskId ?? row.payload.task_id ?? "") === String(qaPayload.taskId ?? "")).map(row => ({ id: row.id, ...row.payload })),
      receipts: qaReceipts.filter(row => String(row.payload.acceptanceId ?? row.payload.acceptance_id ?? "") === latestQa.id).map(row => ({ id: row.id, ...row.payload })),
    } : undefined;
    const projectRows = (rows: readonly PersistedEntity[]) => rows.map<Record<string, unknown>>(row => ({ id: row.id, ...row.payload, status: row.payload.status ?? row.status, revision: row.revision ?? row.payload.revision, createdAt: row.createdAt, updatedAt: row.updatedAt }));
    const effective = await projectHumanLocks({
      projectId, workItems, subscriptions: [...subscriptions, ...platformSubscriptions], rules: humanLocks,
      receipts: humanLockReceipts, cycles: reviewCycles, at: now(),
    });
    const viewer = { id: principalActorId(principal), kind: isHuman(principal) ? "human" : "agent",
      role: principal.role ?? "viewer", canManagePlatformLocks: canManagePlatformLocks(principal) };
    return respond({ projectId, principal: viewer, workItems, repositories, environments, actions, actionRuns, meetings, professors, subscriptions, skills, toolBindings: visibleTools, structures, bindings, perceptionReceipts, audit,
      researchTasks: projectRows(researchTasks), researchReports: projectRows(researchReports), researchDelegations: projectRows(researchDelegations),
      ideas: projectRows(ideas), creativeIdeas: projectRows(ideas), creativeAdvisories: projectRows(creativeAdvisories),
      factorySandboxes: projectRows(factorySandboxes), factoryUnits: projectRows(factoryUnits), factoryLines: projectRows(factoryLines), factoryExperiments: projectRows(factoryExperiments), factoryCandidates: projectRows(factoryCandidates), factoryReceipts: projectRows(factoryReceipts),
      releaseCandidates: projectRows(releaseCandidates), releaseApprovals: projectRows(releaseApprovals), releasePublications: redactProjection(projectRows(releasePublications)), releaseEmergencyActions: redactProjection(projectRows(releaseEmergencyActions)),
      rebindTasks: projectRows(rebindTasks).map((task) => ({ ...task, status: task.state ?? task.status ?? "pending", summary: task.summary ?? task.archivePath ?? task.id, kind: task.resourceKind ?? task.kind ?? "credential" })),
      sshServers: sshServers.map((row) => ({ ...publicSshProjection(row), status: row.payload.status ?? row.status })),
      sshMachines: sshMachines.map((row) => ({ ...publicSshProjection(row), status: row.payload.status ?? row.status })),
      sshTransfers: sshTransfers.map((row) => ({ ...publicSshProjection(row), status: row.payload.status ?? row.status })),
      sshCalls: sshCalls.map((row) => ({ id: row.id, ...redactRecord(row.payload), status: row.payload.status ?? row.status, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt })),
      comments: projectRows(reviewComments),
      reviewCycles: projectRows(effective.cycles),
      reviews: projectRows(reviewRecords),
      reworkTasks: projectRows(reviewReworkTasks),
      humanReviewBlockers: projectRows(humanReviewBlockers),
      reviewReceipts: projectRows(reviewReceipts),
      humanLocks: projectRows(humanLocks),
      humanLockTargets: effective.targets,
      humanLockReceipts: projectRows(humanLockReceipts),
      humanLockActionRequests: projectRows(humanLockActionRequests).map(({ leaseToken: _, ...row }) => row),
      ...(qaVerification ? { qaVerification } : {}) });
  }
  if (developmentRebindTasks || developmentRebindTask) {
    const projectId = developmentRebindTasks ? idOf(developmentRebindTasks[1]) : undefined;
    const taskId = developmentRebindTasks ? idOf(developmentRebindTasks[2]) : idOf(developmentRebindTask?.[1]);
    const current = taskId ? await repository.get("professor_archive_rebind_tasks", taskId) : undefined;
    if (taskId && !current) return respond({ code: "PROFESSOR_REBIND_TASK_NOT_FOUND" }, 404);
    const currentProjectId = current ? String(current.payload.projectId ?? current.payload.project_id ?? "") : projectId;
    if (projectId && currentProjectId && currentProjectId !== projectId) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (!projectAllowed(principal, currentProjectId || projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET") {
      const rows = taskId ? [current!] : await repository.list("professor_archive_rebind_tasks", "project_id=?", [projectId]);
      return respond(rows.map((row) => ({ id: row.id, ...row.payload, status: row.payload.state ?? row.status ?? "pending", kind: row.payload.resourceKind ?? row.payload.kind ?? "credential", summary: row.payload.summary ?? row.payload.archivePath ?? row.id, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt })));
    }
    if (!["admin", "foreman", "user"].includes(String(principal.role))) return forbidden();
    if (method !== "POST" || !current) return respond({ code: method === "POST" ? "PROFESSOR_REBIND_TASK_REQUIRED" : "METHOD_NOT_ALLOWED" }, method === "POST" ? 400 : 405);
    const body = await readCommandBody(request, principal);
    const expected = Number(body.expectedRevision ?? body.revision ?? NaN);
    if (!Number.isSafeInteger(expected)) return respond({ code: "PROFESSOR_REBIND_TASK_REVISION_REQUIRED" }, 409);
    if (expected !== Number(current.revision ?? 1)) return respond({ code: "PROFESSOR_REBIND_TASK_REVISION_CONFLICT" }, 409);
    if (Object.keys(body).some((key) => ["value", "secret", "token", "password"].includes(key))) return respond({ code: "PROFESSOR_REBIND_SECRET_VALUE_FORBIDDEN" }, 400);
    const previous = String(current.payload.state ?? current.status ?? "pending");
    const requested = body.state === undefined && body.vaultRef !== undefined ? "completed" : String(body.state ?? previous);
    const transitions: Record<string, string[]> = { pending: ["pending", "in_progress", "completed", "failed", "cancelled"], in_progress: ["in_progress", "completed", "failed", "cancelled"], failed: ["failed", "pending"], cancelled: ["cancelled"], completed: ["completed"] };
    if (!transitions[previous]?.includes(requested)) return respond({ code: "PROFESSOR_REBIND_TASK_TRANSITION_INVALID" }, 409);
    if (requested === "completed") {
      const vaultRef = typeof body.vaultRef === "string" ? body.vaultRef.trim() : "";
      if (!/^vault:\/\/[A-Za-z0-9._:/-]+$/.test(vaultRef)) return respond({ code: "PROFESSOR_REBIND_VAULT_REF_REQUIRED" }, 400);
      current.payload = { ...current.payload, state: requested, credentialRef: vaultRef, reboundBy: principalActorId(principal), reboundAt: now(), status: requested };
    } else current.payload = { ...current.payload, state: requested, status: requested, updatedBy: principalActorId(principal), updatedAt: now() };
    current.status = requested; current.revision = Number(current.revision ?? 1) + 1; current.updatedAt = now();
    const save = (repository as unknown as { saveArchiveRebindTask?: (value: PersistedEntity) => Promise<unknown> }).saveArchiveRebindTask;
    if (typeof save === "function") await save.call(repository, current); else await repository.save("professor_archive_rebind_tasks", current);
    await auditProfessorChange("professor.archive_rebind.update", current.id, principal, expected, current.revision, { projectId: currentProjectId, state: requested });
    return respond({ id: current.id, ...current.payload, status: requested, kind: current.payload.resourceKind ?? current.payload.kind ?? "credential", summary: current.payload.summary ?? current.payload.archivePath ?? current.id, revision: current.revision, createdAt: current.createdAt, updatedAt: current.updatedAt });
  }
  if (subscriptions) {
    const projectId = idOf(subscriptions[1]); if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET") return respond(await repository.list("professor_subscriptions", "project_id=?", [projectId]));
    if (!canWrite(principal)) return forbidden(); const body = await readCommandBody(request, principal); const id = nextId(body);
    const previous = await repository.get("professor_subscriptions", id);
    if (previous && previous.payload.projectId !== projectId) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const record = entity(id, { ...body, id, projectId }, { status: "active" });
    await repository.saveSubscription(record);
    await auditProfessorChange("professor.subscription.create", id, principal, undefined, record.revision ?? 1, { projectId });
    return respond(record, 201);
  }
  if (claims) {
    const workItemId = idOf(claims[1]); const item = await repository.get("development_work_items", workItemId);
    if (!item) return respond({ code: "WORK_ITEM_NOT_FOUND" }, 404);
    if (!projectAllowed(principal, workItemProjectId(item))) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET") return respond(await repository.list("development_work_item_claims", "work_item_id=?", [workItemId]));
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal);
    try {
      const result = await claimForSubscription(item, body);
      return respond(result.claim, result.created ? 201 : 200);
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "DEVELOPMENT_CLAIM_INVALID" }, 409);
    }
  }
  if (meetingAction) {
    const meetingId = idOf(meetingAction[1]);
    const current = await repository.get("expert_meetings", meetingId);
    if (!current) return respond({ code: "PROFESSOR_MEETING_NOT_FOUND" }, 404);
    if (!projectAllowed(principal, String(current.payload.projectId ?? current.payload.project_id ?? "") || undefined)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const action = meetingAction[2]!;
    if (action === "forks" && method === "GET") return respond(await repository.list("expert_meeting_forks", "meeting_id=?", [meetingId]));
    if (action === "messages" && method === "GET") return respond(await repository.list("expert_meeting_messages", "meeting_id=?", [meetingId]));
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal);
    const meeting = meetingFromRecord(current);
    if (!meeting) return respond({ code: "PROFESSOR_MEETING_CORRUPT" }, 409);
    try {
      if (action === "forks" && method === "POST") {
        const professorId = principal.role === "professor" ? String(principal.professorId ?? "") : String(body.professorId ?? "");
        if (!professorId) return respond({ code: "PROFESSOR_ID_REQUIRED" }, 400);
        const fork = await professorFork(professorId, meeting.projectId, meeting.workItemId, meeting.workItemId ? await repository.get("development_work_items", meeting.workItemId) : undefined, meeting.id);
        const updated = addExpertMeetingParticipant(meeting, { professorId, fork, role: typeof body.role === "string" ? body.role : undefined, joinedAt: now() });
        await withReviewTransaction(repository, async tx => {
          await saveMeeting(updated, Number(current.revision ?? 1) + 1, current, tx);
          await saveMeetingFork(meeting.id, fork, typeof body.role === "string" ? body.role : "participant", tx);
        });
        return respond({ meeting: updated, fork }, 201);
      }
      if (action === "messages" && method === "POST") {
        const authorProfessorId = principal.role === "professor" ? String(principal.professorId ?? "") : String(body.authorProfessorId ?? meeting.proposerProfessorId);
        const updated = appendExpertMeetingMessage(meeting, { id: nextId(body), authorProfessorId, body: String(body.body ?? body.message ?? ""), evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs.filter((value): value is string => typeof value === "string") : [], expectedSequence: typeof body.expectedSequence === "number" ? body.expectedSequence : undefined, createdAt: now() });
        const message = updated.messages[updated.messages.length - 1]!;
        const record = entity(message.id, { ...message, bodyDigest: digestValue(message.body), receiptId: `meeting-message:${message.id}` }, { meetingId, forkId: message.forkId, authorProfessorId: message.authorProfessorId, sequence: message.sequence, bodyDigest: digestValue(message.body), receiptId: `meeting-message:${message.id}` });
        await withReviewTransaction(repository, async tx => {
          if (await tx.get("expert_meeting_messages", record.id)) throw new Error("EXPERT_MEETING_MESSAGE_ID_CONFLICT");
          await saveMeeting(updated, Number(current.revision ?? 1) + 1, current, tx);
          await tx.saveExpertMeetingMessage(record);
        });
        return respond({ message, receipt: record }, 201);
      }
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      let updated: DelegatedMeeting = meeting;
      if (action === "start") updated = startExpertMeeting(meeting, now());
      else if (action === "deliberate") updated = beginExpertDeliberation(meeting, now());
      else if (action === "request-decision") {
        const record = await withReviewTransaction(repository, async tx => {
          const live = await tx.get("expert_meetings", meetingId);
          if (!live || live.revision !== current.revision) throw new Error("EXPERT_MEETING_REVISION_CONFLICT");
          if (meeting.status === "decision_pending" && live.payload.delegationId) return live;
          const row = meeting.workItemId ? await tx.get("development_work_items", meeting.workItemId) : undefined;
          const item = row && persistedDevelopmentWorkItem(row);
          if (meeting.workItemId && (!item || item.projectId !== meeting.projectId || String(item.revision) !== meeting.proposerFork.workItemRevision))
            throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT");
          const at = now();
          const gate = item && await workItemAutomationGate(tx, item, at);
          const pending = await requestMeetingDelegation(tx, requestExpertDecision(meeting, at), principal, body, item, gate?.snapshotDigest);
          return saveMeeting(pending, Number(current.revision ?? 1) + 1, current, tx);
        });
        return respond(record);
      }
      else if (action === "archive") updated = archiveExpertMeeting(meeting, now());
      else if (action === "approve" || action === "reject") {
        const result = await withReviewTransaction(repository, async tx => {
          const live = await tx.get("expert_meetings", meetingId);
          if (!live || live.revision !== current.revision) throw new Error("EXPERT_MEETING_REVISION_CONFLICT");
          if (meeting.decision?.outcome === action) {
            const [prior] = await tx.list("expert_meeting_decision_receipts", "meeting_id=?", [meetingId]);
            if (prior) return { meeting, receipt: prior };
            throw new Error("EXPERT_MEETING_ALREADY_DECIDED");
          }
          const decidedBy = principal.role === "professor" ? String(principal.professorId ?? "") : String(body.decidedBy ?? meeting.proposerProfessorId);
          const workItemId = meeting.workItemId ?? "";
          if (body.workItemId !== undefined && body.workItemId !== workItemId) throw new Error("EXPERT_MEETING_WORK_ITEM_MISMATCH");
          const item = workItemId ? await tx.get("development_work_items", workItemId) : undefined;
          const at = now();
          updated = decideExpertMeeting(meeting, { outcome: action, decidedBy, rationale: String(body.rationale ?? ""), evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs.filter((value): value is string => typeof value === "string") : [], ...(action === "approve" ? { approvedWorkItemId: workItemId } : {}), createdAt: at });
          if (!item) {
            if (workItemId || action === "approve") throw new Error("EXPERT_MEETING_WORK_ITEM_NOT_FOUND");
            updated = { ...updated, ...await replyMeetingDelegation(tx, updated, false) };
            return { meeting: updated, record: await saveMeeting(updated, Number(current.revision ?? 1) + 1, current, tx) };
          }
          const previous = persistedDevelopmentWorkItem(item);
          if (previous.projectId !== meeting.projectId || !projectAllowed(principal, previous.projectId)) throw new Error("FORBIDDEN_SCOPE");
          if ((body.expectedWorkItemRevision !== undefined && Number(body.expectedWorkItemRevision) !== previous.revision)
              || String(previous.revision) !== meeting.proposerFork.workItemRevision) throw new Error("DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT");
          const gate = await workItemAutomationGate(tx, previous, at);
          if (updated.humanLockSnapshotDigest && updated.humanLockSnapshotDigest !== gate.snapshotDigest) throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
          if (updated.actionRequestId && updated.actionRequestId !== body.actionRequestId) throw new Error("HUMAN_LOCK_ACTION_REQUIRED");
          const link = await replyMeetingDelegation(tx, updated, gate.locked || !!gate.reason);
          updated = { ...updated, ...link };
          if (gate.locked || gate.reason) {
            const advisory = await saveMeetingAdvisory(tx, updated, previous, gate, principal, body);
            updated = { ...updated, advisory: true };
            await saveMeeting(updated, Number(current.revision ?? 1) + 1, current, tx);
            return { meeting: { ...updated, advisory: true }, ...advisory };
          }
          if (body.actionRequestId !== undefined) throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
          if (action === "reject") {
            const details = { ...link, meetingId, workItemId, decisionDigest: digestValue(updated.decision), workItemRevision: previous.revision,
              outcome: action, decidedBy, rationale: updated.decision!.rationale, createdAt: at };
            const receipt = entity(`meeting-decision:${meetingId}:${previous.revision}`, { ...details, receiptDigest: digestValue(details) });
            await tx.saveExpertMeetingDecisionReceipt(receipt);
            await saveMeeting(updated, Number(current.revision ?? 1) + 1, current, tx);
            return { meeting: updated, receipt };
          }
          const authorization = authorizeSuspendToTodo(updated, { workItemId, currentStatus: previous.status, changedAt: at });
          const transitioned = transitionDevelopmentWorkItem(previous, "todo", { kind: "expert_meeting", id: meeting.id, meetingApproved: true, reason: authorization.decisionDigest }, previous.revision, at);
          const workItem = { ...item, payload: { ...item.payload, ...transitioned.item }, status: transitioned.item.status, revision: transitioned.item.revision, updatedAt: at };
          await tx.saveWorkItem(workItem);
          await tx.saveWorkItemEvent(entity(`${workItemId}:${workItem.revision}`, { ...transitioned.event, humanLockSnapshotDigest: gate.snapshotDigest }, { workItemId, eventType: "expert_meeting.approved" }));
          const receiptPayload = { ...link, meetingId, workItemId, decisionDigest: authorization.decisionDigest, workItemRevision: workItem.revision, approvedBy: authorization.approvedBy, createdAt: at };
          const receipt = entity(`meeting-decision:${meetingId}:${workItem.revision}`, { ...receiptPayload, receiptDigest: digestValue(receiptPayload) });
          await tx.saveExpertMeetingDecisionReceipt(receipt);
          await saveMeeting(updated, Number(current.revision ?? 1) + 1, current, tx);
          return { meeting: updated, workItem, authorization, receipt };
        });
        if (result.workItem) await dispatchWorkItemEvent(result.workItem, "suspend");
        return respond(result.record ?? result, 200);
      }
      return respond(await withReviewTransaction(repository, tx => saveMeeting(updated, Number(current.revision ?? 1) + 1, current, tx)), 200);
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "EXPERT_MEETING_COMMAND_FAILED" }, 409); }
  }
  if (professorRunAlias || runs?.[2]) {
    if (!runtime) return respond({ code: "PROFESSOR_RUNTIME_UNAVAILABLE" }, 503);
    const runId = idOf(professorRunAlias?.[1] ?? runs![2]);
    const action = professorRunAlias?.[2] ?? runs?.[3];
    const run = await runtime.get(runId);
    if (!run) return respond({ code: "PROFESSOR_RUN_NOT_FOUND" }, 404);
    if ((runs && idOf(runs[1]) !== run.professorId) || (principal.role === "professor" && principal.professorId !== run.professorId)) {
      return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    }
    if (!projectAllowed(principal, run.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    if (method === "GET" && !action) return respond(run);
    if (method !== "POST" || !action) return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    if (!canWrite(principal)) return forbidden();
    try {
      if (action === "escalate") {
        const body = await readBody(request);
        if (Object.keys(body).some(key => !["reason", "generation"].includes(key))) return respond({ code: "PROFESSOR_ESCALATION_INVALID" }, 400);
        const next = await runtime.escalateToSubagents(runId, typeof body.reason === "string" ? body.reason : "",
          { generation: body.generation === undefined ? run.generation : Number(body.generation) });
        if (options.runtimeWorker && next.id && next.status === "queued") void options.runtimeWorker.dispatch(next.id).catch(() => undefined);
        return respond(next, 201);
      }
      const next = action === "pause" ? await runtime.pause(runId) : action === "resume" ? await runtime.resume(runId) : await runtime.cancel(runId);
      if (action === "resume" && options.runtimeWorker) void options.runtimeWorker.dispatch(runId).catch(() => undefined);
      return respond(next);
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_RUN_ACTION_FAILED" }, 409); }
  }
  if (runs) {
    if (!runtime) return respond({ code: "PROFESSOR_RUNTIME_UNAVAILABLE" }, 503);
    const professorId = idOf(runs[1]);
    if (principal.role === "professor" && principal.professorId !== professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    if (method === "GET") return respond((await runtime.list(professorId)).filter(run => projectAllowed(principal, run.projectId)));
    if (method !== "POST" || !canWrite(principal)) return method === "POST" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
    const body = await readCommandBody(request, principal);
    // Effort, permission and tool lineage are host-owned facts. Ignore any
    // caller-provided values and rebuild them from the durable Professor,
    // grant and binding records for this run.
    const professorRecord = await repository.get("professor_agents", professorId);
    const professorPayload = professorRecord?.payload ?? {};
    const configuredEffort = typeof professorPayload.effort === "string" && professorPayload.effort.trim() ? professorPayload.effort.trim() : "high";
    const taskId = typeof body.taskId === "string" ? body.taskId : undefined;
    const itemId = typeof body.workItemId === "string" ? body.workItemId : taskId;
    const item = itemId ? await repository.get("development_work_items", itemId) : undefined;
    const workItemId = item?.id ?? (typeof body.workItemId === "string" ? body.workItemId : undefined);
    const itemProject = item ? workItemProjectId(item) : undefined;
    const professorProject = professorPayload.scope === "project" ? String(professorPayload.projectId ?? "") : undefined;
    const projectId = itemProject ?? professorProject ?? (typeof body.projectId === "string" ? body.projectId : undefined);
    if ((body.projectId && projectId !== body.projectId) || (professorProject && professorProject !== projectId)
      || !projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const workItemType = String(item?.payload.type ?? body.workItemType ?? "").trim().toLowerCase().replaceAll("-", "_");
    const boardWorkItemType = ["epic", "feature", "user_story", "task", "sub_task"].includes(workItemType);
    const executionSource = workItemId || boardWorkItemType ? "work-item" as const
      : principal.role === "professor" ? "professor" as const : "foreman" as const;
    const policy = resolveProfessorExecutionPolicy({
      professorKind: professorPayload.kind,
      source: executionSource, task: body.task, workItemId, workItemType, configuredEffort,
      professorSubagentsEnabled: professorPayload.subagentsEnabled,
    });
    const grants = (await repository.list("professor_grants", "professor_id=?", [professorId]))
      .filter(row => String(row.payload.professorId ?? row.payload.professor_id ?? professorId) === professorId)
      .map(row => ({ id: row.id, revision: row.revision ?? 1, payload: row.payload }))
      .sort((a, b) => a.id.localeCompare(b.id) || a.revision - b.revision);
    const permissionDigest = digestValue({ professorId, grants });
    const toolRows = await repository.list("professor_tool_bindings", "professor_id=?", [professorId]);
    let toolBindingIds: string[] = [];
    let toolPackRevision = "";
    try {
      const activeToolBindings = toolRows.length
        ? toolRows
          .filter(row => row.payload.enabled !== false && row.payload.status !== "disabled" && row.status !== "disabled")
          .map(row => ({
            professorId,
            toolId: String(row.payload.toolId ?? row.payload.tool_id ?? "") as ProfessorToolBinding["toolId"],
            enabled: row.payload.enabled !== false,
            permission: String(row.payload.permission ?? "read") as ProfessorToolBinding["permission"],
            revision: Number(row.payload.revision ?? row.revision ?? 1),
            updatedBy: String(row.payload.updatedBy ?? row.payload.updated_by ?? "mao.host"),
            updatedAt: String(row.payload.updatedAt ?? row.payload.updated_at ?? row.updatedAt ?? now()),
          } satisfies ProfessorToolBinding))
        : defaultProfessorToolBindings(professorId, String(professorPayload.kind ?? professorPayload.role ?? "developer"), now(), "mao.host");
      const validated = activeToolBindings.map(validateProfessorToolBinding);
      toolBindingIds = validated.map(binding => `${binding.professorId}:${binding.toolId}`).sort();
      toolPackRevision = professorToolBindingDigest(validated);
    } catch {
      return respond({ code: "PROFESSOR_TOOL_SNAPSHOT_INVALID" }, 409);
    }
    const bindings = await repository.list("professor_skill_bindings", "professor_id=?", [professorId]);
    const skills = await repository.list("professor_skills");
    const activeBindings = bindings.filter(row => row.payload.enabled !== false && row.payload.hiddenByProfessor !== true);
    let skillDigests: string[] = [];
    const skillVersionIds: string[] = [];
    const skillProvenanceDigests: string[] = [];
    try {
      skillDigests = professorSkillDigests(skills.map(row => row.payload as never), activeBindings.map(row => row.payload as never));
      for (const binding of activeBindings) {
        const skill = skills.find(row => row.id === String(binding.payload.skillId ?? binding.payload.skill_id ?? ""));
        const version = Array.isArray(skill?.payload.versions) ? (skill!.payload.versions as Array<Record<string, unknown>>).find(item => String(item.version) === String(binding.payload.pinnedVersion ?? binding.payload.pinned_version ?? "")) : undefined;
        if (typeof version?.id === "string") {
          skillVersionIds.push(version.id);
          if (version.provenance && typeof version.provenance === "object") skillProvenanceDigests.push(digestValue(version.provenance));
        }
      }
    } catch {
      return respond({ code: "PROFESSOR_SKILL_SNAPSHOT_INVALID" }, 409);
    }
    const input = {
      professorId, projectId, taskId, workItemId,
      task: typeof body.task === "string" ? body.task : undefined,
      requestId: typeof body.requestId === "string" ? body.requestId : undefined,
      senderPrincipalId: principalActorId(principal),
      senderPrincipalKind: principal.principalKind ?? principal.role ?? "unknown",
      workItemRevision: typeof body.workItemRevision === "string" || typeof body.workItemRevision === "number" ? String(body.workItemRevision) : undefined,
      input: body.input && typeof body.input === "object" && !Array.isArray(body.input) ? body.input as Record<string, unknown> : {},
      skillDigests,
      skillVersionIds,
      skillProvenanceDigests,
      toolBindingIds,
      toolPackRevision,
      permissionDigest,
      effort: policy.effort,
      executionIntent: policy.intent,
      executionSource,
      workItemType: workItemType || undefined,
      subagentsEnabled: policy.subagentsEnabled,
      allowAutonomousEscalation: policy.allowAutonomousEscalation,
      effortSelection: policy.effortSelection,
      executionPolicyRevision: policy.revision,
      executionPolicyReason: policy.reason,
      // Prompt layers are host-owned. Runtime resolves the effective global →
      // group → professor → project → repository → work-item chain from the
      // durable prompt revision table and ignores caller-supplied layers.
      promptLayers: [],
      groupIds: [],
      ...(typeof body.repositoryId === "string" ? { repositoryId: body.repositoryId } : {}),
    } satisfies ProfessorRunInput;
    try {
      const run = await runtime.start(input);
      if (options.runtimeWorker && run.id) void options.runtimeWorker.dispatch(run.id).catch(() => undefined);
      return respond(run, 201);
    }
    catch (error) { return respond({ code: error instanceof Error ? error.message : String(error) }, 400); }
  }

  if (professors) {
    const professorId = idOf(professors[1]);
    if (professors[2] === "messages") return handleProfessorMessageHttp(request, professorId, principal, repository, respond, now());
    if (method === "GET") {
      if (professorId) { const item = await repository.get("professor_agents", professorId); return item ? respond(item) : respond({ error: "professor was not found" }, 404); }
      return respond(await repository.list("professor_agents"));
    }
    if (!["POST", "PUT", "PATCH"].includes(method) || !canWrite(principal)) return method === "GET" ? respond({ code: "METHOD_NOT_ALLOWED" }, 405) : forbidden();
    const body = await readCommandBody(request, principal); const id = professorId || nextId(body);
    if (principal.role === "professor" && principal.professorId && id !== principal.professorId) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
    const existing = await repository.get("professor_agents", id);
    if (!existing && principal.role === "professor") return forbidden();
    try {
      const normalized = normalizeProfessorAgentPayload({ ...(existing?.payload ?? {}), ...body, id }, {
        id, actorId: principalActorId(principal), now: now(), existing: existing?.payload as never,
      });
      if (!projectAllowed(principal, normalized.projectId) || !projectAllowed(principal, existing?.payload.projectId as string | undefined)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const record = entity(id, normalized as unknown as Record<string, unknown>, normalized as unknown as Record<string, unknown>);
      record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt;
      await withReviewTransaction(repository, async tx => {
        if (!existing) {
          if (await tx.get("professor_agents", id)) throw new Error("PROFESSOR_REVISION_CONFLICT");
          const actor = principalActorId(principal);
          const bindings = defaultProfessorToolBindings(id, normalized.kind, normalized.createdAt, actor);
          record.payload.toolBindings = bindings.map(binding => binding.toolId);
          record.payload.toolPackRevision = professorToolBindingDigest(bindings);
          const projects = normalized.projectId ? [normalized.projectId]
            : principal.scoped && principal.role !== "admin" && !principal.projects?.has("*") ? [...(principal.projects ?? [])]
            : normalized.scope === "platform" ? "*" : [];
          const profile = normalized.kind === "perf"
            ? await provisionPerfProfessor(tx, id, normalized.projectId, projects, actor, now())
            : undefined;
          const grant = profile?.grant ?? professorDelegationGrant(id, projects, actor);
          if (profile) {
            record.payload.defaultPromptRevision = profile.defaultPromptRevision;
            record.payload.defaultSkillPackRevision = profile.defaultSkillPackRevision;
          }
          await tx.saveProfessorAgent(record);
          for (const binding of bindings) await saveProfessorTool(entity(`${id}:${binding.toolId}`, binding), tx);
          if (typeof tx.saveProfessorGrant === "function") await tx.saveProfessorGrant(entity(grant.id, grant));
          else await tx.save("professor_grants", entity(grant.id, grant));
        } else await tx.saveProfessorAgent(record);
        await auditProfessorChange(existing ? "professor.update" : "professor.create", id, principal, existing?.revision, record.revision!, { scope: normalized.scope, projectId: normalized.projectId, toolPackRevision: record.payload.toolPackRevision }, tx);
      });
      return respond(record, existing ? 200 : 201);
    } catch (error) {
      return respond({ code: error instanceof Error ? error.message : "PROFESSOR_AGENT_INVALID" }, 400);
    }
  }
  if (skills) {
    const skillId = idOf(skills[1]);
    if (method === "GET") { const item = skillId ? await repository.get("professor_skills", skillId) : await repository.list("professor_skills"); return item ? respond(item) : skillId ? respond({ error: "skill was not found" }, 404) : respond(item); }
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal); const id = skillId || nextId(body);
    if (method === "DELETE") {
      const current = await repository.get("professor_skills", id); if (!current) return respond({ error: "skill was not found" }, 404);
      try {
        const skill = current.payload as unknown as ProfessorSkill;
        assertProfessorSkillCanTrash(skill, principal.professorId ?? "", (await repository.list("professor_skill_bindings", "skill_id=?", [id])).map(reference => ({ kind: "binding", id: reference.id, active: reference.status !== "disabled" })));
        const trashed = transitionProfessorSkillStatus(skill, "trash", principal.professorId);
        current.status = trashed.status; current.payload = trashed as unknown as Record<string, unknown>; current.revision = Number(current.revision ?? 0) + 1; current.updatedAt = now(); await repository.saveProfessorSkill(current);
        await repository.saveProfessorSkillTrash(entity(`${id}:${current.revision}`, { skillId: id, actorId: principalActorId(principal), reason: "deleted", restoreStatus: "draft" }));
        return respond(current);
      } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_SKILL_DELETE_FORBIDDEN" }, 409); }
    }
    const existing = await repository.get("professor_skills", id);
    try {
      if (!existing) {
        const skill = createProfessorSkill({ id, name: String(body.name ?? id), scope: (body.scope as never) ?? "personal", ownerProfessorId: principal.professorId, ownerGroupId: typeof body.ownerGroupId === "string" ? body.ownerGroupId : undefined, projectId: typeof body.projectId === "string" ? body.projectId : undefined, sourceKind: (body.sourceKind as never) ?? "professor", sourceRef: typeof body.sourceRef === "string" ? body.sourceRef : undefined, status: "draft", createdBy: principalActorId(principal), createdAt: now(), version: String(body.version ?? "1"), content: String(body.content ?? ""), provenance: body.provenance as never });
        const record = entity(id, skill as unknown as Record<string, unknown>, { ...skill, status: skill.status }); record.status = skill.status; await repository.saveProfessorSkill(record);
        for (const version of skill.versions) await repository.saveProfessorSkillVersion({ id: version.id, status: "draft", revision: 1, payload: version, createdAt: version.createdAt, updatedAt: version.createdAt });
        return respond(record, 201);
      }
      const current = existing.payload as unknown as ProfessorSkill;
      const next = body.content === undefined ? current : addProfessorSkillVersion(current, { version: String(body.version ?? `${current.versions.length + 1}`), content: String(body.content), createdBy: principalActorId(principal), createdAt: now(), provenance: body.provenance as never });
      const record = existing; record.payload = next as unknown as Record<string, unknown>; record.status = next.status; record.revision = Number(record.revision ?? 0) + 1; record.updatedAt = now(); await repository.saveProfessorSkill(record);
      if (next.versions.length > current.versions.length) { const version = next.versions[next.versions.length - 1]; await repository.saveProfessorSkillVersion({ id: version.id, status: "draft", revision: 1, payload: version, createdAt: version.createdAt, updatedAt: version.createdAt }); }
      return respond(record, 200);
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "PROFESSOR_SKILL_INVALID" }, 400); }
  }
  if (projectResource) {
    const projectId = idOf(projectResource[1]); if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const kind = projectResource[2]!; const table = tableFor(kind)!;
    if (method === "GET") return respond(kind === "repositories" ? await listBindings(projectId) : await repository.list(table, "project_id=?", [projectId]));
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal);
    const environment = String(body.kind ?? body.environment ?? body.environmentKind ?? "").toLowerCase();
    if (principal.role === "professor" && environment === "production") return respond({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" }, 403);
    const id = nextId(body); const record = entity(id, body, { id, projectId }); record.payload = { ...record.payload, projectId };
    if (kind === "repositories") return bindRepository(projectId, body); else if (kind === "environments") await repository.saveEnvironment(record); else await repository.saveActionDefinition(record);
    return respond(record, 201);
  }
  if (meetings) {
    const meetingId = idOf(meetings[1]);
    const visible = (row: PersistedEntity) => projectAllowed(principal, String(row.payload.projectId ?? row.payload.project_id ?? ""));
    if (method === "GET") {
      if (!meetingId) return respond((await repository.list("expert_meetings")).filter(visible));
      const item = await repository.get("expert_meetings", meetingId);
      if (!item) return respond({ error: "meeting was not found" }, 404);
      return visible(item) ? respond(item) : forbidden();
    }
    if (!canWrite(principal)) return forbidden();
    const body = await readCommandBody(request, principal); const id = meetingId || nextId(body);
    const existing = await repository.get("expert_meetings", id);
    if (existing) return visible(existing) ? respond(existing, 200) : forbidden();
    try {
      const projectId = typeof body.projectId === "string" ? body.projectId : principal.projects && principal.projects.size === 1 && !principal.projects.has("*") ? [...principal.projects][0] : undefined;
      const workItemId = typeof body.workItemId === "string" ? body.workItemId : undefined;
      const workItem = workItemId ? await repository.get("development_work_items", workItemId) : undefined;
      if (workItemId && !workItem) return respond({ code: "EXPERT_MEETING_WORK_ITEM_NOT_FOUND" }, 404);
      const effectiveProjectId = projectId ?? (workItem ? String(workItem.payload.projectId ?? workItem.payload.project_id ?? "") : undefined);
      if (workItem && effectiveProjectId && String(workItem.payload.projectId ?? workItem.payload.project_id ?? "") !== effectiveProjectId) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      if (!projectAllowed(principal, effectiveProjectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const proposerProfessorId = principal.role === "professor" ? String(principal.professorId ?? "") : String(body.proposerProfessorId ?? principal.professorId ?? "");
      if (!proposerProfessorId) return respond({ code: "PROFESSOR_ID_REQUIRED" }, 400);
      const proposerFork = await professorFork(proposerProfessorId, effectiveProjectId, workItemId, workItem, id);
      const meeting = createExpertMeeting({ id, projectId: effectiveProjectId, workItemId, topic: String(body.topic ?? ""), proposerProfessorId, proposerFork, budget: body.budget && typeof body.budget === "object" && !Array.isArray(body.budget) ? body.budget as Record<string, number> : undefined, createdAt: now() });
      const record = await withReviewTransaction(repository, async tx => {
        const created = await saveMeeting(meeting, 1, undefined, tx);
        await saveMeetingFork(id, proposerFork, "proposer", tx);
        return created;
      });
      return respond(record, 201);
    } catch (error) { return respond({ code: error instanceof Error ? error.message : "EXPERT_MEETING_CREATE_FAILED" }, 400); }
  }
  return undefined;
}
