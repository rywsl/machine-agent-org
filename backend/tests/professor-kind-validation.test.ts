import { expect, test } from "bun:test";
import { normalizeProfessorAgentPayload, validateProfessorAgent } from "../src/professor-domain";

const base = { id: "professor:custom", name: "Custom", scope: "platform", status: "provisioned", groupIds: [], defaultPromptRevision: "prompt:custom:1", defaultSkillPackRevision: "skillpack:custom:1", effort: "high", subagentsEnabled: true, permissionTemplate: "professor.standard", createdBy: "user:1", createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" };

test("Professor creation requires an explicit kind or a valid legacy role", () => {
  expect(() => normalizeProfessorAgentPayload({ ...base }, { id: base.id, actorId: "user:1", now: base.updatedAt })).toThrow("PROFESSOR_KIND_REQUIRED");
  expect(normalizeProfessorAgentPayload({ ...base, role: "developer" }, { id: base.id, actorId: "user:1", now: base.updatedAt }).kind).toBe("developer");
  expect(() => normalizeProfessorAgentPayload({ ...base, role: "not-a-kind" }, { id: base.id, actorId: "user:1", now: base.updatedAt })).toThrow("PROFESSOR_KIND_REQUIRED");
});

test("normalization preserves an existing kind while rejecting invalid scope payloads", () => {
  const existing = normalizeProfessorAgentPayload({ ...base, kind: "researcher" }, { id: base.id, actorId: "user:1", now: base.updatedAt });
  expect(normalizeProfessorAgentPayload({ name: "Renamed" }, { id: base.id, actorId: "user:1", now: "2027-01-01T00:01:00.000Z", existing }).kind).toBe("researcher");
  expect(() => validateProfessorAgent({ ...existing, scope: "project", projectId: undefined })).toThrow("PROFESSOR_PROJECT_SCOPE_REQUIRED");
  expect(() => validateProfessorAgent({ ...existing, kind: "invalid" as never })).toThrow("PROFESSOR_AGENT_INVALID");
});
