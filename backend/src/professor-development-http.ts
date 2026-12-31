import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import type { ProfessorRuntime, ProfessorRunInput } from "./professor-runtime";
import { randomUuid, SystemClock, type Clock } from "./legacy/foundation";

type Principal = { role?: string; professorId?: string; projects?: ReadonlySet<string>; scoped?: boolean };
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
type ProfessorDevelopmentHttpOptions = { clock?: Clock; uuid?: () => string };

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
): Promise<Response | undefined> {
  if (!pathname.startsWith(`${prefix}/`)) return undefined;
  const relative = pathname.slice(prefix.length);
  const method = request.method.toUpperCase();
  const clock = options.clock ?? defaultClock;
  const uuid = options.uuid ?? randomUuid;
  const now = () => clock.now().toISOString();
  const nextId = (body: Record<string, unknown>) => typeof body.id === "string" && body.id ? body.id : uuid();
  const entity = (id: string, body: Record<string, unknown>, defaults: Record<string, unknown> = {}) => toEntity(id, body, defaults, now());
  const professors = new RegExp("^/professors(?:/([^/]+))?(?:/(messages))?$").exec(relative);
  const runs = new RegExp("^/professors/([^/]+)/runs(?:/([^/]+)(?:/(pause|resume|cancel))?)?$").exec(relative);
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
  const forbidden = () => respond({ code: "FORBIDDEN_ROLE" }, 403);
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
  if (developmentProject && method === "GET") {
    const projectId = idOf(developmentProject[1]);
    if (!projectAllowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    const [workItems, repositories, environments, actions, meetings] = await Promise.all([
      repository.list("development_work_items", "project_id=?", [projectId]), repository.list("project_repositories", "project_id=?", [projectId]),
      repository.list("project_environments", "project_id=?", [projectId]), repository.list("mao_action_definitions", "project_id=?", [projectId]), repository.list("expert_meetings", "project_id=?", [projectId]),
    ]);
    return respond({ projectId, workItems, repositories, environments, actions, meetings });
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
    if (meetingAction[2] === "forks" && method === "POST") { const body = await readBody(request); const id = nextId(body); const record = entity(id, body, { id, meetingId }); await repository.save("expert_meeting_forks", record, { meeting_id: meetingId, professor_id: String(body.professorId ?? principal.professorId ?? ""), fork_digest: String(body.forkDigest ?? "") }); return respond(record, 201); }
    if (meetingAction[2] === "approve" && method === "POST") { const current = await repository.get("expert_meetings", meetingId); if (!current) return respond({ error: "meeting was not found" }, 404); current.status = "approved"; current.payload = { ...current.payload, status: "approved", approvedBy: principal.professorId ?? principal.role }; await repository.saveExpertMeeting(current); return respond(current); }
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
    try { const run = await runtime.start(input); return respond(run, 201); }
    catch (error) { return respond({ code: error instanceof Error ? error.message : String(error) }, 400); }
  }
  if (professors) {
    const professorId = idOf(professors[1]);
    if (professors[2] === "messages") {
      if (!professorId) return respond({ code: "PROFESSOR_ID_REQUIRED" }, 400);
      if (method === "GET") return respond(await repository.list("professor_messages", "recipient_id=? OR sender_id=?", [professorId, professorId]));
      if (method !== "POST" || !canWrite(principal)) return method === "POST" ? forbidden() : respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const body = await readBody(request); const senderId = principal.professorId ?? String(body.senderId ?? "");
      if (!senderId || (principal.role === "professor" && senderId !== principal.professorId)) return respond({ code: "PROFESSOR_ID_MISMATCH" }, 403);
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
    const record = entity(id, body, existing?.payload ?? { id, projectId, status: "suspend" }); record.revision = existing ? Number(existing.revision ?? 0) + 1 : 1; record.createdAt = existing?.createdAt ?? record.createdAt; await repository.saveWorkItem(record); return respond(record, existing ? 200 : 201);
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
