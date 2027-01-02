import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { defaultProfessorToolIds } from "../src/professor-catalog";
import { SqliteStore } from "../src/db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { resolveStoredHumanLock } from "../src/human-lock-context";
import { createDevelopmentWorkItem } from "../src/development-work-items";
import { domainRoutingDecision } from "../src/development-domain-routing";
import type { ProfessorDevelopmentRepository } from "../src/professor-development-store";

const respond = (body: unknown, status = 200) => Response.json(body, { status });
const principal = { role: "professor", professorId: "professor.creative_vision", principalId: "professor.creative_vision", scoped: true, projects: new Set(["creative-project"]) };

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`Creative Vision can draft an Epic to Feature to User Story chain without materializing execution ${prefix}`, async () => {
    const db = prefix === "/api/v1"
      ? new SqliteStore(":memory:", ":memory:")
      : await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repo = db.professorDevelopment;
    const call = (path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(
      new Request(`http://localhost${prefix}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      `${prefix}${path.split("?", 1)[0]}`, principal, repo, respond, prefix,
    );
    try {
      const epic = await call("/learning/ideas", "POST", { id: "idea-epic", projectId: "creative-project", requestId: "epic-1", subjectType: "epic", subjectId: "epic-1", title: "Video world", body: "Draft business vision", status: "draft" });
      expect(epic?.status).toBe(201);
      const feature = await call("/learning/ideas/idea-epic/derive", "POST", { id: "idea-feature", projectId: "creative-project", requestId: "feature-1", subjectType: "feature", subjectId: "feature-1", title: "Visual pipeline", body: "Draft feature" });
      expect(feature?.status).toBe(201);
      const story = await call("/learning/ideas/idea-feature/derive", "POST", { id: "idea-story", projectId: "creative-project", requestId: "story-1", subjectType: "user_story", subjectId: "story-1", title: "As a viewer", body: "Draft user story" });
      expect(story?.status).toBe(201);
      const [epicBody, featureBody, storyBody] = await Promise.all([epic!.json(), feature!.json(), story!.json()]);
      expect(epicBody.idea.status).toBe("draft");
      expect(featureBody.idea.status).toBe("draft");
      expect(featureBody.idea.derivedFromIdeaId).toBe("idea-epic");
      expect(storyBody.idea.status).toBe("draft");
      expect(storyBody.idea.derivedFromIdeaId).toBe("idea-feature");
      expect(storyBody.idea.derivedFromRevision).toBe(1);
      expect(defaultProfessorToolIds("creative_vision")).not.toContain("code.edit");
      expect(defaultProfessorToolIds("creative_vision")).not.toContain("git.push");
      expect(defaultProfessorToolIds("creative_vision")).not.toContain("mao.action.execute");
    } finally {
      await db.close();
    }
  });
}

test("creative domain routing distinguishes technical, mixed and unknown work", () => {
  const base = { id: "work", projectId: "creative-project", type: "task" as const, title: "Task", description: "", status: "suspend" as const, labels: [], priority: 0, repositoryIds: [], revision: 1, createdBy: "human", createdAt: "2027-01-02T00:00:00.000Z", updatedAt: "2027-01-02T00:00:00.000Z" };
  expect(domainRoutingDecision({ ...base, domainType: "technical" }).automaticClaim).toBe(false);
  expect(domainRoutingDecision({ ...base, domainType: "mixed" })).toMatchObject({ automaticClaim: true, businessOnly: true });
  expect(domainRoutingDecision({ ...base, domainType: "unknown" }).reason).toBe("needs_clarification");
});

test("Human Lock is a human Principal boundary for a Creative Vision story", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment;
  const human = { role: "user", principalId: "human-1", principalKind: "human", scoped: true, projects: new Set(["creative-project"]) };
  const createRequest = new Request("http://localhost/api/v1/human-locks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "creative-project", selectorType: "subject", subjectType: "user_story", subjectId: "story-1", selector: { subjectType: "user_story", subjectId: "story-1" }, reason: "Human must approve creative materialization" }) });
  const created = await handleHumanLockHttp(createRequest, "/api/v1/human-locks", human, repo, respond, "/api/v1");
  expect(created?.status).toBe(201);
  const lock = await created!.json();
  const resolution = await resolveStoredHumanLock(repo, { projectId: "creative-project", subjectType: "user_story", subjectId: "story-1", subjectRevision: 1 });
  expect(resolution.locked).toBe(true);
  expect(resolution.approved).toBe(false);
  const professorDecision = await handleHumanLockHttp(new Request(`http://localhost/api/v1/human-locks/${lock.lock.lockId}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "creative-project", subjectType: "user_story", subjectId: "story-1", subjectRevision: 1, decision: "human_approved", reason: "forged" }) }), `/api/v1/human-locks/${lock.lock.lockId}/decide`, principal, repo, respond, "/api/v1");
  expect(professorDecision?.status).toBe(403);
  store.db.close();
});

test("Creative Vision fixture work item remains a draft until a human-controlled transition", () => {
  const item = createDevelopmentWorkItem({ id: "story-1", projectId: "creative-project", type: "user_story", title: "Draft story", description: "", createdBy: "professor.creative_vision", at: "2027-01-02T00:00:00.000Z", domainType: "creative" });
  expect(item.status).toBe("suspend");
  expect(item.domainType).toBe("creative");
});
