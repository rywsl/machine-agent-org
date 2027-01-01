import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { createDevelopmentWorkItem } from "../src/development-work-items";
import { createReviewCycle } from "../src/unified-review";

const request = (method: string, path: string, body?: unknown) => new Request("http://localhost/api/v1" + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const human = { role: "user", principalId: "user:1", principalKind: "human" };
const professor = { role: "professor", principalId: "professor.qa", principalKind: "agent" };
const saveWorkItem = async (repository: any, item: ReturnType<typeof createDevelopmentWorkItem>) => repository.saveWorkItem({
  id: item.id, payload: item, status: item.status, revision: item.revision, createdAt: item.createdAt, updatedAt: item.updatedAt,
});

describe("human lock HTTP", () => {
  test("sync and async prefixes preserve human lock creation and final decision semantics", async () => {
    const invoke = async (prefix: "/api/v1" | "/api/async") => {
      const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
      const createPath = "/human-locks";
      const create = await handleHumanLockHttp(request("POST", createPath, {
        projectId: "project-parity", selectorType: "subject", subjectType: "task", subjectId: `${prefix}:task`,
        selector: { subjectType: "task", subjectId: `${prefix}:task` }, reason: "parity lock", requestId: `${prefix}:create`,
      }), `${prefix}${createPath}`, human, repository, response, prefix);
      const lock = (await create!.json() as any).lock;
      const decidePath = `/human-locks/${lock.lockId}/decide`;
      const decided = await handleHumanLockHttp(request("POST", decidePath, {
        decision: "human_approved", subjectId: `${prefix}:task`, subjectRevision: 1, reason: "parity approval", requestId: `${prefix}:decide`,
      }), `${prefix}${decidePath}`, human, repository, response, prefix);
      return { createStatus: create?.status, decideStatus: decided?.status, body: await decided!.json(), repository };
    };
    const sync = await invoke("/api/v1");
    const asyncResult = await invoke("/api/async");
    expect(sync.createStatus).toBe(201);
    expect(asyncResult.createStatus).toBe(201);
    expect(sync.decideStatus).toBe(201);
    expect(asyncResult.decideStatus).toBe(201);
    expect(sync.body.decision).toBe("human_approved");
    expect(asyncResult.body.decision).toBe("human_approved");
    expect((await sync.repository.list("human_lock_receipts"))).toHaveLength(1);
    expect((await asyncResult.repository.list("human_lock_receipts"))).toHaveLength(1);
  });

  test("human creates a project item lock and professor cannot final approve", async () => {
    const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
    const create = await handleHumanLockHttp(request("POST", "/human-locks", { projectId: "project-1", selectorType: "project_item_type", selector: { projectId: "project-1", itemType: "user_story" }, reason: "Human review required" }), "/api/v1/human-locks", human, repository, response, "/api/v1");
    expect(create?.status).toBe(201);
    const lock = (await create!.json() as any).lock;
    const deniedPath = "/human-locks/" + lock.lockId + "/decide";
    const denied = await handleHumanLockHttp(request("POST", deniedPath, { decision: "human_approved", subjectId: "story-1", subjectRevision: 1, reason: "approve" }), "/api/v1" + deniedPath, professor, repository, response, "/api/v1");
    expect(denied?.status).toBe(403);
    const approved = await handleHumanLockHttp(request("POST", deniedPath, { decision: "human_approved", subjectId: "story-1", subjectRevision: 1, reason: "approve" }), "/api/v1" + deniedPath, human, repository, response, "/api/v1");
    expect(approved?.status).toBe(201);
    expect((await repository.list("human_lock_receipts")).length).toBe(1);
  });

  test("host human admin can decide while a Foreman cannot impersonate a human Principal", async () => {
    const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
    const admin = { role: "admin", principalId: "platform:admin", principalKind: "human" };
    const foreman = { role: "foreman", principalId: "foreman:1", principalKind: "human" };
    const create = await handleHumanLockHttp(request("POST", "/human-locks", { projectId: "project-admin", selectorType: "subject", subjectType: "task", subjectId: "task-admin", selector: { subjectType: "task", subjectId: "task-admin" }, reason: "admin review" }), "/api/v1/human-locks", admin, repository, response, "/api/v1");
    expect(create?.status).toBe(201);
    const lock = (await create!.json() as any).lock;
    const path = "/human-locks/" + lock.lockId + "/decide";
    const denied = await handleHumanLockHttp(request("POST", path, { decision: "human_approved", subjectId: "task-admin", subjectRevision: 1, reason: "forged human" }), "/api/v1" + path, foreman, repository, response, "/api/v1");
    expect(denied?.status).toBe(403);
    const approved = await handleHumanLockHttp(request("POST", path, { decision: "human_approved", subjectId: "task-admin", subjectRevision: 1, reason: "admin approval" }), "/api/v1" + path, admin, repository, response, "/api/v1");
    expect(approved?.status).toBe(201);
    expect((await approved!.json() as any).receipt.principalKind).toBe("human");
  });

  test("selector resolution inherits parent lock and unlock records receipt", async () => {
    const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
    const create = await handleHumanLockHttp(request("POST", "/human-locks", { projectId: "project-1", selectorType: "subject", subjectType: "user_story", subjectId: "story-1", selector: { subjectType: "user_story", subjectId: "story-1" }, reason: "Parent lock" }), "/api/v1/human-locks", human, repository, response, "/api/v1");
    const lock = (await create!.json() as any).lock;
    const getPath = "/human-locks/" + lock.lockId;
    const context = encodeURIComponent(JSON.stringify({ projectId: "project-1", subjectType: "user_story", subjectId: "story-1" }));
    const resolved = await handleHumanLockHttp(request("GET", getPath + "?resolve=true&context=" + context), "/api/v1" + getPath, human, repository, response, "/api/v1");
    expect(resolved?.status).toBe(200);
    expect((await resolved!.json() as any).resolution.locked).toBe(true);
    const unlockPath = getPath + "/unlock";
    const unlock = await handleHumanLockHttp(request("POST", unlockPath, { reason: "Review complete", subjectId: "story-1", subjectRevision: 2 }), "/api/v1" + unlockPath, human, repository, response, "/api/v1");
    expect(unlock?.status).toBe(200);
    expect((await repository.list("human_lock_receipts")).length).toBe(1);
  });

  test("HTTP resolution rebuilds an Epic ancestor chain from work items and ignores forged ancestors", async () => {
    const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
    const epic = createDevelopmentWorkItem({ id: "epic-1", projectId: "project-1", type: "epic", title: "Epic", createdBy: "user:1", at: "2027-01-01T00:00:00.000Z" });
    const feature = createDevelopmentWorkItem({ id: "feature-1", projectId: "project-1", type: "feature", parentId: epic.id, title: "Feature", createdBy: "user:1", at: "2027-01-01T00:00:00.000Z" });
    const story = createDevelopmentWorkItem({ id: "story-1", projectId: "project-1", type: "user_story", parentId: feature.id, title: "Story", createdBy: "user:1", at: "2027-01-01T00:00:00.000Z" });
    const task = createDevelopmentWorkItem({ id: "task-1", projectId: "project-1", type: "task", parentId: story.id, title: "Task", createdBy: "user:1", at: "2027-01-01T00:00:00.000Z" });
    for (const item of [epic, feature, story, task]) await saveWorkItem(repository, item);
    const create = await handleHumanLockHttp(request("POST", "/human-locks", {
      projectId: "project-1", selectorType: "subject", selector: { subjectType: "epic", subjectId: epic.id }, reason: "Epic requires human approval",
    }), "/api/v1/human-locks", human, repository, response, "/api/v1");
    const lock = (await create!.json() as any).lock;
    const path = "/human-locks/" + lock.lockId;
    const forged = encodeURIComponent(JSON.stringify({ projectId: "project-1", subjectType: "task", subjectId: task.id, ancestorContexts: [], ancestorIds: [] }));
    const resolved = await handleHumanLockHttp(request("GET", path + "?resolve=true&context=" + forged), "/api/v1" + path, human, repository, response, "/api/v1");
    expect(resolved?.status).toBe(200);
    const body = await resolved!.json() as any;
    expect(body.resolution.locked).toBe(true);
    expect(body.resolution.inherited).toBe(true);
    expect(body.resolution.lock.lockId).toBe(lock.lockId);
    expect(body.context.ancestorContexts.map((item: any) => item.subjectId)).toEqual(["story-1", "feature-1", "epic-1"]);
  });

  test("HTTP decision resolves inherited lock and blocks automatic accepted bypass", async () => {
    const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
    const epic = createDevelopmentWorkItem({ id: "epic-2", projectId: "project-1", type: "epic", title: "Epic", createdBy: "user:1", at: "2027-01-01T00:00:00.000Z" });
    const story = createDevelopmentWorkItem({ id: "story-2", projectId: "project-1", type: "user_story", parentId: epic.id, title: "Story", createdBy: "user:1", at: "2027-01-01T00:00:00.000Z" });
    const task = createDevelopmentWorkItem({ id: "task-2", projectId: "project-1", type: "task", parentId: story.id, title: "Task", createdBy: "user:1", at: "2027-01-01T00:00:00.000Z" });
    for (const item of [epic, story, task]) await saveWorkItem(repository, item);
    const create = await handleHumanLockHttp(request("POST", "/human-locks", {
      projectId: "project-1", selectorType: "subject", selector: { subjectType: "epic", subjectId: epic.id }, reason: "Epic review",
    }), "/api/v1/human-locks", human, repository, response, "/api/v1");
    const lock = (await create!.json() as any).lock;
    const path = "/human-locks/" + lock.lockId + "/decide";
    const bypass = await handleHumanLockHttp(request("POST", path, { decision: "accepted", subjectId: task.id, subjectRevision: 1, reason: "automatic" }), "/api/v1" + path, human, repository, response, "/api/v1");
    expect(bypass?.status).toBe(400);
    const approved = await handleHumanLockHttp(request("POST", path, { decision: "human_approved", subjectId: task.id, subjectRevision: 1, reason: "Reviewed" }), "/api/v1" + path, human, repository, response, "/api/v1");
    expect(approved?.status).toBe(201);
    expect((await approved!.json() as any).receipt.lockId).toBe(lock.lockId);
  });

  test("human QA and expert actions create durable requests and advance the review cycle", async () => {
    const repository = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
    const cycle = createReviewCycle({
      reviewCycleId: "cycle:human-actions", subjectType: "task", subjectId: "task-actions", projectId: "project-actions", subjectRevision: 3,
      publisher: { principalId: "professor.backend_developer", principalKind: "professor" },
      criteriaDigest: "criteria:human-actions", reviewerForkDigest: "fork:qa-actions", createdAt: "2027-01-01T00:00:00.000Z",
    });
    await repository.saveReviewCycle({ id: cycle.reviewCycleId, payload: cycle, status: cycle.status, revision: 1, createdAt: cycle.createdAt, updatedAt: cycle.updatedAt });
    const create = await handleHumanLockHttp(request("POST", "/human-locks", { projectId: "project-actions", selectorType: "subject", subjectType: "task", subjectId: "task-actions", selector: { subjectType: "task", subjectId: "task-actions" }, reason: "human gate" }), "/api/v1/human-locks", human, repository, response, "/api/v1");
    const lock = (await create!.json() as any).lock;
    const path = "/human-locks/" + lock.lockId + "/decide";
    const qa = await handleHumanLockHttp(request("POST", path, { decision: "qa_review_requested", subjectId: "task-actions", subjectRevision: 3, reviewCycleId: cycle.reviewCycleId, reason: "independent QA" }), "/api/v1" + path, human, repository, response, "/api/v1");
    expect(qa?.status).toBe(201);
    const qaBody = await qa!.json() as any;
    expect(qaBody.actionRequest.targetId).toBe("professor.qa_verification");
    expect(qaBody.actionRequest.status).toBe("pending");
    expect((await repository.get("review_cycles", cycle.reviewCycleId))?.payload.status).toBe("qa_review_requested");
    const repeat = await handleHumanLockHttp(request("POST", path, { decision: "qa_review_requested", subjectId: "task-actions", subjectRevision: 3, reviewCycleId: cycle.reviewCycleId, reason: "independent QA" }), "/api/v1" + path, human, repository, response, "/api/v1");
    expect(repeat?.status).toBe(200);
    expect((await repository.list("human_lock_action_requests"))).toHaveLength(1);
    const expert = await handleHumanLockHttp(request("POST", path, { decision: "expert_modify_requested", subjectId: "task-actions", subjectRevision: 3, reviewCycleId: cycle.reviewCycleId, expertGroupId: "professor-group.architecture", reason: "expert patch" }), "/api/v1" + path, human, repository, response, "/api/v1");
    expect(expert?.status).toBe(201);
    expect((await expert!.json() as any).actionRequest.targetId).toBe("professor-group.architecture");
    expect((await repository.list("human_lock_action_requests"))).toHaveLength(2);
  });
});
