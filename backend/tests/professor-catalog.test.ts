import { describe, expect, test } from "bun:test";
import { addProfessorSkillVersion, transitionProfessorSkillStatus } from "../src/professor-skills";
import { bindBuiltinProfessorSkills, builtinProfessorSkills, createProfessorToolPack, defaultProfessorToolBindings, professorSkillDigests, professorSkillPackRevision, updateProfessorToolBinding } from "../src/professor-catalog";

const at = "2027-01-01T00:00:00Z";

describe("Professor builtin catalog", () => {
  test("creates stable active builtin skills and role bindings", () => {
    const first = builtinProfessorSkills(at);
    const second = builtinProfessorSkills(at);
    expect(first.map(skill => skill.id)).toEqual(second.map(skill => skill.id));
    expect(first.length).toBeGreaterThan(30);
    expect(first.every(skill => skill.scope === "platform" && skill.sourceKind === "builtin" && skill.status === "active" && skill.currentVersion === "1.0.0")).toBe(true);
    const bindings = bindBuiltinProfessorSkills("prof:frontend", "developer", at);
    expect(bindings.length).toBeGreaterThan(10);
    expect(bindings.every(binding => binding.enabled && !binding.hiddenByProfessor && binding.pinnedVersion === "1.0.0")).toBe(true);
    expect(professorSkillPackRevision(first, bindings)).toMatch(/^sha256:/);
    expect(professorSkillDigests(first, bindings)).toHaveLength(bindings.length);
  });

  test("QA catalog covers evidence, review, and reconcile duties", () => {
    const skills = new Set(builtinProfessorSkills(at).map(skill => skill.id));
    expect([
      "mao.skill.qa.acceptance-criteria", "mao.skill.qa.pr-diff-review", "mao.skill.qa.test-execution",
      "mao.skill.qa.receipts-lineage", "mao.skill.qa.unknown-reconcile", "mao.skill.qa.evidence-questions",
      "mao.skill.qa.acceptance-report",
    ].every(id => skills.has(id))).toBe(true);
    const ids = bindBuiltinProfessorSkills("prof:qa", "qa", at).map(binding => binding.skillId);
    expect(ids).toContain("mao.skill.qa.acceptance-report");
    expect(ids).toContain("mao.skill.qa.receipts-lineage");
  });

  test("builtin versions cannot be mutated or trashed", () => {
    const [skill] = builtinProfessorSkills(at);
    expect(() => addProfessorSkillVersion(skill, { version: "1.0.1", content: "changed", createdBy: "prof", createdAt: at })).toThrow("PROFESSOR_BUILTIN_SKILL_IMMUTABLE");
    expect(() => transitionProfessorSkillStatus(skill, "trash", "prof")).toThrow("PROFESSOR_SKILL_DELETE_FORBIDDEN");
  });

  test("tool bindings have explicit revision and production read-only boundary", () => {
    const bindings = defaultProfessorToolBindings("prof:devops", "devops", at);
    const pack = createProfessorToolPack(bindings);
    expect(pack.revision).toMatch(/^sha256:/);
    expect(bindings.find(binding => binding.toolId === "production.read")).toMatchObject({ permission: "read" });
    const code = bindings.find(binding => binding.toolId === "code.read")!;
    const updated = updateProfessorToolBinding(code, { enabled: false, updatedBy: "prof:devops", updatedAt: at, expectedRevision: 1 });
    expect(updated).toMatchObject({ enabled: false, revision: 2 });
    expect(() => updateProfessorToolBinding(code, { enabled: true, updatedBy: "prof:devops", updatedAt: at, expectedRevision: 2 })).toThrow("PROFESSOR_TOOL_REVISION_CONFLICT");
  });

  test("Research Professor receives the complete search and browser tool set", () => {
    const bindings = defaultProfessorToolBindings("professor.research", "researcher", at);
    const ids = new Set(bindings.filter(binding => binding.enabled).map(binding => binding.toolId));
    const researchToolIds = [
      "research.read",
      "research.search",
      "research.fetch",
      "research.browser.open",
      "research.browser.observe",
      "research.browser.step",
      "research.browser.close",
    ] as const;
    expect(researchToolIds.every(id => ids.has(id))).toBe(true);
    expect(bindings.filter(binding => binding.toolId.startsWith("research.")).every(binding => binding.enabled)).toBe(true);
  });
});
