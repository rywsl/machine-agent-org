import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { createResearchEvidence, createResearchReceipt, createResearchReport, createResearchSource, createResearchTask, transitionResearchTask } from "../src/research-professor";
import { handleResearchProfessorHttp } from "../src/research-professor-http";

const principal = { role: "foreman", principalId: "foreman-1" };
const open = () => {
  const store = new SqliteStore(":memory:", ":memory:");
  return professorDevelopmentRepository(store.db);
};
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost/api/v1${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("Research Professor contract", () => {
  test("requires evidence and freezes source/report/receipt digests", () => {
    const task = createResearchTask({ id: "task-1", question: "Can this integrate?", searchScope: ["official docs"], requestedBy: "foreman", researchProfessorId: "professor.research" });
    const source = createResearchSource({ sourceId: "source-1", taskId: task.id, url: "https://example.com/a#fragment", sourceKind: "web_page", fetchedAt: task.createdAt });
    const evidence = createResearchEvidence({ evidenceId: "evidence-1", sourceId: source.sourceId, summary: "The API is documented.", claims: ["supports HTTP"], confidence: "high", createdAt: task.createdAt });
    expect(() => createResearchReport({ id: "report-1", taskId: task.id, question: task.question, searchScope: task.searchScope, sourceIds: [source.sourceId], evidence: [], feasibility: "unknown", dependencies: [], risks: [], internalExperimentProposals: [], limitations: [], createdAt: task.createdAt }, [source], "receipt-1")).toThrow("RESEARCH_EVIDENCE_REQUIRED");
    const report = createResearchReport({ id: "report-1", taskId: task.id, question: task.question, searchScope: task.searchScope, sourceIds: [source.sourceId], evidence: [evidence], feasibility: "feasible", dependencies: [], risks: [], internalExperimentProposals: ["run sandbox"], limitations: [], createdAt: task.createdAt }, [source], "receipt-1");
    const receipt = createResearchReceipt({ id: "receipt-1", taskId: task.id, researchProfessorId: task.researchProfessorId, requestedBy: task.requestedBy, status: "completed", runSnapshotDigest: "snapshot:1", promptDigest: "prompt:1", skillsDigest: "skills:1", permissionDigest: "permissions:1", sourceDigest: report.sourceDigest, evidenceDigest: report.evidenceDigest, reportDigest: report.reportDigest, createdAt: task.createdAt });
    expect(source.normalizedUrl).toBe("https://example.com/a");
    expect(report.reportDigest).toMatch(/^sha256:/);
    expect(receipt.receiptDigest).toMatch(/^sha256:/);
  });
  test("rejects conflicting and unavailable source states", () => {
    const first = createResearchSource({ sourceId: "a", taskId: "t", url: "https://example.com", sourceKind: "web_page", fetchedAt: "2027-01-01T00:00:00.000Z", sourceDigest: "sha256:a" });
    const second = { ...first, sourceId: "b", sourceDigest: "sha256:b" };
    expect(() => createResearchReport({ id: "r", taskId: "t", question: "q", searchScope: ["s"], sourceIds: ["a", "b"], evidence: [{ evidenceId: "e", sourceId: "a", summary: "x", claims: ["x"], evidenceDigest: "sha256:e", confidence: "low", createdAt: "2027-01-01T00:00:00.000Z" }], feasibility: "unknown", dependencies: [], risks: [], internalExperimentProposals: [], limitations: [], createdAt: "2027-01-01T00:00:00.000Z" }, [first, second], "receipt")).toThrow("RESEARCH_SOURCE_CONFLICT");
    expect(() => createResearchReport({ id: "r", taskId: "t", question: "q", searchScope: ["s"], sourceIds: ["a"], evidence: [{ evidenceId: "e", sourceId: "a", summary: "x", claims: ["x"], evidenceDigest: "sha256:e", confidence: "low", createdAt: "2027-01-01T00:00:00.000Z" }], feasibility: "unknown", dependencies: [], risks: [], internalExperimentProposals: [], limitations: [], createdAt: "2027-01-01T00:00:00.000Z" }, [{ ...first, verificationStatus: "unavailable" }], "receipt")).toThrow("RESEARCH_SOURCE_UNAVAILABLE");
  });
  test("stale revisions cannot jump directly to completed", () => {
    const task = createResearchTask({ id: "task", question: "q", searchScope: ["s"], requestedBy: "f", researchProfessorId: "professor.research" });
    expect(() => transitionResearchTask(task, "completed")).toThrow("RESEARCH_STATUS_TRANSITION_INVALID");
    const researching = transitionResearchTask(task, "researching");
    expect(transitionResearchTask(researching, "completed").revision).toBe(3);
  });
});

describe("Research Professor HTTP", () => {
  test("sync handler persists task, source, evidence, report and receipt", async () => {
    const repository = open();
    const options = { repository, principal, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fixed" };
    const created = await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "task-1", question: "Can this integrate?", searchScope: ["official docs"] }), options);
    expect(created?.status).toBe(201);
    await handleResearchProfessorHttp(req("POST", "/research/tasks/task-1/sources", { sourceId: "source-1", url: "https://example.com", sourceKind: "web_page" }), options);
    await handleResearchProfessorHttp(req("POST", "/research/tasks/task-1/evidence", { evidenceId: "evidence-1", sourceId: "source-1", summary: "Documented", claims: ["works"] }), options);
    const report = await handleResearchProfessorHttp(req("POST", "/research/tasks/task-1/report", { feasibility: "feasible", promptDigest: "prompt:1", skillsDigest: "skills:1", permissionDigest: "permissions:1", runSnapshotDigest: "snapshot:1" }), options);
    expect(report?.status).toBe(201);
    const stored = await repository.get("research_tasks", "task-1");
    expect(stored?.status).toBe("completed");
    expect((await repository.list("research_receipts")).length).toBe(1);
  });
  test("forbidden principal cannot create a task", async () => {
    const response = await handleResearchProfessorHttp(req("POST", "/research/tasks", { question: "q", searchScope: ["s"] }), { repository: open(), principal: { role: "user" } });
    expect(response?.status).toBe(403);
  });
  test("only the Research Professor principal may use Professor-scoped research routes", async () => {
    const response = await handleResearchProfessorHttp(req("POST", "/research/tasks", { question: "q", searchScope: ["s"] }), { repository: open(), principal: { role: "professor", professorId: "professor.backend_developer" } });
    expect(response?.status).toBe(403);
  });
  test("Research Professor routes fail closed when a Professor identity is missing", async () => {
    const response = await handleResearchProfessorHttp(req("POST", "/research/tasks", { question: "q", searchScope: ["s"] }), { repository: open(), principal: { role: "professor" } });
    expect(response?.status).toBe(403);
    expect(await response?.json()).toMatchObject({ code: "RESEARCH_PROFESSOR_ID_REQUIRED" });
  });
  test("Research Professor can only list and operate tasks assigned to its identity", async () => {
    const repository = open();
    const professorOptions = { repository, principal: { role: "professor", professorId: "professor.research" }, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "scope" };
    const foremanOptions = { repository, principal, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "scope" };
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "owned-task", question: "owned", searchScope: ["docs"] }), professorOptions);
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "foreign-task", question: "foreign", searchScope: ["docs"], researchProfessorId: "professor.other" }), { ...foremanOptions, researchProfessorId: "professor.other" });
    const listed = await handleResearchProfessorHttp(req("GET", "/research/tasks"), professorOptions);
    expect((await listed!.json() as { tasks: Array<{ id: string }> }).tasks.map(task => task.id)).toEqual(["owned-task"]);
    const denied = await handleResearchProfessorHttp(req("GET", "/research/tasks/foreign-task"), professorOptions);
    expect(denied?.status).toBe(403);
    expect(await denied!.json()).toMatchObject({ code: "RESEARCH_TASK_NOT_OWNED" });
  });
  test("delegation receipt records completion without fabricating research", async () => {
    const repository = open();
    const options = { repository, principal, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fixed" };
    const created = await handleResearchProfessorHttp(req("POST", "/research/delegations", { delegationId: "delegation-1", taskId: "task-1" }), options);
    expect(created?.status).toBe(201);
    const completed = await handleResearchProfessorHttp(req("POST", "/research/delegations/delegation-1/complete", { status: "blocked", resultDigest: "sha256:blocked" }), options);
    expect(completed?.status).toBe(200);
    expect((await repository.get("research_delegations", "delegation-1"))?.status).toBe("blocked");
  });
  test("async prefix works and ignores spoofed host-owned facts", async () => {
    const repository = open();
    const options = {
      repository,
      principal: { role: "foreman", principalId: "foreman-host" },
      researchProfessorId: "professor.research-host",
      runSnapshotDigest: "snapshot:host",
      foremanId: "foreman-host",
      now: () => "2027-01-01T00:00:00.000Z",
      uuid: () => "fixed",
    };
    const response = await handleResearchProfessorHttp(new Request("http://localhost/api/async/research/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "async-task", question: "q", searchScope: ["s"], requestedBy: "attacker", researchProfessorId: "professor.attacker", runSnapshotDigest: "snapshot:attacker" }),
    }), options);
    expect(response?.status).toBe(201);
    const task = (await repository.get("research_tasks", "async-task"))?.payload as Record<string, unknown>;
    expect(task.requestedBy).toBe("foreman-host");
    expect(task.researchProfessorId).toBe("professor.research-host");
    expect(task.runSnapshotDigest).toBe("snapshot:host");
  });
  test("search action delegates to the host research gateway and persists source hits", async () => {
    const repository = open();
    const gateway = {
      execute: async (operation: string, args: Record<string, unknown>) => {
        expect(operation).toBe("research.search");
        expect(args.query).toBe("video frameworks");
        return { items: [{ url: "https://example.com/framework", title: "Framework docs", snippet: "Primary source" }] };
      },
    } as any;
    const options = { repository, principal, researchGateway: gateway, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fixed" };
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "search-task", question: "q", searchScope: ["official docs"] }), options);
    const response = await handleResearchProfessorHttp(req("POST", "/research/tasks/search-task/search", { query: "video frameworks", maxResults: 3 }), options);
    expect(response?.status).toBe(200);
    expect((await repository.list("research_sources", "task_id=?", ["search-task"])).length).toBe(1);
    expect((await repository.get("research_tasks", "search-task"))?.status).toBe("researching");
  });
  test("fetch action delegates to the host research gateway and persists source evidence and a fetch receipt", async () => {
    const repository = open();
    const gateway = { execute: async (operation: string) => {
      expect(operation).toBe("research.fetch");
      return { evidence: { finalUrl: "https://example.com/docs", title: "Docs", status: 200, contentType: "text/html", digest: "sha256:evidence", summary: "primary docs" }, text: "primary docs" };
    } } as any;
    const options = { repository, principal, researchGateway: gateway, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "fetch" };
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "fetch-task", question: "fetch docs", searchScope: ["official docs"] }), options);
    const response = await handleResearchProfessorHttp(req("POST", "/research/tasks/fetch-task/fetch", { url: "https://example.com/docs" }), options);
    expect(response?.status).toBe(200);
    const sources = await repository.list("research_sources", "task_id=?", ["fetch-task"]);
    expect(sources[0]?.payload).toMatchObject({ normalizedUrl: "https://example.com/docs", verificationStatus: "unverified" });
    expect((await repository.get("research_tasks", "fetch-task"))?.status).toBe("researching");
    expect((await repository.list("research_fetch_receipts", "task_id=?", ["fetch-task"])).length).toBe(1);
    const receipts = await handleResearchProfessorHttp(req("GET", "/research/tasks/fetch-task/fetch-receipts"), options);
    expect(receipts?.status).toBe(200);
  });
  test("fetch is available through the async Professor route and records a durable receipt", async () => {
    const repository = open();
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = [];
    const gateway = {
      execute: async (operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args });
        return { evidence: { finalUrl: "https://example.com/api", status: 200, digest: "sha256:api" }, text: "api" };
      },
    } as any;
    const options = { repository, principal: { role: "professor", professorId: "professor.research" }, researchGateway: gateway, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "async-fetch" };
    const asyncReq = (method: string, path: string, body?: unknown) => new Request(`http://localhost/api/async${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    await handleResearchProfessorHttp(asyncReq("POST", "/research/tasks", { id: "async-fetch-task", question: "fetch api", searchScope: ["official api"] }), options);
    const response = await handleResearchProfessorHttp(asyncReq("POST", "/research/tasks/async-fetch-task/fetch", { url: "https://example.com/api", method: "GET", maxBytes: 5000 }), options);
    expect(response?.status).toBe(200);
    const body = await response!.json() as Record<string, any>;
    expect(body.receipt).toMatchObject({ operation: "research.fetch", status: "completed", taskId: "async-fetch-task" });
    expect(body.receipt.requestDigest).toMatch(/^sha256:/);
    expect(calls).toEqual([{ operation: "research.fetch", args: { url: "https://example.com/api", method: "GET", maxBytes: 5000 } }]);
    expect((await repository.list("research_fetch_receipts", "task_id=?", ["async-fetch-task"])).length).toBe(1);
  });
  test("fetch rejects incomplete gateway evidence without persisting source or receipt", async () => {
    const repository = open();
    const gateway = { execute: async () => ({ evidence: { finalUrl: "https://example.com/docs", status: 200 } }) } as any;
    const options = { repository, principal, researchGateway: gateway, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "invalid-fetch" };
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "invalid-fetch-task", question: "fetch docs", searchScope: ["official docs"] }), options);
    const response = await handleResearchProfessorHttp(req("POST", "/research/tasks/invalid-fetch-task/fetch", { url: "https://example.com/docs" }), options);
    expect(response?.status).toBe(400);
    expect(await response!.json()).toMatchObject({ code: "RESEARCH_FETCH_RESULT_INVALID" });
    expect((await repository.list("research_sources", "task_id=?", ["invalid-fetch-task"]))).toHaveLength(0);
    expect((await repository.list("research_fetch_receipts", "task_id=?", ["invalid-fetch-task"]))).toHaveLength(0);
  });
  test("browser actions are exposed to Research Professor with task-owned session fencing", async () => {
    const repository = open();
    const calls: string[] = [];
    const gateway = {
      execute: async (operation: string, args: Record<string, unknown>) => {
        calls.push(operation);
        if (operation === "research.browser.open") return { id: "session-1", url: String(args.url), title: "Docs", text: "content" };
        if (operation === "research.browser.observe") return { id: "session-1", url: "https://example.com", title: "Docs", text: "observed" };
        if (operation === "research.browser.step") return { id: "session-1", url: "https://example.com/next", title: "Next", text: "stepped" };
        return { id: "session-1", closed: true };
      },
    } as any;
    const options = { repository, principal, researchGateway: gateway, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "browser" };
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "browser-task", question: "inspect docs", searchScope: ["official docs"] }), options);
    const opened = await handleResearchProfessorHttp(req("POST", "/research/tasks/browser-task/browser/open", { url: "https://example.com" }), options);
    expect(opened?.status).toBe(201);
    const observed = await handleResearchProfessorHttp(req("POST", "/research/tasks/browser-task/browser/observe", { sessionId: "session-1" }), options);
    expect(observed?.status).toBe(200);
    const stepped = await handleResearchProfessorHttp(req("POST", "/research/tasks/browser-task/browser/step", { sessionId: "session-1", action: { type: "click", selector: "#next" } }), options);
    expect(stepped?.status).toBe(200);
    const closed = await handleResearchProfessorHttp(req("POST", "/research/tasks/browser-task/browser/close", { sessionId: "session-1" }), options);
    expect(closed?.status).toBe(200);
    const denied = await handleResearchProfessorHttp(req("POST", "/research/tasks/browser-task/browser/observe", { sessionId: "other-session" }), options);
    expect(denied?.status).toBe(403);
    expect(calls).toEqual(["research.browser.open", "research.browser.observe", "research.browser.step", "research.browser.close"]);
    expect((await repository.list("research_browser_receipts", "task_id=?", ["browser-task"])).length).toBe(4);
  });
  test("browser sessions cannot cross research task boundaries and receipts are queryable", async () => {
    const repository = open();
    const gateway = {
      execute: async (operation: string, args: Record<string, unknown>) => operation === "research.browser.open"
        ? { id: "owned-session", url: String(args.url), title: "Docs" }
        : { id: "owned-session", observed: true },
    } as any;
    const options = { repository, principal, researchGateway: gateway, now: () => "2027-01-01T00:00:00.000Z", uuid: () => "cross-task" };
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "owner-task", question: "owner", searchScope: ["docs"] }), options);
    await handleResearchProfessorHttp(req("POST", "/research/tasks", { id: "other-task", question: "other", searchScope: ["docs"] }), options);
    const opened = await handleResearchProfessorHttp(req("POST", "/research/tasks/owner-task/browser/open", { url: "https://example.com" }), options);
    expect(opened?.status).toBe(201);
    const denied = await handleResearchProfessorHttp(req("POST", "/research/tasks/other-task/browser/observe", { sessionId: "owned-session" }), options);
    expect(denied?.status).toBe(403);
    expect(await denied!.json()).toMatchObject({ code: "RESEARCH_BROWSER_SESSION_NOT_OWNED" });
    const list = await handleResearchProfessorHttp(req("GET", "/research/tasks/owner-task/browser"), options);
    expect(list?.status).toBe(200);
    expect((await list!.json() as { receipts: unknown[] }).receipts).toHaveLength(1);
  });
});

test("project research binds original delegation, evidence, report and current factory dependency across both prefixes", async () => {
  const { handleFactorySystemsProfessorHttp } = await import("../src/factory-systems-professor-http");
  const { AsyncProviderStateDatabase } = await import("../src/state-database");
  const { BunSqliteStateProvider } = await import("../src/storage-bun-sql");
  const { professorDevelopmentSchema } = await import("../src/professor-development-store");
  for (const prefix of ["/api/v1", "/api/async"] as const) {
    const asyncDb = prefix === "/api/async" ? AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })) : undefined;
    if (asyncDb) await asyncDb.exec(professorDevelopmentSchema);
    const repository = asyncDb ? professorDevelopmentRepository(asyncDb) : open();
    const projectId = "research-video";
    const investigator = { role: "professor", professorId: "professor.research", scoped: true, projects: new Set([projectId]) };
    const post = async (path: string, input: object, actor: Parameters<typeof handleResearchProfessorHttp>[1]["principal"], status = 201) => {
      const request = new Request("http://localhost" + prefix + path, {
        method: "POST", body: JSON.stringify(input), headers: { "content-type": "application/json" },
      });
      const response = path.startsWith("/research/") ? await handleResearchProfessorHttp(request, { repository, principal: actor })
        : await handleFactorySystemsProfessorHttp(request, prefix + path, actor!, repository,
          (body, status = 200) => Response.json(body, { status }), prefix);
      const result = await response?.json();
      if (response?.status !== status) throw new Error(path + " returned " + response?.status + " " + JSON.stringify(result));
      return result;
    };
    try {
      const question = "Which video container should be tested?";
      const create = { id: "video", projectId, question, searchScope: ["original docs"], requestId: "video-1", delegationId: "forged" };
      await post("/research/tasks", { ...create, id: "foreign", runId: "unknown", parentDelegationId: "spoof" }, investigator, 403);
      const direct = await post("/research/tasks", { ...create, id: "direct", direct: true }, principal);
      expect(direct.task.delegationId).toBeUndefined();
      expect(direct.task.researchProfessorId).toBe(principal.principalId);
      const { task, delegation } = await post("/research/tasks", create, principal);
      expect(task.delegationId).toBe(delegation.delegationId);
      expect(task.delegationId).not.toBe("forged");
      const record = (await repository.get("delegations", task.delegationId))!.payload;
      expect(record).toMatchObject({ projectId, senderPrincipalId: principal.principalId, recipientPrincipalId: investigator.professorId });
      expect((await repository.get("delegation_bodies", String(record.requestRef)))!.payload.body).toBe(question);
      expect((await post("/research/tasks", create, principal, 200)).task.delegationId).toBe(task.delegationId);
      expect((await post("/research/delegations", { taskId: task.id }, principal, 200)).delegation.delegationId).toBe(task.delegationId);
      await post("/research/tasks/video/transition", { status: "completed" }, principal, 409);
      await post("/research/delegations/" + task.delegationId + "/complete", { resultDigest: "forged" }, principal, 409);
      await post("/research/tasks/video/report", { id: "forged" }, principal, 403);
      await post("/research/tasks/video/report", { id: "missing" }, investigator, 400);
      await post("/research/tasks/video/sources", { sourceId: "source", url: "https://example.org/video" }, { ...investigator, projects: new Set(["other"]) }, 403);
      expect(await repository.list("delegation_replies")).toHaveLength(0);
      await post("/research/tasks/video/sources", { sourceId: "source", url: "https://example.org/video" }, investigator);
      await post("/research/tasks/video/evidence", { sourceId: "source", evidenceId: "evidence", summary: "Video encoding", claims: ["Video support"] }, investigator);
      const originalBody = "Test the selected container in an isolated sandbox.";
      const completed = await post("/research/tasks/video/report", { id: "report", feasibility: "feasible", originalBody, internalExperimentProposals: ["Compare throughput"] }, investigator);
      const { replyId } = completed.report;
      expect(replyId).toBeTruthy();
      expect(completed.task.replyId).toBe(replyId);
      expect(completed.receipt.delegationId).toBe(task.delegationId);
      expect((await repository.get("delegation_replies", replyId))!.payload).toMatchObject({ delegationId: task.delegationId, artifactRefs: ["report"] });
      expect((await repository.list("delegation_bodies")).some(row => row.payload.body === originalBody)).toBe(true);
      expect((await repository.list("delegation_evidence_refs")).map(row => row.payload.kind).sort()).toEqual(["research_evidence", "research_report", "research_source"]);
      expect((await post("/research/delegations/" + task.delegationId + "/complete", {}, principal, 200)).delegation.replyId).toBe(replyId);
      const factory = { role: "professor", professorId: "professor.factory_systems" };
      const route = "/development/projects/" + projectId + "/factory/sandboxes";
      const sandbox = await post(route, { id: "sandbox", researchReportId: "report" }, factory);
      const links = await repository.list("delegation_relations", "delegation_id=?", [sandbox.payload.delegationId]);
      expect(links[0]!.payload).toMatchObject({ relation: "research_basis", upstreamDelegationId: task.delegationId, replyId, artifactId: "report" });
      await post("/research/tasks/video/transition", { status: "stale" }, investigator, 200);
      await post(route, { id: "stale", researchReportId: "report" }, factory, 400);
      expect(await repository.get("factory_sandboxes", "stale")).toBeFalsy();
      const revised = await post("/research/tasks/video/report", { id: "report-v2", feasibility: "partially_feasible", originalBody: "Retest latency." }, investigator);
      expect(revised.report.replyId).not.toBe(replyId);
      expect((await repository.get("delegation_replies", revised.report.replyId))!.payload.supersedesReplyId).toBe(replyId);
      expect((await repository.get("delegations", sandbox.payload.delegationId))!.payload.dependencyStale).toBe(true);
      expect((await repository.get("research_reports", "report"))!.payload.replyId).toBe(replyId);
      await post(route, { id: "superseded", researchReportId: "report" }, factory, 400);
      const newSandbox = await post(route, { id: "v2", researchReportId: "report-v2" }, factory);
      expect((await repository.get("delegations", newSandbox.payload.delegationId))!.payload.dependencyStale).toBeFalsy();
    } finally { await repository.stateDatabase().close(); }
  }
});
