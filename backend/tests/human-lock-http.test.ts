import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { handleHumanLockHttp } from "../src/human-lock-http";

const request = (method: string, path: string, body?: unknown) => new Request("http://localhost/api/v1" + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const human = { role: "user", principalId: "user:1", principalKind: "human" };
const professor = { role: "professor", principalId: "professor.qa", principalKind: "agent" };

describe("human lock HTTP", () => {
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
});
