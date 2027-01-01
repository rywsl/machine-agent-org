import { randomUuid, SystemClock } from "./legacy/foundation";
import { createHash } from "node:crypto";
import type { ProfessorDevelopmentRepository, PersistedEntity } from "./professor-development-store";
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

type ResearchPrincipal = { role?: string; principalId?: string; professorId?: string };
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
      return json({ tasks });
    }
    if (request.method === "POST" && path === "/research/tasks") {
      const input = await bodyOf(request);
      const actor = options.principal?.principalId || options.principal?.professorId || options.principal?.role || "foreman";
      const researchProfessorId = options.researchProfessorId || options.principal?.professorId || "professor.research";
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
      await repository.saveResearchTask(asEntity(task.id, task as unknown as Record<string, unknown>, task.status, now(), task.revision));
      return json({ task }, 201);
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
      if (request.method === "GET" && action === "receipt") {
        const receipts = await repository.list("research_receipts", "task_id=?", [taskId]);
        return receipts[0] ? json({ receipt: receipts[0].payload }) : json({ code: "RESEARCH_RECEIPT_NOT_FOUND" }, 404);
      }
      if (request.method === "POST" && action === "transition") {
        const input = await bodyOf(request);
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
        await repository.saveResearchSource(asEntity(source.sourceId, source as unknown as Record<string, unknown>, source.verificationStatus, now()));
        return json({ source }, 201);
      }
      if (request.method === "POST" && action === "evidence") {
        const input = await bodyOf(request);
        const sourceId = stringValue(input.sourceId);
        if (!sourceId || !(await repository.get("research_sources", sourceId))) return json({ code: "RESEARCH_SOURCE_NOT_FOUND" }, 404);
        const evidence = createResearchEvidence({
          evidenceId: stringValue(input.evidenceId) || `research-evidence:${uuid()}`,
          sourceId,
          summary: stringValue(input.summary),
          claims: Array.isArray(input.claims) ? input.claims.filter((item): item is string => typeof item === "string") : [],
          confidence: stringValue(input.confidence, "medium") as ResearchEvidence["confidence"],
          createdAt: stringValue(input.createdAt, now()),
        });
        await repository.saveResearchEvidence(asEntity(evidence.evidenceId, { ...evidence, taskId }, "active", now()));
        return json({ evidence }, 201);
      }
      if (request.method === "POST" && action === "report") {
        const input = await bodyOf(request);
        const sourceRows = await repository.list("research_sources", "task_id=?", [taskId]);
        const evidenceRows = await repository.list("research_evidence", "task_id=?", [taskId]);
        const sources = sourceRows.map(row => row.payload as unknown as ResearchSource);
        const evidence = evidenceRows.map(row => row.payload as unknown as ResearchEvidence);
        const reportId = stringValue(input.id) || `research-report:${uuid()}`;
        const receiptId = `research-receipt:${uuid()}`;
        const report = createResearchReport({
          id: reportId,
          taskId,
          question: task.question,
          searchScope: task.searchScope,
          sourceIds: Array.isArray(input.sourceIds) ? input.sourceIds.filter((item): item is string => typeof item === "string") : sources.map(source => source.sourceId),
          evidence,
          feasibility: stringValue(input.feasibility, "unknown") as ResearchReport["feasibility"],
          dependencies: Array.isArray(input.dependencies) ? input.dependencies.filter((item): item is string => typeof item === "string") : [],
          risks: Array.isArray(input.risks) ? input.risks.filter((item): item is string => typeof item === "string") : [],
          internalExperimentProposals: Array.isArray(input.internalExperimentProposals) ? input.internalExperimentProposals.filter((item): item is string => typeof item === "string") : [],
          limitations: Array.isArray(input.limitations) ? input.limitations.filter((item): item is string => typeof item === "string") : [],
          createdAt: now(),
        }, sources, receiptId);
        const receipt = createResearchReceipt({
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
        if (options.principal?.role === "professor") {
          const taskEntity = taskId ? await repository.get("research_tasks", taskId) : undefined;
          if (!taskEntity) return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
          assertProfessorTaskOwner(options.principal, taskEntity.payload as unknown as ResearchTask);
        }
        const delegation = createResearchDelegation({
          delegationId: stringValue(input.delegationId) || `delegation:${uuid()}`,
          taskId,
          foremanId: options.foremanId || options.principal?.principalId || options.principal?.professorId || "foreman",
          professorId: options.researchProfessorId || "professor.research",
          status: "pending",
          createdAt: now(),
        });
        await repository.saveResearchDelegation(asEntity(delegation.id, delegation as unknown as Record<string, unknown>, delegation.status, now()));
        return json({ delegation }, 201);
      }
      if (request.method === "POST" && delegationMatch[1] && path.endsWith("/complete")) {
        const id = decodeURIComponent(delegationMatch[1]);
        const current = await repository.get("research_delegations", id);
        if (!current) return json({ code: "RESEARCH_DELEGATION_NOT_FOUND" }, 404);
        if (options.principal?.role === "professor") {
          const delegation = current.payload as unknown as ResearchDelegationReceipt;
          const taskEntity = delegation.taskId ? await repository.get("research_tasks", delegation.taskId) : undefined;
          if (!taskEntity) return json({ code: "RESEARCH_TASK_NOT_FOUND" }, 404);
          assertProfessorTaskOwner(options.principal, taskEntity.payload as unknown as ResearchTask);
        }
        const input = await bodyOf(request);
        const next = { ...(current.payload as unknown as ResearchDelegationReceipt), status: stringValue(input.status, "completed") as ResearchTaskStatus, ...(typeof input.resultDigest === "string" ? { resultDigest: input.resultDigest } : {}), ...(typeof input.researchReceiptId === "string" ? { researchReceiptId: input.researchReceiptId } : {}), updatedAt: now() };
        await repository.saveResearchDelegation(asEntity(id, next as unknown as Record<string, unknown>, next.status, now()));
        return json({ delegation: next });
      }
    }
    return undefined;
  } catch (cause) {
    const code = errorCode(cause);
    return json({ code }, code === "RESEARCH_TASK_NOT_OWNED" ? 403 : 400);
  }
}
