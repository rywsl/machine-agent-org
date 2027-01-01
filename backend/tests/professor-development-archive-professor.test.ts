import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";

test("Professor archive captures and restores Research, Factory and release rows with project remapping", () => {
  const source = new SqliteStore(":memory:", ":memory:");
  source.db.query("INSERT INTO research_tasks(id,project_id,research_professor_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("research-1", "project-old", "professor.research", "completed", 1, JSON.stringify({ id: "research-1", projectId: "project-old", question: "q", credential: "vault://secret/research" }), "2027-01-01", "2027-01-01");
  source.db.query("INSERT INTO factory_sandboxes(id,project_id,environment_kind,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("sandbox-1", "project-old", "development", "ready", 1, JSON.stringify({ id: "sandbox-1", projectId: "project-old", environment: "development" }), "2027-01-01", "2027-01-01");
  source.db.query("INSERT INTO production_candidates(id,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("candidate-1", "project-old", "approved", 1, JSON.stringify({ id: "candidate-1", projectId: "project-old", status: "approved", token: "secret-value" }), "2027-01-01", "2027-01-01");
  const archive = captureProfessorDevelopmentArchiveSync(source.db, ["project-old"], "2027-01-01T00:00:00.000Z");
  expect(archive).toBeDefined();
  const rows = archive!.rows.filter(row => ["research_tasks", "factory_sandboxes", "production_candidates"].includes(row.table));
  expect(rows.map(row => row.table)).toEqual(expect.arrayContaining(["research_tasks", "factory_sandboxes", "production_candidates"]));
  expect(JSON.stringify(archive)).not.toContain("vault://secret/research");
  expect(JSON.stringify(archive)).not.toContain("secret-value");
  const target = new SqliteStore(":memory:", ":memory:");
  const restored = restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["project-old", "project-new"]]));
  expect(restored.restored).toBeGreaterThanOrEqual(3);
  expect(target.db.query("SELECT project_id FROM research_tasks WHERE id=?").get("research-1")).toEqual({ project_id: "project-new" });
  expect(target.db.query("SELECT project_id FROM factory_sandboxes WHERE id=?").get("sandbox-1")).toEqual({ project_id: "project-new" });
  expect(target.db.query("SELECT project_id FROM production_candidates WHERE id=?").get("candidate-1")).toEqual({ project_id: "project-new" });
});
