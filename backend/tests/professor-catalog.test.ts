import { describe, expect, test } from "bun:test";
import { addProfessorSkillVersion, transitionProfessorSkillStatus } from "../src/professor-skills";
import { bindBuiltinProfessorSkills, builtinProfessorSkills, builtinSkillIdsForProfessorKind, createProfessorToolPack, defaultProfessorToolBindings, professorSkillDigests, professorSkillPackRevision, updateProfessorToolBinding } from "../src/professor-catalog";
import { assertSkillDetailIntegrity, loadProfessorSkillDetails, professorLoadedSkillDigest, summarizeProfessorSkills, summarizeProfessorTools } from "../src/professor-capability-pack";
import { professorDelegationToolIds, professorLearningToolIds, professorPerfEngineeringToolIds, professorPerfToolIds, professorToolPermission, validateProfessorToolBinding } from "../src/professor-catalog";
import { perfOperations } from "../src/performance-contract";
import { hideProfessorSkill, restoreProfessorSkill } from "../src/professor-skills";

const at = "2027-01-01T00:00:00Z";

describe("Professor builtin catalog", () => {
  test("Perf has bounded engineering contracts and immutable on-demand methods", () => {
    const id = "professor.perf";
    const tools = summarizeProfessorTools(defaultProfessorToolBindings(id, "perf", at)).entries;
    const ids = tools.map(entry => entry.toolId);
    for (const op of [...professorPerfToolIds, ...professorPerfEngineeringToolIds, ...professorDelegationToolIds]) {
      expect(ids).toContain(op);
      const entry = tools.find(item => item.toolId === op)!;
      expect(entry).toMatchObject({ enabled: true, inputContract: "structured-object", outputContract: "structured-result", receiptContract: "durable-receipt" });
      expect(entry.summary).not.toBe("Authorized Professor capability.");
      expect(entry.permission).toBe(professorToolPermission(op));
      if (op.startsWith("perf.")) expect(perfOperations[op].write).toBe(entry.permission !== "read");
    }
    for (const forbidden of ["factory.emergency.stop", "factory.rollback", "perf.activate", "perf.revoke", "perf.rollback", "perf.policy", "perf.patrol"]) expect(ids).not.toContain(forbidden);
    expect(tools.find(item => item.toolId === "production.read")).toMatchObject({ permission: "read", environmentScope: "production-read" });
    const skills = builtinProfessorSkills(at);
    const bindings = bindBuiltinProfessorSkills(id, "perf", at);
    const entries = summarizeProfessorSkills(skills, bindings).entries.filter(entry => entry.skillId.startsWith("mao.skill.perf."));
    expect(entries).toHaveLength(20);
    for (const entry of entries) {
      expect(entry).toMatchObject({ bound: true, enabled: true, currentVersion: "1.0.0", pinnedVersion: "1.0.0", status: "active", sourceKind: "builtin" });
      expect(entry.provenanceDigest).toMatch(/^sha256:/);
      expect(entry.summary.length).toBeLessThan(180);
      const [detail] = loadProfessorSkillDetails(skills, bindings, [entry.skillId]);
      assertSkillDetailIntegrity(detail);
      expect(detail.content.length).toBeGreaterThan(300);
    }
    const skillId = "mao.skill.perf.abi";
    const original = bindings.find(binding => binding.skillId === skillId)!;
    const hidden = hideProfessorSkill(original, id, "not needed", at);
    expect(() => loadProfessorSkillDetails(skills, [hidden], [skillId])).toThrow("PROFESSOR_SKILL_NOT_BOUND");
    expect(loadProfessorSkillDetails(skills, [restoreProfessorSkill(hidden, id, at)], [skillId])[0].content).toContain("marshaling");
  });

  test("all default and custom Professor kinds receive learning and knowledge tools", () => {
    const expected = [...professorLearningToolIds];
    for (const kind of ["architect", "researcher", "developer", "qa", "specialist", "perf", "custom", "future_kind"]) {
      const ids = defaultProfessorToolBindings("prof:" + kind, kind, at).map(binding => binding.toolId);
      for (const tool of expected) expect(ids).toContain(tool);
    }
    expect(() => validateProfessorToolBinding({ professorId: "p", toolId: "learning.reflect", enabled: true, permission: "read", revision: 1, updatedBy: "test", updatedAt: at })).toThrow("PROFESSOR_TOOL_PERMISSION_INVALID");
  });

  test("Creative Vision Professor has read/review tools without implementation or production writes", () => {
    const bindings = defaultProfessorToolBindings("professor.creative_vision", "creative_vision", at);
    const ids = bindings.map(binding => binding.toolId);
    for (const tool of ["code.read", "docs.read", "research.read", "research.search", "playwright", "delegation.inbox", "knowledge.query"])
      expect(ids).toContain(tool);
    for (const forbidden of ["code.edit", "git.commit", "git.push", "mao.action.execute", "factory.sandbox.manage", "factory.unit.design", "factory.line.design", "factory.machine.compose", "factory.operator.compose", "factory.experiment.run", "factory.candidate.create", "production.write"])
      expect(ids).not.toContain(forbidden);
    expect(ids).not.toContain("production.read");
    expect(bindings.every(binding => binding.permission !== "write" || ["docs.write", "board.write"].includes(binding.toolId))).toBe(true);
    const skills = builtinSkillIdsForProfessorKind("creative_vision");
    for (const skill of ["mao.skill.creative.vision-framing", "mao.skill.creative.ideation", "mao.skill.creative.expression", "mao.skill.creative.heuristics", "mao.skill.creative.business-scenarios"])
      expect(skills).toContain(skill);
  });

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
    const source = first.find(skill => skill.id === "mao.skill.common.evidence")!;
    const provenance = source.versions[0]!.provenance!;
    expect(provenance).toMatchObject({ sourceKind: "builtin", originalUrl: "https://github.com/rywsl/machine-agent-org/blob/main/backend/src/professor-catalog.ts", sourceCommit: "HEAD", originalPath: "backend/src/professor-catalog.ts#roleSkills", license: "repository-defined", importer: "mao.professor-catalog" });
    expect(provenance.sourceDigest).toBe(source.versions[0]!.contentDigest);
    expect(provenance.fileDigest).toBe(source.versions[0]!.contentDigest);
    expect(provenance.importHistory).toHaveLength(1);
    expect(source.versions[0]!.content).toContain("## Evidence and boundaries");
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

  test("skill catalog is metadata-only and detail loading is explicit and bound", () => {
    const skills = builtinProfessorSkills(at);
    const bindings = bindBuiltinProfessorSkills("professor.research", "researcher", at);
    const catalog = summarizeProfessorSkills(skills, bindings);
    expect(catalog.version).toBe(1);
    expect(catalog.entries.length).toBe(skills.length);
    expect(catalog.digest).toMatch(/^sha256:/);
    expect(catalog.entries.every(entry => !Object.hasOwn(entry, "content"))).toBe(true);
    const selected = catalog.entries.find(entry => entry.skillId === "mao.skill.research.sources")!;
    expect(selected.bound).toBe(true);
    expect(selected.pinnedVersion).toBe("1.0.0");
    expect(loadProfessorSkillDetails(skills, bindings, []).length).toBe(0);
    const details = loadProfessorSkillDetails(skills, bindings, [selected.skillId]);
    expect(details).toHaveLength(1);
    expect(details[0]!.content).toContain("Network and repository research");
    assertSkillDetailIntegrity(details[0]!);
    expect(professorLoadedSkillDigest(details)).toMatch(/^sha256:/);
    expect(() => loadProfessorSkillDetails(skills, bindings, ["mao.skill.factory.orchestration"])).toThrow("PROFESSOR_SKILL_NOT_BOUND");
  });

  test("tool directory stays compact and carries a stable binding digest", () => {
    const bindings = defaultProfessorToolBindings("professor.research", "researcher", at);
    const directory = summarizeProfessorTools(bindings);
    expect(directory.version).toBe(1);
    expect(directory.digest).toMatch(/^sha256:/);
    expect(directory.entries.some(entry => entry.toolId === "research.browser.step")).toBe(true);
    expect(directory.entries.every(entry => !Object.hasOwn(entry, "schema"))).toBe(true);
    expect(directory.entries.find(entry => entry.toolId === "research.search")?.permission).toBe("execute");
  });
});
