import { describe, expect, test } from "bun:test";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";

type E = any;
function repo() {
  const rows = new Map<string, E>();
  return {
    rows,
    async save(table: string, entity: E) { rows.set(`${table}:${entity.id}`, entity); return entity; },
    async saveProfessorAgent(entity: E) { return this.save("professor_agents", entity); },
    async saveProfessorSkill(entity: E) { return this.save("professor_skills", entity); },
    async saveProfessorSkillReview(entity: E) { return this.save("professor_skill_reviews", entity); },
    async saveWorkItem(entity: E) { return this.save("development_work_items", entity); },
    async saveRepository(entity: E) { return this.save("project_repositories", entity); },
    async saveEnvironment(entity: E) { return this.save("project_environments", entity); },
    async saveActionDefinition(entity: E) { return this.save("mao_action_definitions", entity); },
    async saveArchiveRebindTask(entity: E) { return this.save("professor_archive_rebind_tasks", entity); },
    async saveExpertMeeting(entity: E) { return this.save("expert_meetings", entity); },
    async get(table: string, id: string) { return rows.get(`${table}:${id}`); },
    async list(table: string) { return [...rows.values()].filter((item: E) => item.table === table || rows.has(`${table}:${item.id}`)); },
  } as any;
}
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const parse = async (r: Response) => JSON.parse(await r.text());

describe("Professor development HTTP adapter", () => {
  test("creates and reads a professor", async () => {
    const store = repo();
    const created = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors", { method: "POST", body: JSON.stringify({ id: "p1", role: "developer" }) }), "/api/v1/professors", { role: "admin" }, store, respond, "/api/v1");
    expect(created?.status).toBe(201);
    const read = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p1"), "/api/v1/professors/p1", { role: "admin" }, store, respond, "/api/v1");
    expect(await parse(read!)).toMatchObject({ id: "p1" });
  });
  test("scopes project work items and keeps default suspend", async () => {
    const store = repo();
    const created = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/projects/proj/work-items", { method: "POST", body: JSON.stringify({ id: "w1", type: "task" }) }), "/api/v1/projects/proj/work-items", { role: "professor", professorId: "p1", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/v1");
    expect(created?.status).toBe(201);
    expect(await parse(created!)).toMatchObject({ payload: { status: "suspend" } });
    const denied = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/projects/other/work-items"), "/api/v1/projects/other/work-items", { role: "professor", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/v1");
    expect(denied?.status).toBe(403);
  });
});

// runtime and production guard coverage
import { ProfessorRuntime } from "../src/professor-runtime";
test("starts and controls a Professor run with owner fencing", async () => {
  const store = repo();
  const runtime = { start: async (input: any) => ({ id: "r1", professorId: input.professorId, status: "queued" }), list: async () => [], get: async () => ({ id: "r1", professorId: "p1", status: "queued" }), pause: async () => ({ id: "r1", professorId: "p1", status: "paused" }), resume: async () => ({ id: "r1", professorId: "p1", status: "queued" }), cancel: async () => ({ id: "r1", professorId: "p1", status: "cancelled" }) } as unknown as ProfessorRuntime;
  const created = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p1/runs", { method: "POST", body: JSON.stringify({ promptLayers: [], permissionDigest: "d", effort: "high" }) }), "/api/v1/professors/p1/runs", { role: "professor", professorId: "p1" }, store, respond, "/api/v1", runtime);
  expect(created?.status).toBe(201);
  const denied = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p1/runs", { method: "POST", body: "{}" }), "/api/v1/professors/p1/runs", { role: "professor", professorId: "p2" }, store, respond, "/api/v1", runtime);
  expect(denied?.status).toBe(403);
});

test("Professor request bodies cannot override host-owned identity, scope or capabilities", async () => {
  const store = repo();
  const created = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/projects/proj/work-items", {
    method: "POST",
    body: JSON.stringify({
      id: "w-host-fields",
      projectId: "other-project",
      professorId: "attacker",
      capabilities: ["production.write"],
      productionWrite: true,
      author: "attacker",
      grant: { projectIds: ["*"] },
      type: "task",
    }),
  }), "/api/v1/projects/proj/work-items", {
    role: "professor", professorId: "p1", scoped: true, projects: new Set(["proj"]),
  }, store, respond, "/api/v1");
  expect(created?.status).toBe(201);
  const payload = (await parse(created!)).payload;
  expect(payload.projectId).toBe("proj");
  expect(payload).not.toHaveProperty("professorId");
  expect(payload).not.toHaveProperty("capabilities");
  expect(payload).not.toHaveProperty("productionWrite");
  expect(payload).not.toHaveProperty("author");
  expect(payload).not.toHaveProperty("grant");
});

test("Professor cannot write production environment", async () => {
  const result = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/projects/x/environments", { method: "POST", body: JSON.stringify({ kind: "production" }) }), "/api/v1/projects/x/environments", { role: "professor", professorId: "p1" }, repo(), respond, "/api/v1");
  expect(result?.status).toBe(403);
});

test("archive rebind tasks are project-scoped, revision-fenced, and accept only Vault references", async () => {
  const store = repo();
  await store.saveArchiveRebindTask({
    id: "rebind-1",
    status: "pending",
    revision: 1,
    payload: { id: "rebind-1", projectId: "proj", archivePath: "project_repositories.repo-1.payload.identityId", resourceKind: "credential", state: "pending" },
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  });
  const listed = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/development/projects/proj/rebind-tasks"),
    "/api/v1/development/projects/proj/rebind-tasks",
    { role: "user", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/v1",
  );
  expect(listed?.status).toBe(200);
  expect(await parse(listed!)).toMatchObject([{ id: "rebind-1", status: "pending", kind: "credential" }]);
  const asyncListed = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/async/development/projects/proj/rebind-tasks"),
    "/api/async/development/projects/proj/rebind-tasks",
    { role: "user", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/async",
  );
  expect(asyncListed?.status).toBe(200);
  const missingRef = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/development/projects/proj/rebind-tasks/rebind-1", { method: "POST", body: JSON.stringify({ expectedRevision: 1, state: "completed" }) }),
    "/api/v1/development/projects/proj/rebind-tasks/rebind-1",
    { role: "user", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/v1",
  );
  expect(missingRef?.status).toBe(400);
  expect(await parse(missingRef!)).toMatchObject({ code: "PROFESSOR_REBIND_VAULT_REF_REQUIRED" });
  const rawSecret = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/development/projects/proj/rebind-tasks/rebind-1", { method: "POST", body: JSON.stringify({ expectedRevision: 1, vaultRef: "vault://git/project", value: "raw-secret" }) }),
    "/api/v1/development/projects/proj/rebind-tasks/rebind-1",
    { role: "user", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/v1",
  );
  expect(rawSecret?.status).toBe(400);
  const completed = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/development/projects/proj/rebind-tasks/rebind-1", { method: "POST", body: JSON.stringify({ expectedRevision: 1, vaultRef: "vault://git/project" }) }),
    "/api/v1/development/projects/proj/rebind-tasks/rebind-1",
    { role: "user", principalId: "user-1", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/v1",
  );
  expect(completed?.status).toBe(200);
  expect(await parse(completed!)).toMatchObject({ id: "rebind-1", status: "completed", credentialRef: "vault://git/project", revision: 2 });
  const stale = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/development/projects/proj/rebind-tasks/rebind-1", { method: "POST", body: JSON.stringify({ expectedRevision: 1, vaultRef: "vault://git/other" }) }),
    "/api/v1/development/projects/proj/rebind-tasks/rebind-1",
    { role: "user", scoped: true, projects: new Set(["proj"]) }, store, respond, "/api/v1",
  );
  expect(stale?.status).toBe(409);
  const foreign = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/development/projects/other/rebind-tasks/rebind-1"),
    "/api/v1/development/projects/other/rebind-tasks/rebind-1",
    { role: "user", scoped: true, projects: new Set(["other"]) }, store, respond, "/api/v1",
  );
  expect(foreign?.status).toBe(403);
});

test("skill activation requires an independent durable review receipt", async () => {
  const store = repo();
  const skill = {
    id: "skill-review", name: "Review", scope: "personal", ownerProfessorId: "p1", sourceKind: "professor", status: "trial",
    currentVersion: "1", createdBy: "p1", createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z",
    versions: [{ id: "version-1", skillId: "skill-review", version: "1", contentDigest: "sha256:placeholder", content: "# Review", createdBy: "p1", createdAt: "2027-01-01T00:00:00.000Z" }],
  } as any;
  const { professorSkillContentDigest, professorSkillVersionId } = await import("../src/professor-skills");
  skill.versions[0].contentDigest = professorSkillContentDigest(skill.versions[0].content);
  skill.versions[0].id = professorSkillVersionId(skill.versions[0]);
  await store.saveProfessorSkill({ id: skill.id, status: skill.status, revision: 1, payload: skill, createdAt: skill.createdAt, updatedAt: skill.updatedAt });
  const activate = () => handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professor-skills/skill-review/activate", { method: "POST", body: "{}" }), "/api/v1/professor-skills/skill-review/activate", { role: "foreman", principalId: "foreman-1" }, store, respond, "/api/v1");
  expect((await activate())?.status).toBe(409);
  const review = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professor-skills/skill-review/review", { method: "POST", body: JSON.stringify({ decision: "approved" }) }), "/api/v1/professor-skills/skill-review/review", { role: "foreman", principalId: "reviewer-1" }, store, respond, "/api/v1");
  expect(review?.status).toBe(201);
  expect((await activate())?.status).toBe(200);
  expect((await store.get("professor_skills", "skill-review"))?.payload.status).toBe("active");
});

test("repository OAuth PKCE callback stores only a vault identity", async () => {
  const store = repo();
  await store.saveRepository({ id: "repo-1", payload: {
    id: "repo-1", projectId: "project-1", provider: "github", host: "github.com", owner: "acme", name: "video",
    remoteUrl: "https://github.com/acme/video.git", purpose: "main", defaultBranch: "main", private: true, writeAllowed: true, verificationStatus: "unverified",
  }, status: "unverified", revision: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  const start = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/repositories/repo-1/oauth/start", {
    method: "POST", body: JSON.stringify({}),
  }), "/api/v1/development/repositories/repo-1/oauth/start", { role: "foreman" }, store, respond, "/api/v1", undefined, {
    oauth: { github: { clientId: "client", authorizationUrl: "https://github.com/login/oauth/authorize" }, redirectUri: "https://mao.example/git/oauth/callback" },
    clock: { now: () => new Date("2026-01-01T00:00:00.000Z"), monotonic: () => 0, sleep: async () => {} },
    uuid: () => "flow-1",
  });
  expect(start?.status).toBe(201);
  const flow = await parse(start!);
  const cookie = start!.headers.get("set-cookie")!.match(/mao_git_oauth=([^;]+)/)![1]!;
  const callbackUrl = new URL(`http://localhost/api/v1/git/oauth/${flow.flowId}/callback`);
  callbackUrl.searchParams.set("state", flow.state);
  callbackUrl.searchParams.set("code", "code-1");
  const callback = await handleProfessorDevelopmentHttp(new Request(callbackUrl, { headers: { cookie: `mao_git_oauth=${cookie}` } }), callbackUrl.pathname, { role: "foreman" }, store, respond, "/api/v1", undefined, {
    clock: { now: () => new Date("2026-01-01T00:00:01.000Z"), monotonic: () => 0, sleep: async () => {} },
    uuid: () => "flow-2",
  });
  expect(callback?.status).toBe(200);
  const saved = await store.get("project_repositories", "repo-1");
  expect(saved?.payload.identityId).toBe("vault://git/oauth/flow-1");
  expect(JSON.stringify(saved?.payload)).not.toContain("code-1");
});

test("repository token login never persists the raw token and verify needs a verifier", async () => {
  const store = repo();
  await store.saveRepository({ id: "repo-2", payload: {
    id: "repo-2", projectId: "project-1", provider: "gitlab", host: "gitlab.example", owner: "acme", name: "video",
    remoteUrl: "https://gitlab.example/acme/video.git", purpose: "backend", defaultBranch: "main", private: true, writeAllowed: true, verificationStatus: "unverified",
  }, status: "unverified", revision: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  const denied = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/repositories/repo-2/token", {
    method: "POST", body: JSON.stringify({ token: "glpat-secret", account: "" }),
  }), "/api/v1/development/repositories/repo-2/token", { role: "professor", professorId: "p1" }, store, respond, "/api/v1");
  expect(denied?.status).toBe(403);
  const result = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/repositories/repo-2/token", {
    method: "POST", body: JSON.stringify({ token: "glpat-secret", account: "" }),
  }), "/api/v1/development/repositories/repo-2/token", { role: "foreman" }, store, respond, "/api/v1");
  expect(result?.status).toBe(202);
  const saved = await store.get("project_repositories", "repo-2");
  expect(JSON.stringify(saved?.payload)).not.toContain("glpat-secret");
  const verify = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/repositories/repo-2/verify", { method: "POST" }), "/api/v1/development/repositories/repo-2/verify", { role: "foreman" }, store, respond, "/api/v1");
  expect(verify?.status).toBe(503);
});

