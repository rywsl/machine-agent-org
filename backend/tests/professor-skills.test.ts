import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addProfessorSkillVersion, assertExternalProfessorSkillDependenciesVerified, assertProfessorSkillCanDelete, assertProfessorSkillCanTrash, bindProfessorSkill, createProfessorSkill, createProfessorSkillFromPstackCandidate, hideProfessorSkill, restoreProfessorSkill, transitionProfessorSkillStatus, validateProfessorSkillVersion } from "../src/professor-skills";
import { importPstack, pstackImportSummary, pstackSkillCandidates } from "../src/pstack-importer";

const base = () => createProfessorSkill({ id: "skill-1", name: "Review", scope: "personal", ownerProfessorId: "prof-1", sourceKind: "professor", status: "draft", createdBy: "prof-1", createdAt: "2027-01-01T00:00:00Z", version: "1", content: "# Review" });

test("Professor skill versions are immutable and digest-bound", () => {
  const skill = base();
  expect(skill.currentVersion).toBe("1");
  expect(() => validateProfessorSkillVersion({ ...skill.versions[0], content: "changed" })).toThrow("PROFESSOR_SKILL_DIGEST_MISMATCH");
  const updated = addProfessorSkillVersion(skill, { version: "2", content: "# Review v2", createdBy: "prof-1", createdAt: "2027-01-02T00:00:00Z" });
  expect(updated.currentVersion).toBe("2");
  expect(updated.versions).toHaveLength(2);
  expect(() => addProfessorSkillVersion(updated, { version: "2", content: "duplicate", createdBy: "prof-1", createdAt: "2027-01-03T00:00:00Z" })).toThrow("PROFESSOR_SKILL_VERSION_EXISTS");
});

test("trial skills cannot activate without an approved receipt for the current version", () => {
  const trial = { ...base(), status: "trial" as const };
  expect(() => transitionProfessorSkillStatus(trial, "active", "prof-1")).toThrow("PROFESSOR_SKILL_REVIEW_REQUIRED");
  const version = trial.versions[0]!;
  expect(transitionProfessorSkillStatus(trial, "active", "prof-1", [{ id: "review-1", skillId: trial.id, versionId: version.id, reviewerId: "reviewer", decision: "approved", receiptId: "receipt-1" }]).status).toBe("active");
  expect(() => transitionProfessorSkillStatus(trial, "active", "prof-1", [
    { id: "review-1", skillId: trial.id, versionId: version.id, reviewerId: "reviewer", decision: "approved", receiptId: "receipt-1", createdAt: "2027-01-01T00:00:00Z" },
    { id: "review-2", skillId: trial.id, versionId: version.id, reviewerId: "reviewer", decision: "rejected", receiptId: "receipt-2", createdAt: "2027-01-02T00:00:00Z" },
  ])).toThrow("PROFESSOR_SKILL_REVIEW_REQUIRED");
});

test("Professor can hide and restore only its own binding", () => {
  const skill = base();
  const binding = bindProfessorSkill(skill, { professorId: "prof-1", enabled: true, hiddenByProfessor: false, pinnedVersion: "1", updatedAt: "2027-01-01T00:00:00Z" });
  const hidden = hideProfessorSkill(binding, "prof-1", "does not fit this project", "2027-01-02T00:00:00Z");
  expect(hidden).toMatchObject({ enabled: false, hiddenByProfessor: true, revision: 2, updatedBy: "prof-1" });
  expect(restoreProfessorSkill(hidden, "prof-1", "2027-01-03T00:00:00Z")).toMatchObject({ enabled: true, hiddenByProfessor: false, revision: 3, updatedBy: "prof-1" });
  expect(() => hideProfessorSkill(binding, "prof-2", "no", "2027-01-02T00:00:00Z")).toThrow("PROFESSOR_SKILL_BINDING_OWNER_REQUIRED");
});

test("shared skills cannot be personally trashed and personal skills can", () => {
  const personal = base();
  assertProfessorSkillCanDelete(personal, "prof-1");
  expect(() => assertProfessorSkillCanDelete(personal, "prof-2")).toThrow("PROFESSOR_SKILL_DELETE_FORBIDDEN");
  const shared = createProfessorSkill({ id: "skill-shared", name: "Shared", scope: "group", ownerGroupId: "frontend", sourceKind: "pstack", status: "active", createdBy: "admin", createdAt: "2027-01-01T00:00:00Z", version: "1", content: "# Shared" });
  expect(() => assertProfessorSkillCanDelete(shared, "prof-1")).toThrow("PROFESSOR_SKILL_DELETE_FORBIDDEN");
  expect(() => transitionProfessorSkillStatus(shared, "trash", "prof-1")).toThrow("PROFESSOR_SKILL_DELETE_FORBIDDEN");
  expect(transitionProfessorSkillStatus(personal, "trash", "prof-1").status).toBe("trash");
  expect(transitionProfessorSkillStatus(transitionProfessorSkillStatus(personal, "trash", "prof-1"), "draft", "prof-1").status).toBe("draft");
});

test("pstack importer records provenance, excludes node_modules and marks external dependencies", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-pstack-import-"));
  mkdirSync(join(root, ".cursor-plugin"), { recursive: true });
  mkdirSync(join(root, "skills", "example"), { recursive: true });
  mkdirSync(join(root, "skills", "example", "node_modules"), { recursive: true });
  writeFileSync(join(root, "plugin.json"), JSON.stringify({ name: "pstack", version: "0.15.51" }));
  writeFileSync(join(root, "README.md"), "use cursor-team-kit and /create-skill");
  writeFileSync(join(root, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "pstack", version: "0.15.51" }));
  writeFileSync(join(root, "skills", "example", "SKILL.md"), "# Example");
  writeFileSync(join(root, "skills", "example", "node_modules", "bad.js"), "secret");
  const imported = await importPstack(root);
  expect(imported.pluginName).toBe("pstack");
  expect(imported.pluginVersion).toBe("0.15.51");
  expect(imported.files.some(file => file.path.includes("node_modules"))).toBe(false);
  expect(imported.externalDependencies).toEqual(["cursor-create-skill", "cursor-team-kit"]);
  expect(pstackImportSummary(imported).skillFiles).toEqual(["skills/example/SKILL.md"]);
  expect(pstackSkillCandidates(imported)).toMatchObject([{ name: "example", version: "0.15.51", scope: "platform" }]);
  expect(imported.sourceDigest).toMatch(/^sha256:/);
  const skill = createProfessorSkillFromPstackCandidate({ id: "pstack-example", candidate: pstackSkillCandidates(imported)[0]!, imported, createdBy: "prof-1", createdAt: "2027-01-01T00:00:00Z" });
  expect(skill.status).toBe("draft");
  expect(skill.versions[0]?.provenance).toMatchObject({ sourceKind: "pstack", manifestVersion: "0.15.51", originalPath: "skills/example/SKILL.md" });
  expect(() => assertProfessorSkillCanTrash(base(), "prof-1", [{ kind: "binding", id: "b1" }])).toThrow("PROFESSOR_SKILL_REFERENCES_ACTIVE");
});

test("external pstack dependencies stay non-executable until host verification", () => {
  const skill = createProfessorSkill({
    id: "pstack-external", name: "External", scope: "platform", sourceKind: "pstack", status: "trial",
    createdBy: "admin", createdAt: "2027-01-01T00:00:00Z", version: "1",
    content: "# External", provenance: { sourceKind: "pstack", externalDependencies: ["cursor-team-kit"] },
  });
  expect(() => assertExternalProfessorSkillDependenciesVerified(skill, [{ dependency: "cursor-team-kit", status: "unverified" }]))
    .toThrow("PROFESSOR_SKILL_EXTERNAL_DEPENDENCY_REVIEW_REQUIRED");
  expect(() => assertExternalProfessorSkillDependenciesVerified(skill, []))
    .toThrow("PROFESSOR_SKILL_EXTERNAL_DEPENDENCY_REVIEW_REQUIRED");
  expect(() => assertExternalProfessorSkillDependenciesVerified(skill, [{ dependency: "cursor-team-kit", status: "verified" }])).not.toThrow();
});
