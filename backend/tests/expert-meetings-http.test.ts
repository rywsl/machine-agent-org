import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { createHumanLock } from "../src/human-lock";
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
    saveForemanSchedulingSnapshot: (e: Entity) => save("foreman_scheduling_snapshots", e),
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

test("locked expert votes are advisory review records with durable comments and cannot promote a task", async () => {
  for (const vote of ["approve", "reject"]) {
    const db = new SqliteStore(":memory:", ":memory:");
    const store = db.professorDevelopment;
    await store.saveProfessorAgent(professor("professor-a"));
    await store.saveWorkItem({ ...workItem, payload: { ...workItem.payload, status: "suspend", revision: 1 } });
    const lock = createHumanLock({ projectId: "project-1", selectorType: "item_type", selector: { itemType: "task" },
      reason: "human review", createdBy: { principalId: "human-1", principalKind: "human" } });
    await store.saveHumanLock({ id: lock.lockId, payload: lock, status: "active" });
    const actor = { role: "professor", professorId: "professor-a", scoped: true, projects: new Set(["project-1"]) };
    const base = "/api/v1/expert-meetings";
    expect((await call(store, base, "POST", { id: "meeting", workItemId: workItem.id, topic: "review" }, actor))?.status).toBe(201);
    for (const action of ["start", "deliberate", "request-decision"]) {
      expect((await call(store, base + "/meeting/" + action, "POST", {}, actor))?.status).toBe(200);
    }
    const path = base + "/meeting/" + vote;
    const body = { rationale: "advisory evidence", humanApproved: true, evidenceRefs: ["report"] };
    const [pending] = await store.list("delegations");
    expect(pending?.payload).toMatchObject({ workItemId: "work-1", status: "in_progress", recipientPrincipalId: "meeting" });
    const foreign = { ...actor, projects: new Set(["other"]) };
    expect((await call(store, base + "/meeting", "GET", undefined, foreign))?.status).toBe(403);
    expect((await call(store, base, "POST", { id: "meeting", topic: "replace" }, foreign))?.status).toBe(403);
    expect(await json((await call(store, base, "GET", undefined, foreign))!)).toEqual([]);
    const invalid = await call(store, path, "POST", { ...body, actionRequestId: "forged" }, actor);
    expect(invalid?.status).toBe(409);
    expect(await store.list("delegation_replies")).toHaveLength(0);
    expect((await store.get("expert_meetings", "meeting"))?.status).toBe("decision_pending");
    const first = await json((await call(store, path, "POST", body, actor))!);
    expect(first).toMatchObject({ advisory: true, receipt: { payload: { advisory: true, workItemRevision: 1, outcome: vote } } });
    expect(first.review.advisoryDecision).toBe(vote === "approve" ? "accepted" : "rejected");
    expect(first.review.decision).toBe(vote === "approve" ? "human_approval_pending" : "rejected");
    expect(first.review.recommendationCommentIds).toEqual([first.comment.commentId]);
    expect((await json((await call(store, path, "POST", body, actor))!)).receipt.id).toBe(first.receipt.id);
    const [reply] = await store.list("delegation_replies");
    expect(first.receipt.payload).toMatchObject({ delegationId: pending!.id, delegationReplyId: reply!.id });
    expect((await store.get("delegation_bodies", String(reply!.payload.originalBodyRef)))?.payload.body).toBe(body.rationale);
    expect(await store.list("delegation_replies")).toHaveLength(1);
    expect(await store.list("delegation_evidence_refs")).toHaveLength(1);
    expect((await store.get("development_work_items", workItem.id))?.status).toBe("suspend");
    for (const table of ["review_records", "review_comments", "review_comment_revisions", "review_receipts", "expert_meeting_decision_receipts"]) {
      expect(await store.list(table)).toHaveLength(1);
    }
    expect(await store.list("review_rework_tasks")).toHaveLength(vote === "approve" ? 0 : 1);
    if (vote === "reject") {
      const [rework] = await store.list("review_rework_tasks");
      const relations = await store.list("delegation_relations", "delegation_id=?", [rework!.payload.delegationId]);
      expect(relations.some(row => row.payload.upstreamDelegationId === pending!.id && row.payload.replyId === reply!.id)).toBe(true);
    }
    expect(await store.list("development_work_item_claims")).toHaveLength(0);
    expect(await store.list("human_lock_receipts")).toHaveLength(0);
    db.db.close();
  }
});
