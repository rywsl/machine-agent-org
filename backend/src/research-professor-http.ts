import { randomUuid, SystemClock } from "./legacy/foundation";
import { createHash } from "node:crypto";
import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
import { activeParent } from "./factory-systems-professor-delegation";
import { withReviewTransaction } from "./human-lock-context";
import { assignResearch, completeResearchReport } from "./research-delegation";
import type { ForemanResearchGateway } from "./foreman-research";
import {
  createResearchDelegation,
  createResearchEvidence,
  createResearchReceipt,
  createResearchReport,
  createResearchSource,
  createResearchTask,
  transitionResearchTask,
  type ResearchDelegationReceipt,
  type ResearchEvidence,
  type ResearchReceipt,
  type ResearchReport,
  type ResearchSource,
  type ResearchTask,
  type ResearchTaskStatus,
} from "./research-professor";

type ResearchPrincipal = { role?: string; principalId?: string; professorId?: string; scoped?: boolean; projects?: ReadonlySet<string> };
const inProject = (principal: ResearchPrincipal | undefined, id: string | undefined) =>
  !principal?.scoped || principal.role === "admin" || !!id && !!(principal.projects?.has("*") || principal.projects?.has(id));
export type ResearchProfessorHttpOptions = {
  repository: ProfessorDevelopmentRepository;
  principal?: ResearchPrincipal;
  /** Host-owned facts. Request bodies cannot override these values. */
  researchProfessorId?: string;
  runSnapshotDigest?: string;
  promptDigest?: string;
  skillsDigest?: string;
  permissionDigest?: string;
  foremanId?: string;
  researchGateway?: ForemanResearchGateway;
  now?: () => string;
  uuid?: () => string;
};
const allowed = (principal: ResearchPrincipal | undefined) => principal?.role === "admin" || principal?.role === "foreman" || principal?.role === "professor";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const bodyOf = async (request: Request): Promise<Record<string, unknown>> => {
  const value = await request.json().catch(() => ({}));
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
const stringValue = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback;
const asEntity = (id: string, payload: Record<string, unknown>, status?: string, now = new SystemClock().now().toISOString(), revision = 1): PersistedEntity => ({ id, payload, status, revision, createdAt: stringValue(payload.createdAt, now), updatedAt: now });
const errorCode = (cause: unknown) => cause instanceof Error ? cause.message : "RESEARCH_REQUEST_INVALID";
const digestValue = (value: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex")}`;
const isProfessorTaskOwner = (principal: ResearchPrincipal | undefined, task: ResearchTask) => principal?.role !== "professor" || task.researchProfessorId === principal.professorId;
const assertProfessorTaskOwner = (principal: ResearchPrincipal | undefined, task: ResearchTask) => {
  if (!inProject(principal, task.projectId)) throw new Error("RESEARCH_PROJECT_FORBIDDEN");
  if (!isProfessorTaskOwner(principal, task)) throw new Error("RESEARCH_TASK_NOT_OWNED");
};
const fetchEvidence = (result: unknown): Record<string, unknown> => {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("RESEARCH_FETCH_RESULT_INVALID");
  const evidence = (result as Record<string, unknown>).evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) throw new Error("RESEARCH_FETCH_RESULT_INVALID");
  const value = evidence as Record<string, unknown>;
  if (typeof value.finalUrl !== "string" || !value.finalUrl.trim() || typeof value.digest !== "string" || !value.digest.trim()
    || typeof value.status !== "number" || !Number.isInteger(value.status) || value.status < 200 || value.status >= 300) {
    throw new Error("RESEARCH_FETCH_RESULT_INVALID");
  }
  try {
    const parsed = new URL(value.finalUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("invalid protocol");
  } catch {
    throw new Error("RESEARCH_FETCH_RESULT_INVALID");
  }
  return value;
};

export async function handleResearchProfessorHttp(request: Request, options: ResearchProfessorHttpOptions): Promise<Response | undefined> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/(?:v1|async)/, "").replace(/\/$/, "") || "/";
  if (!path.startsWith("/research/")) return undefined;
  if (!allowed(options.principal)) return json({ code: "FORBIDDEN_ROLE" }, 403);
  if (options.principal?.role === "professor" && options.principal.professorId !== (options.researchProfessorId ?? "professor.research")) {
    return json({ code: "RESEARCH_PROFESSOR_ID_REQUIRED" }, 403);
  }
  // Keep all local state changes in one transaction, excluding provider I/O.
  if (request.method === "POST" && !/\/(?:browser\/[^/]+|search|fetch)$/.test(path)) {
    try {
      return await withReviewTransaction(options.repository, repository => researchRoute(request, { ...options, repository }, url, path));
    } catch (cause) { return json({ code: errorCode(cause) }, 409); }
  }
  return researchRoute(request, options, url, path);
}

async function researchRoute(request: Request, options: ResearchProfessorHttpOptions, url: URL, path: string): Promise<Response | undefined> {
  const now = options.now ?? (() => new SystemClock().now().toISOString());
  const uuid = options.uuid ?? randomUuid;
  const repository = options.repository;
  try {
    if (request.method === "GET" && path === "/research/tasks") {
      const projectId = url.searchParams.get("projectId");
      const professorId = options.principal?.role === "professor" ? options.principal.professorId : undefined;
      const where = professorId
        ? (projectId ? "research_professor_id=? AND project_id=?" : "research_professor_id=?")
        : (projectId ? "project_id=?" : "1=1");
      const params = professorId ? (projectId ? [professorId, projectId] : [professorId]) : (projectId ? [projectId] : []);
      const tasks = await repository.list("research_tasks", where, params);
      return json({ tasks: tasks.filter(task => inProject(options.principal, stringValue(task.payload.projectId))) });
    }
    if (request.method === "POST" && path === "/research/tasks") {
      const input = await bodyOf(request);
      const actor = options.principal?.principalId || options.principal?.professorId || options.principal?.role || "foreman";
      const direct = input.direct === true && options.principal?.role === "foreman";
      const researchProfessorId = direct ? actor : options.researchProfessorId || options.principal?.professorId || "professor.research";
      const task = createResearchTask({
        id: stringValue(input.id) || `research-task:${uuid()}`,
        projectId: typeof input.projectId === "string" ? input.projectId : undefined,
        question: stringValue(input.question),
        searchScope: Array.isArray(input.searchScope) ? input.searchScope.filter((item): item is string => typeof item === "string") : [],
        requestedBy: actor,
        researchProfessorId,
        ...(options.runSnapshotDigest ? { runSnapshotDigest: options.runSnapshotDigest } : {}),
        createdAt: now(),
      });
      assertProfessorTaskOwner(options.principal, task);
      const existing = await repository.get("research_tasks", task.id);
      if (existing) {
        if (existing.payload.requestedBy !== actor || existing.payload.projectId !== task.projectId || existing.payload.question !== task.question
          || existing.payload.researchProfessorId !== task.researchProfessorId || JSON.stringify(existing.payload.searchScope) !== JSON.stringify(task.searchScope)) {
          return json({ code: "RESEARCH_TASK_CONFLICT" }, 409);
        }
        return json({ task: existing.payload }, 200);
      }
      const parent = await activeParent(repository, options.principal!, task.projectId ?? "", input, now());
      const assignment = task.projectId && (options.principal?.role === "foreman" && !direct || parent.senderRunId)
        ? await assignResearch(repository, task, parent.senderRunId ? researchProfessorId : options.foremanId ?? actor,
          stringValue(input.requestId) || "research:" + task.id, now(), parent) : undefined;
      if (assignment) task.delegationId = assignment.delegationId;
      await repository.saveResearchTask(asEntity(task.id, task, task.status, now(), task.revision));
      return json({ task, delegation: assignment }, 201);
    }
    const taskMatch = /^\/research\/tasks\/([^/]+)(?:\/(sources|evidence|report|receipt|transition|search|fetch))?$/.exec(path);
    const fetchReceiptListMatch = /^\/research\/tasks\/([^/]+)\/fetch-receipts$/.exec(path);
    const browserMatch = /^\/research\/tasks\/([^/]+)\/browser\/(open|observe|step|close)$/.exec(path);
    const browserListMatch = /^\/research\/tasks\/([^/]+)\/browser$/.exec(path);
    if (browserListMatch && request.method === "GET") {
      const taskId = decodeURIComponent(browserListMatch[1]!);
      const taskEntity = await repository.get("research_tasks", taskId);
      if (!taskEntity) return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
      assertProfessorTaskOwner(options.principal, taskEntity.payload as unknown as ResearchTask);
      return json({ receipts: await repository.list("research_browser_receipts", "task_id=?", [taskId]) });
    }
    if (fetchReceiptListMatch && request.method === "GET") {
      const taskId = decodeURIComponent(fetchReceiptListMatch[1]!);
      const taskEntity = await repository.get("research_tasks", taskId);
      if (!taskEntity) return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
      assertProfessorTaskOwner(options.principal, taskEntity.payload as unknown as ResearchTask);
      return json({ receipts: await repository.list("research_fetch_receipts", "task_id=?", [taskId]) });
    }
    if (browserMatch) {
      if (request.method !== "POST") return json({ code: "METHOD_NOT_ALLOWED" }, 405);
      if (!options.researchGateway) return json({ code: "RESEARCH_GATEWAY_UNAVAILABLE" }, 503);
      const taskId = decodeURIComponent(browserMatch[1]!);
      const taskEntity = await repository.get("research_tasks", taskId);
      if (!taskEntity) return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
      const task = taskEntity.payload as unknown as ResearchTask;
      assertProfessorTaskOwner(options.principal, task);
      const input = await bodyOf(request);
      const operation = browserMatch[2]! as "open" | "observe" | "step" | "close";
      const gatewayOp = `research.browser.${operation}` as "research.browser.open" | "research.browser.observe" | "research.browser.step" | "research.browser.close";
      const sessionId = typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim() : undefined;
      if (operation !== "open") {
        if (!sessionId) return json({ code: "RESEARCH_BROWSER_SESSION_REQUIRED" }, 400);
        const owned = await repository.list("research_browser_receipts", "task_id=? AND session_id=?", [taskId, sessionId]);
        if (!owned.length) return json({ code: "RESEARCH_BROWSER_SESSION_NOT_OWNED" }, 403);
      }
      const args: Record<string, unknown> = operation === "open"
        ? { url: stringValue(input.url), ...(typeof input.accountId === "string" ? { accountId: input.accountId } : {}) }
        : operation === "step" ? { sessionId, action: input.action } : { ...(sessionId ? { sessionId } : {}) };
      if (operation === "open" && !args.url) return json({ code: "RESEARCH_BROWSER_URL_REQUIRED" }, 400);
      const result = await options.researchGateway.execute(gatewayOp, args, { inboxId: `research:${task.id}`, projectId: task.projectId });
      const value = result && typeof result === "object" ? result as Record<string, unknown> : { value: result };
      const resultSessionId = typeof value.id === "string" ? value.id : typeof value.sessionId === "string" ? value.sessionId : sessionId;
      const receiptId = typeof input.requestId === "string" && input.requestId.trim() ? `research-browser:${input.requestId.trim()}` : `research-browser:${operation}:${uuid()}`;
      const receipt = { id: receiptId, taskId, operation: gatewayOp, sessionId: resultSessionId, status: "completed", requestDigest: digestValue({ taskId, operation, args }), resultDigest: digestValue(result), result, createdAt: now() };
      const save = (repository as unknown as { saveResearchBrowserReceipt?: (entity: PersistedEntity) => Promise<unknown> }).saveResearchBrowserReceipt;
      if (typeof save === "function") await save.call(repository, asEntity(receiptId, receipt, "completed", now()));
      return json({ taskId, operation: gatewayOp, sessionId: resultSessionId, result, receipt }, operation === "open" ? 201 : 200);
    }
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]!);
      const action = taskMatch[2];
      const taskEntity = await repository.get("research_tasks", taskId);
      if (!taskEntity) return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
      const task = taskEntity.payload as unknown as ResearchTask;
      assertProfessorTaskOwner(options.principal, task);
      if (request.method === "GET" && !action) return json({ task });
      if (request.method === "GET" && action === "sources") return json({ sources: await repository.list("research_sources", "task_id=?", [taskId]) });
      if (request.method === "GET" && action === "evidence") return json({ evidence: await repository.list("research_evidence", "task_id=?", [taskId]) });
      if (request.method === "GET" && action === "report") {
        const row = task.reportId ? await repository.get("research_reports", task.reportId) : undefined;
        return row && row.payload.taskId === taskId ? json({ report: row.payload }) : json({ code: "RESEARCH_REPORT_NOT_FOUND" }, 404);
      }
      if (request.method === "GET" && action === "receipt") {
        const receipts = await repository.list("research_receipts", "task_id=?", [taskId]);
        return receipts[0] ? json({ receipt: receipts[0].payload }) : json({ code: "RESEARCH_RECEIPT_NOT_FOUND" }, 404);
      }
      if (request.method === "POST" && action === "transition") {
        const input = await bodyOf(request);
        if (input.status === "completed") return json({ code: "RESEARCH_REPORT_REQUIRED" }, 409);
        const next = transitionResearchTask(task, stringValue(input.status) as ResearchTaskStatus, now(), stringValue(input.blocker) || undefined);
        await repository.saveResearchTask(asEntity(taskId, next as unknown as Record<string, unknown>, next.status, now(), next.revision));
        return json({ task: next });
      }
      if (request.method === "POST" && action === "search") {
        if (!options.researchGateway) return json({ code: "RESEARCH_GATEWAY_UNAVAILABLE" }, 503);
        const input = await bodyOf(request);
        const query = stringValue(input.query, task.question);
        const maxResults = typeof input.maxResults === "number" && Number.isFinite(input.maxResults) ? Math.max(1, Math.min(20, Math.floor(input.maxResults))) : 10;
        const result = await options.researchGateway.execute("research.search", { query, maxResults }, { inboxId: `research:${task.id}`, projectId: task.projectId });
        const items = result && typeof result === "object" && Array.isArray((result as { items?: unknown }).items) ? (result as { items: unknown[] }).items : [];
        const sources: ResearchSource[] = [];
        for (const item of items) {
          if (!item || typeof item !== "object" || typeof (item as { url?: unknown }).url !== "string") continue;
          const hit = item as { url: string; title?: string; snippet?: string };
          const source = createResearchSource({ sourceId: `research-source:${uuid()}`, taskId, url: hit.url, title: hit.title, sourceKind: "search_result", fetchedAt: now(), citation: hit.snippet });
          await repository.saveResearchSource(asEntity(source.sourceId, source as unknown as Record<string, unknown>, source.verificationStatus, now()));
          sources.push(source);
        }
        const searching = task.status === "pending" || task.status === "needs_clarification" || task.status === "stale" ? transitionResearchTask(task, "researching", now()) : task;
        if (searching !== task) await repository.saveResearchTask(asEntity(task.id, searching as unknown as Record<string, unknown>, searching.status, now(), searching.revision));
        return json({ task: searching, query, sources });
      }
      if (request.method === "POST" && action === "fetch") {
        if (!options.researchGateway) return json({ code: "RESEARCH_GATEWAY_UNAVAILABLE" }, 503);
        const input = await bodyOf(request);
        const urlValue = stringValue(input.url);
        if (!urlValue) return json({ code: "RESEARCH_FETCH_URL_REQUIRED" }, 400);
        const args: Record<string, unknown> = { url: urlValue };
        for (const key of ["method", "headers", "body", "maxBytes"]) if (input[key] !== undefined) args[key] = input[key];
        const result = await options.researchGateway.execute("research.fetch", args, { inboxId: `research:${task.id}`, projectId: task.projectId });
        const evidence = fetchEvidence(result);
        const sourceUrl = evidence.finalUrl as string;
        const source = createResearchSource({ sourceId: `research-source:${uuid()}`, taskId, url: sourceUrl, title: typeof evidence.title === "string" ? evidence.title : undefined, sourceKind: "web_page", fetchedAt: now(), responseStatus: typeof evidence.status === "number" ? evidence.status : undefined, contentType: typeof evidence.contentType === "string" ? evidence.contentType : undefined, verificationStatus: "unverified", citation: typeof evidence.summary === "string" ? evidence.summary : undefined, ...(typeof evidence.digest === "string" ? { sourceDigest: evidence.digest } : {}) });
        await repository.saveResearchSource(asEntity(source.sourceId, source as unknown as Record<string, unknown>, source.verificationStatus, now()));
        const receiptId = `research-fetch:${uuid()}`;
        const receipt = { id: receiptId, taskId, operation: "research.fetch", status: "completed", requestDigest: digestValue(args), resultDigest: digestValue(result), result, createdAt: now() };
        const saveFetchReceipt = (repository as unknown as { saveResearchFetchReceipt?: (entity: PersistedEntity) => Promise<unknown> }).saveResearchFetchReceipt;
        if (typeof saveFetchReceipt === "function") await saveFetchReceipt.call(repository, asEntity(receiptId, receipt, "completed", now()));
        const researching = task.status === "pending" || task.status === "needs_clarification" || task.status === "stale"
          ? transitionResearchTask(task, "researching", now()) : task;
        if (researching !== task) await repository.saveResearchTask(asEntity(task.id, researching as unknown as Record<string, unknown>, researching.status, now(), researching.revision));
        return json({ task: researching, taskId, result, source, receipt });
      }
      if (request.method === "POST" && action === "sources") {
        const input = await bodyOf(request);
        const source = createResearchSource({
          sourceId: stringValue(input.sourceId) || `research-source:${uuid()}`,
          taskId,
          url: stringValue(input.url),
          title: typeof input.title === "string" ? input.title : undefined,
          sourceKind: stringValue(input.sourceKind, "web_page") as ResearchSource["sourceKind"],
          fetchedAt: stringValue(input.fetchedAt, now()),
          responseStatus: typeof input.responseStatus === "number" ? input.responseStatus : undefined,
          contentType: typeof input.contentType === "string" ? input.contentType : undefined,
          verificationStatus: stringValue(input.verificationStatus, "unverified") as ResearchSource["verificationStatus"],
          citation: typeof input.citation === "string" ? input.citation : undefined,
        });
        if (await repository.get("research_sources", source.sourceId)) return json({ code: "RESEARCH_SOURCE_CONFLICT" }, 409);
        await repository.saveResearchSource(asEntity(source.sourceId, source, source.verificationStatus, now()));
        return json({ source }, 201);
      }
      if (request.method === "POST" && action === "evidence") {
        const input = await bodyOf(request);
        const sourceId = stringValue(input.sourceId);
        if (!sourceId || (await repository.get("research_sources", sourceId))?.payload.taskId !== taskId) return json({ code: "RESEARCH_SOURCE_NOT_FOUND" }, 404);
        const evidence = createResearchEvidence({
          evidenceId: stringValue(input.evidenceId) || `research-evidence:${uuid()}`,
          sourceId,
          summary: stringValue(input.summary),
          claims: Array.isArray(input.claims) ? input.claims.filter((item): item is string => typeof item === "string") : [],
          confidence: stringValue(input.confidence, "medium") as ResearchEvidence["confidence"],
          createdAt: stringValue(input.createdAt, now()),
        });
        if (await repository.get("research_evidence", evidence.evidenceId)) return json({ code: "RESEARCH_EVIDENCE_CONFLICT" }, 409);
        await repository.saveResearchEvidence(asEntity(evidence.evidenceId, { ...evidence, taskId }, "active", now()));
        return json({ evidence }, 201);
      }
      if (request.method === "POST" && action === "report") {
        const input = await bodyOf(request);
        if (task.projectId && !task.delegationId && options.principal?.role !== "professor" && task.researchProfessorId !== options.principal?.principalId) return json({ code: "RESEARCH_REPLY_OWNER_REQUIRED" }, 403);
        if (task.delegationId && options.principal?.role !== "professor") return json({ code: "RESEARCH_REPLY_OWNER_REQUIRED" }, 403);
        const sourceRows = await repository.list("research_sources", "task_id=?", [taskId]);
        const evidenceRows = await repository.list("research_evidence", "task_id=?", [taskId]);
        const sources = sourceRows.map(row => row.payload as unknown as ResearchSource);
        const sourceIds = Array.isArray(input.sourceIds) ? input.sourceIds.filter((item): item is string => typeof item === "string") : sources.map(source => source.sourceId);
        const evidence = evidenceRows.map(row => row.payload as unknown as ResearchEvidence).filter(item => sourceIds.includes(item.sourceId));
        const reportId = stringValue(input.id) || `research-report:${uuid()}`;
        const receiptId = `research-receipt:${uuid()}`;
        if (await repository.get("research_reports", reportId) || await repository.get("research_receipts", receiptId)) return json({ code: "RESEARCH_REPORT_CONFLICT" }, 409);
        const report = createResearchReport({
          projectId: task.projectId, delegationId: task.delegationId,
          id: reportId,
          taskId,
          question: task.question,
          searchScope: task.searchScope,
          sourceIds,
          evidence,
          feasibility: stringValue(input.feasibility, "unknown") as ResearchReport["feasibility"],
          dependencies: Array.isArray(input.dependencies) ? input.dependencies.filter((item): item is string => typeof item === "string") : [],
          risks: Array.isArray(input.risks) ? input.risks.filter((item): item is string => typeof item === "string") : [],
          internalExperimentProposals: Array.isArray(input.internalExperimentProposals) ? input.internalExperimentProposals.filter((item): item is string => typeof item === "string") : [],
          limitations: Array.isArray(input.limitations) ? input.limitations.filter((item): item is string => typeof item === "string") : [],
          createdAt: now(),
        }, sources, receiptId);
        const receipt = createResearchReceipt({
          projectId: task.projectId, delegationId: task.delegationId,
          id: receiptId,
          taskId,
          researchProfessorId: task.researchProfessorId,
          requestedBy: task.requestedBy,
          status: "completed",
          runSnapshotDigest: options.runSnapshotDigest || task.runSnapshotDigest || "snapshot:missing",
          promptDigest: options.promptDigest || "prompt:unknown",
          skillsDigest: options.skillsDigest || "skills:unknown",
          permissionDigest: options.permissionDigest || "permissions:unknown",
          sourceDigest: report.sourceDigest,
          evidenceDigest: report.evidenceDigest,
          reportDigest: report.reportDigest,
          createdAt: now(),
        });
        const completed = transitionResearchTask(task, "researching", now());
        const finalTask = transitionResearchTask({ ...completed, sourceDigest: report.sourceDigest, reportDigest: report.reportDigest, receiptId }, "completed", now());
        finalTask.reportId = report.id;
        if (task.delegationId) {
          const link = await completeResearchReport(repository, finalTask, report, receipt, sources, stringValue(input.originalBody), now());
          Object.assign(finalTask, link);
          Object.assign(report, link);
          Object.assign(receipt, link);
        }
        await repository.saveResearchReport(asEntity(report.id, report as unknown as Record<string, unknown>, "completed", now()));
        await repository.saveResearchReceipt(asEntity(receipt.id, receipt as unknown as Record<string, unknown>, receipt.status, now()));
        await repository.saveResearchTask(asEntity(taskId, finalTask as unknown as Record<string, unknown>, finalTask.status, now(), finalTask.revision));
        return json({ task: finalTask, report, receipt }, 201);
      }
    }
    const delegationMatch = /^\/research\/delegations(?:\/([^/]+))?(?:\/complete)?$/.exec(path);
    if (delegationMatch) {
      if (request.method === "POST" && !delegationMatch[1]) {
        const input = await bodyOf(request);
        const taskId = stringValue(input.taskId);
        const task = (await repository.get("research_tasks", taskId))?.payload as unknown as ResearchTask | undefined;
        if (!taskId || !task && (options.principal?.role === "professor" || options.principal?.scoped || input.projectId)) {
          return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
        }
        if (task) assertProfessorTaskOwner(options.principal, task);
        if (task?.projectId) {
          if (task.delegationId) {
            const stored = await repository.get("research_delegations", task.delegationId);
            if (!stored || stored.payload.taskId !== taskId) return json({ code: "RESEARCH_DELEGATION_CONFLICT" }, 409);
            return json({ delegation: stored.payload });
          }
          if (options.principal?.role !== "foreman" || task.researchProfessorId !== (options.researchProfessorId ?? "professor.research")) return json({ code: "RESEARCH_DISPATCH_FORBIDDEN" }, 403);
          const delegation = await assignResearch(repository, task, options.foremanId || options.principal.principalId || "foreman",
            stringValue(input.requestId) || "research:" + task.id, now());
          const next = { ...task, delegationId: delegation.delegationId, revision: task.revision + 1, updatedAt: now() };
          await repository.saveResearchTask(asEntity(taskId, next, task.status, now(), next.revision));
          return json({ delegation }, 201);
        }
        // Historical unscoped dispatch receipts can represent blocked work
        // before a task exists. They cannot supply successful evidence.
        const delegation = createResearchDelegation({
          delegationId: stringValue(input.delegationId) || `delegation:${uuid()}`,
          taskId,
          foremanId: options.foremanId || options.principal?.principalId || options.principal?.professorId || "foreman",
          professorId: options.researchProfessorId || "professor.research",
          status: "pending",
          createdAt: now(),
        });
        if (await repository.get("research_delegations", delegation.id)) return json({ code: "RESEARCH_DELEGATION_CONFLICT" }, 409);
        await repository.saveResearchDelegation(asEntity(delegation.id, delegation as unknown as Record<string, unknown>, delegation.status, now()));
        return json({ delegation }, 201);
      }
      if (request.method === "POST" && delegationMatch[1] && path.endsWith("/complete")) {
        const id = decodeURIComponent(delegationMatch[1]);
        const current = await repository.get("research_delegations", id);
        if (!current) return json({ code: "RESEARCH_DELEGATION_NOT_FOUND" }, 404);
        const delegation = current.payload as unknown as ResearchDelegationReceipt;
        const task = (await repository.get("research_tasks", delegation.taskId))?.payload as unknown as ResearchTask | undefined;
        if (task) assertProfessorTaskOwner(options.principal, task);
        if (!task && (options.principal?.role === "professor" || options.principal?.scoped || delegation.projectId)) return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
        const input = await bodyOf(request);
        const status = stringValue(input.status, "completed") as ResearchTaskStatus;
        if (status === "completed") {
          if (!task || task.status !== "completed" || !task.receiptId || task.delegationId !== id || !task.replyId
            || task.replyId !== delegation.replyId || task.receiptId !== delegation.researchReceiptId || task.reportDigest !== delegation.resultDigest
            || input.resultDigest && input.resultDigest !== task.reportDigest || input.researchReceiptId && input.researchReceiptId !== task.receiptId) {
            return json({ code: "RESEARCH_REPORT_REQUIRED" }, 409);
          }
          return json({ delegation });
        }
        if (delegation.replyId || !["blocked", "failed", "needs_clarification", "needs_reconcile"].includes(status)) return json({ code: "RESEARCH_STATUS_TRANSITION_INVALID" }, 409);
        const next = { ...delegation, status, updatedAt: now() };
        if (delegation.projectId) {
          if (!task || task.delegationId !== id || task.projectId !== delegation.projectId || options.principal?.role !== "professor") return json({ code: "RESEARCH_REPLY_OWNER_REQUIRED" }, 403);
          const reason = stringValue(input.reason);
          if (!reason.trim()) return json({ code: "RESEARCH_REASON_REQUIRED" }, 400);
          const updated = transitionResearchTask(task, status, now(), reason);
          const { finishDelegation } = await import("./delegation-service");
          const reply = await finishDelegation(repository, id, { status, originalBody: reason, structuredResult: { taskId: task.id, status } }, now());
          next.replyId = reply.replyId;
          await repository.saveResearchTask(asEntity(task.id, updated, updated.status, now(), updated.revision));
        }
        await repository.saveResearchDelegation(asEntity(id, next as unknown as Record<string, unknown>, next.status, now()));
        return json({ delegation: next });
      }
    }
    return undefined;
  } catch (cause) {
    const code = errorCode(cause);
    return json({ code }, code === "RESEARCH_TASK_NOT_OWNED" || code.endsWith("_FORBIDDEN") ? 403 : /STALE|CONFLICT/.test(code) ? 409 : 400);
  }
}
