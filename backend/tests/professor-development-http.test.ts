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
    async saveWorkItem(entity: E) { return this.save("development_work_items", entity); },
    async saveRepository(entity: E) { return this.save("project_repositories", entity); },
    async saveEnvironment(entity: E) { return this.save("project_environments", entity); },
    async saveActionDefinition(entity: E) { return this.save("mao_action_definitions", entity); },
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

test("Professor cannot write production environment", async () => {
  const result = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/projects/x/environments", { method: "POST", body: JSON.stringify({ kind: "production" }) }), "/api/v1/projects/x/environments", { role: "professor", professorId: "p1" }, repo(), respond, "/api/v1");
  expect(result?.status).toBe(403);
});
