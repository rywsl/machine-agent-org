import { describe, expect, test } from "bun:test";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";

type Entity = any;
function repo() {
  const rows = new Map<string, Entity>();
  const save = async (table: string, entity: Entity) => { rows.set(`${table}:${entity.id}`, { ...entity, table }); return entity; };
  const list = async (table: string, _where?: string, params: unknown[] = []) => {
    const result = [...rows.values()].filter(item => item.table === table);
    if (table === "professor_tool_bindings" && params[0]) return result.filter(item => String(item.payload.professorId) === String(params[0]));
    return result;
  };
  return {
    async save(table: string, entity: Entity) { return save(table, entity); },
    async saveProfessorAgent(entity: Entity) { return save("professor_agents", entity); },
    async saveProfessorToolBinding(entity: Entity) { return save("professor_tool_bindings", entity); },
    async saveProfessorAuditEvent(entity: Entity) { return save("professor_audit_events", entity); },
    async saveProfessorPromptRevision(entity: Entity) { return save("professor_prompt_revisions", entity); },
    async get(table: string, id: string) { return rows.get(`${table}:${id}`); },
    list,
  } as any;
}
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const json = async (response: Response) => JSON.parse(await response.text());

describe("Professor configuration HTTP", () => {
  test("requires kind for new Professor and accepts legacy role only for existing data", async () => {
    const store = repo();
    const missing = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors", { method: "POST", body: JSON.stringify({ id: "p-new", name: "New" }) }), "/api/v1/professors", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(missing?.status).toBe(400);
    const created = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors", { method: "POST", body: JSON.stringify({ id: "p-new", name: "New", kind: "backend" }) }), "/api/v1/professors", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(created?.status).toBe(201);
    expect((await json(created!)).payload.kind).toBe("backend");
    const audit = await store.list("professor_audit_events");
    expect(audit).toHaveLength(1);
    await store.saveProfessorAgent({ id: "legacy", status: "active", revision: 1, payload: { id: "legacy", name: "Legacy", role: "developer", kind: "developer", scope: "platform", status: "active", groupIds: [], defaultPromptRevision: "p", defaultSkillPackRevision: "s", effort: "high", subagentsEnabled: true, permissionTemplate: "professor.standard", createdBy: "seed", createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" }, createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" });
    const updated = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/legacy", { method: "PATCH", body: JSON.stringify({ effort: "max" }) }), "/api/v1/professors/legacy", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(updated?.status).toBe(200);
    expect((await json(updated!)).payload.kind).toBe("developer");
  });

  test("supports pause and revision-fenced tool binding updates", async () => {
    const store = repo();
    await store.saveProfessorAgent({ id: "p1", status: "active", revision: 1, payload: { id: "p1", name: "Backend", kind: "backend", scope: "platform", status: "active", groupIds: [], defaultPromptRevision: "p", defaultSkillPackRevision: "s", effort: "high", subagentsEnabled: true, permissionTemplate: "professor.standard", createdBy: "seed", createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" }, createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" });
    const paused = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p1/pause", { method: "POST", body: "{}" }), "/api/v1/professors/p1/pause", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(paused?.status).toBe(200);
    expect((await json(paused!)).payload.status).toBe("paused");
    const created = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p1/tools/code.read", { method: "PUT", body: JSON.stringify({}) }), "/api/v1/professors/p1/tools/code.read", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(created?.status).toBe(201);
    const updated = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p1/tools/code.read", { method: "PATCH", body: JSON.stringify({ enabled: false, expectedRevision: 1 }) }), "/api/v1/professors/p1/tools/code.read", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(updated?.status).toBe(200);
    expect((await json(updated!)).payload.enabled).toBe(false);
    const productionWrite = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p1/tools/production.read", { method: "PUT", body: JSON.stringify({ permission: "write" }) }), "/api/v1/professors/p1/tools/production.read", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(productionWrite?.status).toBe(409);
  });

  test("recomputes prompt digest and records prompt lineage instead of trusting caller metadata", async () => {
    const store = repo();
    await store.saveProfessorAgent({ id: "p-prompt", status: "active", revision: 1, payload: { id: "p-prompt", name: "Prompt", kind: "backend", scope: "platform", status: "active", groupIds: [], defaultPromptRevision: "prompt:p-prompt:1", defaultSkillPackRevision: "s", effort: "high", subagentsEnabled: true, permissionTemplate: "professor.standard", createdBy: "seed", createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" }, createdAt: "2027-01-01T00:00:00Z", updatedAt: "2027-01-01T00:00:00Z" });
    const response = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/professors/p-prompt/prompts/main", {
      method: "PUT",
      body: JSON.stringify({ body: "Follow the repository contract.", digest: "sha256:caller-forged", version: "3.2.1", expectedRevision: 0 }),
    }), "/api/v1/professors/p-prompt/prompts/main", { role: "admin", principalId: "human-1" }, store, respond, "/api/v1");
    expect(response?.status).toBe(201);
    const payload = (await json(response!)).payload;
    expect(payload.digest).toMatch(/^sha256:/);
    expect(payload.digest).not.toBe("sha256:caller-forged");
    expect(payload.version).toBe("3.2.1");
    expect(payload.revision).toBe(1);
    const audit = await store.list("professor_audit_events");
    expect(audit.some((row: any) => row.payload?.promptId === "p-prompt:main" || row.payload?.professorId === "p-prompt")).toBe(true);
  });
});
