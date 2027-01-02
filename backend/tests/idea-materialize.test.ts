import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { handleHumanLockHttp } from "../src/human-lock-http";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`idea materialize creates draft business work items with source lineage ${prefix}`, async () => {
    const db = new SqliteStore(":memory:", ":memory:");
    const repo = db.professorDevelopment;
    const human = { role: "user", principalId: "human-1", principalKind: "human", scoped: true, projects: new Set(["p"]) };
    const call = (path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(
      new Request(`http://localhost${prefix}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      `${prefix}${path.split("?", 1)[0]}`, human, repo, response, prefix,
    );
    try {
      const created = await call("/learning/ideas", "POST", { id: "idea-materialize", projectId: "p", requestId: "idea-1", subjectType: "epic", subjectId: "epic-1", title: "Video pipeline", body: "Business goal", domainType: "business", status: "proposed", sourceRunId: "run-1" });
      expect(created?.status).toBe(201);
      const materialized = await call("/learning/ideas/idea-materialize/materialize", "POST", { projectId: "p", requestId: "mat-1", items: [
        { type: "epic", title: "Video pipeline" },
        { type: "feature", title: "Transcoding", parentIndex: 0 },
        { type: "user_story", title: "As a viewer", parentIndex: 1 },
      ] });
      expect(materialized?.status).toBe(201);
      const body = await materialized!.json();
      expect(body.workItems).toHaveLength(3);
      expect(body.workItems[2].payload.parentId).toBe(body.workItems[1].id);
      expect(body.workItems[0].payload.sourceIdeaId).toBe("idea-materialize");
      expect(body.workItems[0].payload.sourceRunId).toBe("run-1");
      expect(body.workItems[0].payload.status).toBe("suspend");
      expect(body.idea.status).toBe("materialized");
      const replay = await call("/learning/ideas/idea-materialize/materialize", "POST", { projectId: "p", requestId: "mat-1" });
      expect(replay?.status).toBe(200);
    } finally { db.db.close(); }
  });

  test(`professor and technical ideas cannot materialize ${prefix}`, async () => {
    const db = new SqliteStore(":memory:", ":memory:");
    const repo = db.professorDevelopment;
    const professor = { role: "professor", principalId: "professor.creative_vision", principalKind: "agent", scoped: true, projects: new Set(["p"]) };
    const call = (principal: typeof professor, path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(new Request(`http://localhost${prefix}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), `${prefix}${path}`, principal, repo, response, prefix);
    try {
      await call(professor, "/learning/ideas", "POST", { id: "idea-tech", projectId: "p", requestId: "i", subjectType: "epic", subjectId: "e", title: "Tech", body: "Tech", status: "proposed" });
      expect((await call(professor, "/learning/ideas/idea-tech/materialize", "POST", { projectId: "p", requestId: "m" }))?.status).toBe(403);
      const human = { role: "user", principalId: "human", principalKind: "human", scoped: true, projects: new Set(["p"]) };
      expect((await call(human, "/learning/ideas/idea-tech/materialize", "POST", { projectId: "p", requestId: "m2", domainType: "technical" }))?.status).toBe(409);
    } finally { db.db.close(); }
  });

  test(`human lock blocks materialization until an approval receipt exists ${prefix}`, async () => {
    const db = new SqliteStore(":memory:", ":memory:");
    const repo = db.professorDevelopment;
    const human = { role: "user", principalId: "human", principalKind: "human", scoped: true, projects: new Set(["p"]) };
    const call = (path: string, method: string, body?: unknown) => handleProfessorDevelopmentHttp(new Request(`http://localhost${prefix}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), `${prefix}${path}`, human, repo, response, prefix);
    try {
      await call("/learning/ideas", "POST", { id: "idea-lock", projectId: "p", requestId: "i", subjectType: "epic", subjectId: "epic-lock", title: "Locked", body: "Locked", domainType: "business", status: "proposed" });
      const lockResponse = await handleHumanLockHttp(new Request(`http://localhost${prefix}/human-locks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "p", selectorType: "subject", subjectType: "epic", subjectId: "epic-lock", selector: { subjectType: "epic", subjectId: "epic-lock" }, reason: "review first" }) }), `${prefix}/human-locks`, human, repo, response, prefix);
      expect(lockResponse?.status).toBe(201);
      const blocked = await call("/learning/ideas/idea-lock/materialize", "POST", { projectId: "p", requestId: "m" });
      expect(blocked?.status).toBe(409);
      expect((await blocked!.json()).code).toBe("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
    } finally { db.db.close(); }
  });
}
