import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";

const json = async (response: Response) => JSON.parse(await response.text());
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("canonical perception HTTP capture and binding routes use host facts and redacted projectors", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const principal = { role: "professor", professorId: "prof-1", scoped: true, projects: new Set(["project-1"]) };
  const host = { capture: async ({ machineId }: { machineId: string }) => ({ projectId: "project-1", machineId, sourceGeneration: "g-1", schemaVersion: "mcu/1", labels: ["submit", "status"], machineRevision: 3, generationRank: 1, payload: { secret: "must-not-project" } }) };
  const call = (path: string, init: RequestInit = {}) => handleProfessorDevelopmentHttp(new Request(`http://localhost${path}`, init), path, principal, store.professorDevelopment, respond, "/api/v1", undefined, { perception: { host } });
  try {
    const captured = await call("/api/v1/development/machines/machine-1/perception-structures/capture", { method: "POST", body: JSON.stringify({ projectId: "attacker", sourceGeneration: "forged" }) });
    expect(captured?.status).toBe(201);
    const captureBody = await json(captured!);
    expect(captureBody.structure.projectId).toBe("project-1");
    expect(JSON.stringify(captureBody)).not.toContain("must-not-project");
    const listed = await call("/api/v1/development/machines/machine-1/perception-structures");
    expect(listed?.status).toBe(200);
    const structure = (await json(listed!))[0];
    expect(structure.labels).toEqual(["status", "submit"]);
    const bound = await call("/api/v1/development/script-versions/version-1/perception-bindings", { method: "POST", body: JSON.stringify({ projectId: "attacker", structureRevisionId: structure.structureRevisionId, entry: "main.ts", requiredLabels: ["submit"] }) });
    expect(bound?.status).toBe(201);
    const bindingBody = await json(bound!);
    expect(bindingBody.binding.projectId).toBe("project-1");
    expect(JSON.stringify(bindingBody)).not.toContain("secret");
    const receipt = await call(`/api/v1/development/receipts/${encodeURIComponent(bindingBody.receiptId)}`);
    expect(receipt?.status).toBe(200);
    expect(JSON.stringify(await json(receipt!))).not.toContain("secret");
    expect((await store.professorDevelopment.list("professor_audit_events", "project_id=?", ["project-1"])).length).toBe(2);
    expect((await store.professorDevelopment.list("professor_development_outbox", "project_id=?", ["project-1"])).length).toBe(2);
  } finally { store.close(); }
});

test("capture enforces host machine revision and project scope before durable write", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const principal = { role: "professor", professorId: "prof-1", scoped: true, projects: new Set(["project-1"]) };
  const host = { capture: async () => ({ projectId: "project-1", machineId: "machine-1", sourceGeneration: "g-1", schemaVersion: "mcu/1", labels: ["status"], machineRevision: 4 }) };
  const call = (path: string, init: RequestInit = {}) => handleProfessorDevelopmentHttp(new Request(`http://localhost${path}`, init), path, principal, store.professorDevelopment, respond, "/api/v1", undefined, { perception: { host } });
  try {
    const response = await call("/api/v1/development/machines/machine-1/perception-structures/capture", { method: "POST", body: JSON.stringify({ expectedMachineRevision: 3 }) });
    expect(response?.status).toBe(409);
    expect(await json(response!)).toMatchObject({ code: "PERCEPTION_REVISION_CONFLICT" });
    const forbidden = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/machines/machine-1/perception-structures/capture", { method: "POST" }), "/api/v1/development/machines/machine-1/perception-structures/capture", { ...principal, projects: new Set(["other"]) }, store.professorDevelopment, respond, "/api/v1", undefined, { perception: { host } });
    expect(forbidden?.status).toBe(409);
    expect(await json(forbidden!)).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    const count = store.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM operator_perception_structures").get();
    expect(Number(count?.n ?? 0)).toBe(0);
  } finally { store.close(); }
});
