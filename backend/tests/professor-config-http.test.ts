import { describe, expect, test } from "bun:test";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { ProfessorDevelopmentRepository } from "../src/professor-development-store";
import { professorDelegationToolIds } from "../src/professor-catalog";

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
  for (const prefix of ["/api/v1", "/api/async"] as const) {
    test(`${prefix} provisions a project Professor mailbox and keeps disabled tools unavailable`, async () => {
      const db = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:").db
        : (await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })))).db;
      const store = new ProfessorDevelopmentRepository(db);
      const principal = { role: "foreman", principalId: "foreman", scoped: true, projects: new Set(["a"]) };
      const agent = { ...principal, principalId: "analyst", professorId: "analyst", role: "professor" };
      const call = (method: string, path: string, body?: unknown, who = principal) => handleProfessorDevelopmentHttp(
        new Request(`http://localhost${prefix}/professors${path}`, { method, body: JSON.stringify(body) }),
        `${prefix}/professors${path.split("?")[0]}`, who, store, respond, prefix,
      );
      const input = { id: "analyst", kind: "custom", scope: "project", projectId: "a", status: "active",
        grant: { capabilities: ["production.read"], projectIds: "*" }, toolBindings: ["code.edit"] };
      expect((await call("POST", "", { ...input, projectId: "b" }))?.status).toBe(403);
      expect((await call("POST", "", input, agent))?.status).toBe(403);
      expect((await call("POST", "", input))?.status).toBe(201);
      const grants = await store.list("professor_grants", "professor_id=?", [input.id]);
      expect(grants).toHaveLength(1);
      expect(grants[0].payload).toMatchObject({ professorId: "analyst", projectIds: ["a"], capabilities: ["professor.message", "project.read"], productionRead: false, productionWrite: false });
      const catalog = async () => (await json((await call("GET", "/analyst/tools/catalog?projectId=a", undefined, agent))!)).entries;
      const entries = await catalog();
      expect(entries.map((entry: {toolId: string}) => entry.toolId)).toEqual([...professorDelegationToolIds].sort());
      const route = "/analyst/tools/delegation.reply";
      expect((await call("PATCH", route, { expectedRevision: 1, permission: "execute" }))?.status).toBe(409);
      expect((await call("PATCH", route, { expectedRevision: 1, enabled: false }))?.status).toBe(200);
      expect((await call("PATCH", route, { expectedRevision: 2, enabled: true }, agent))?.status).toBe(403);
      expect((await call("PATCH", "/analyst", { effort: "high" }))?.status).toBe(200);
      expect((await catalog()).some((entry: {toolId: string}) => entry.toolId === "delegation.reply")).toBe(false);
      const audit = await store.list("professor_audit_events", "action=?", ["professor.tool_binding.update"]);
      expect(audit[0].payload.target).toBe("analyst:delegation.reply");
      await db.exec("CREATE TRIGGER fail_mailbox BEFORE INSERT ON professor_tool_bindings WHEN NEW.professor_id='fail' AND NEW.tool_id='delegation.lineage' BEGIN SELECT RAISE(ABORT, 'mailbox fault'); END");
      expect((await call("POST", "", { ...input, id: "fail" }))?.status).toBe(400);
      expect(await store.get("professor_agents", "fail")).toBeUndefined();
      expect(await store.list("professor_tool_bindings", "professor_id=?", ["fail"])).toHaveLength(0);
      expect(await store.list("professor_grants", "professor_id=?", ["fail"])).toHaveLength(0);
    });
  }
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
