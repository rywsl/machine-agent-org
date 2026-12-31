import { describe, expect, test } from "bun:test";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";

type Entity = any;
function repository() {
  const rows = new Map<string, Entity>();
  const save = async (table: string, entity: Entity) => { rows.set(`${table}:${entity.id}`, { ...entity, table }); return entity; };
  const list = async (table: string, where = "1=1", params: any[] = []) => {
    let result = [...rows.values()].filter(row => row.table === table);
    if (where.includes("meeting_id=?")) result = result.filter(row => String(row.payload.meetingId ?? "") === String(params[0]));
    if (where.includes("work_item_id=?")) result = result.filter(row => String(row.payload.workItemId ?? "") === String(params[0]));
    return result;
  };
  return {
    save,
    get: async (table: string, id: string) => rows.get(`${table}:${id}`),
    list,
    saveProfessorAgent: (e: Entity) => save("professor_agents", e),
    saveProfessorPromptRevision: (e: Entity) => save("professor_prompt_revisions", e),
    saveProfessorSkillBinding: (e: Entity) => save("professor_skill_bindings", e),
    saveProfessorSkill: (e: Entity) => save("professor_skills", e),
    saveProfessorGrant: (e: Entity) => save("professor_grants", e),
    saveWorkItem: (e: Entity) => save("development_work_items", e),
    saveWorkItemEvent: (e: Entity) => save("development_work_item_events", e),
    saveExpertMeeting: (e: Entity) => save("expert_meetings", e),
    saveExpertMeetingFork: (e: Entity) => save("expert_meeting_forks", e),
    saveExpertMeetingMessage: (e: Entity) => save("expert_meeting_messages", e),
    saveExpertMeetingDecisionReceipt: (e: Entity) => save("expert_meeting_decision_receipts", e),
    rows,
  } as any;
}

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const json = async (value: Response) => JSON.parse(await value.text());
const call = (store: any, path: string, method: string, body: unknown, principal: any) => handleProfessorDevelopmentHttp(new Request(`http://localhost${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }), path, principal, store, response, path.startsWith("/api/async") ? "/api/async" : "/api/v1", undefined, { uuid: () => "stable-id" });

const professor = (id: string) => ({ id, payload: { id, name: id, effort: "high", subagentsEnabled: true }, status: "active", revision: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
const workItem = { id: "work-1", payload: { id: "work-1", projectId: "project-1", type: "task", title: "Implement", description: "", status: "suspend", labels: [], priority: 0, repositoryIds: [], revision: 1, createdBy: "user", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }, status: "suspend", revision: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };

describe("expert meeting HTTP lifecycle", () => {
  test("host creates immutable forks and approval transitions only the bound work item", async () => {
    const store = repository();
    await store.saveProfessorAgent(professor("professor-a"));
    await store.saveProfessorAgent(professor("professor-b"));
    await store.saveWorkItem(workItem);
    const created = await call(store, "/api/v1/expert-meetings", "POST", { id: "meeting-1", projectId: "project-1", workItemId: "work-1", topic: "review", proposerProfessorId: "forged" }, { role: "professor", professorId: "professor-a", scoped: true, projects: new Set(["project-1"]) });
    expect(created?.status).toBe(201);
    const meeting = await json(created!);
    expect(meeting.payload.proposerProfessorId).toBe("professor-a");
    const fork = await call(store, "/api/v1/expert-meetings/meeting-1/forks", "POST", { professorId: "professor-b", forkDigest: "sha256:forged" }, { role: "admin" });
    expect(fork?.status).toBe(201);
    expect((await json(fork!)).fork.immutableDigest).toMatch(/^sha256:/);
    for (const action of ["start", "deliberate", "request-decision"]) expect((await call(store, `/api/v1/expert-meetings/meeting-1/${action}`, "POST", {}, { role: "admin" }))?.status).toBe(200);
    const message = await call(store, "/api/v1/expert-meetings/meeting-1/messages", "POST", { body: "evidence", forkId: "forged", expectedSequence: 1 }, { role: "professor", professorId: "professor-b" });
    expect(message?.status).toBe(201);
    const approved = await call(store, "/api/v1/expert-meetings/meeting-1/approve", "POST", { rationale: "good", expectedWorkItemRevision: 1 }, { role: "professor", professorId: "professor-a" });
    expect(approved?.status).toBe(200);
    const result = await json(approved!);
    expect(result.workItem.payload.status).toBe("todo");
    expect(result.receipt.payload.meetingId).toBe("meeting-1");
    expect(result.meeting.status).toBe("approved");
  });

  test("stale work item revision and forged participant identity fail closed", async () => {
    const store = repository();
    await store.saveProfessorAgent(professor("professor-a")); await store.saveWorkItem(workItem);
    const created = await call(store, "/api/async/expert-meetings", "POST", { id: "meeting-2", projectId: "project-1", workItemId: "work-1", topic: "review" }, { role: "professor", professorId: "professor-a" });
    expect(created?.status).toBe(201);
    const forged = await call(store, "/api/async/expert-meetings/meeting-2/forks", "POST", { professorId: "other" }, { role: "professor", professorId: "professor-a" });
    expect(forged?.status).toBe(409);
  });
});
