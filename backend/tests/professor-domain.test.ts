import { expect, test } from "bun:test";
import {
  assertProfessorProductionWriteDenied,
  createProfessorRunSnapshot,
  professorCan,
  resolveProfessorPrompt,
  snapshotMatches,
  transitionProfessorStatus,
  validateProfessorAgent,
  validateProfessorGrant,
  type ProfessorAgent,
  type ProfessorGrant,
  type PromptLayer,
} from "../src/professor-domain";

const agent: ProfessorAgent = {
  id: "professor:frontend",
  name: "Frontend Professor",
  kind: "developer",
  status: "provisioned",
  scope: "platform",
  groupIds: ["frontend"],
  defaultPromptRevision: "prompt-1",
  defaultSkillPackRevision: "skills-1",
  effort: "xhigh",
  subagentsEnabled: true,
  permissionTemplate: "professor-default",
  createdBy: "foreman:main",
  createdAt: "2026-12-31T00:00:00.000Z",
  updatedAt: "2026-12-31T00:00:00.000Z",
};

const grant: ProfessorGrant = {
  professorId: agent.id,
  businessSystemIds: ["system:one"],
  projectIds: ["project:one"],
  capabilities: ["platform.read", "production.read", "project.write", "repository.write", "development.execute", "test.execute", "professor.message", "professor.meeting", "skill.manage", "prompt.manage", "subagent.spawn"],
  productionRead: true,
  productionWrite: false,
  externalGit: "bound-only",
  revision: "grant-1",
  grantedBy: "foreman:main",
};

test("validates the Professor identity and default high-trust shape", () => {
  expect(validateProfessorAgent(agent)).toMatchObject({ id: agent.id, effort: "xhigh", subagentsEnabled: true });
  expect(() => validateProfessorAgent({ ...agent, scope: "project", projectId: undefined })).toThrow("PROFESSOR_PROJECT_SCOPE_REQUIRED");
  expect(() => validateProfessorAgent({ ...agent, status: "unknown" as never })).toThrow("PROFESSOR_AGENT_INVALID");
});

test("keeps Professor production writes structurally forbidden", () => {
  expect(validateProfessorGrant(grant).productionWrite).toBe(false);
  expect(professorCan(grant, "production.read", { businessSystemId: "system:one" })).toBe(true);
  expect(professorCan(grant, "production.read", { businessSystemId: "system:other" })).toBe(false);
  expect(() => validateProfessorGrant({ ...grant, productionWrite: true as never })).toThrow("PROFESSOR_PRODUCTION_WRITE_FORBIDDEN");
  expect(() => assertProfessorProductionWriteDenied(grant)).toThrow("PROFESSOR_PRODUCTION_WRITE_FORBIDDEN");
});

test("enforces the Professor lifecycle transition table", () => {
  expect(transitionProfessorStatus("provisioned", "active")).toBe("active");
  expect(transitionProfessorStatus("active", "paused")).toBe("paused");
  expect(transitionProfessorStatus("disabled", "active")).toBe("active");
  expect(() => transitionProfessorStatus("retired", "active")).toThrow("PROFESSOR_STATUS_TRANSITION_INVALID");
  expect(() => transitionProfessorStatus("active", "provisioned")).toThrow("PROFESSOR_STATUS_TRANSITION_INVALID");
});

test("resolves prompt layers in the declared precedence order", () => {
  const layers: PromptLayer[] = [
    { id: "project", scope: "project", scopeId: "project:one", body: "Project rule", digest: "digest-project", revision: 1, enabled: true, updatedBy: "user", updatedAt: "2026-12-31T00:00:00Z" },
    { id: "global", scope: "global", body: "Global rule", digest: "digest-global", revision: 1, enabled: true, updatedBy: "foreman", updatedAt: "2026-12-31T00:00:00Z" },
    { id: "disabled", scope: "professor", body: "Disabled", digest: "digest-disabled", revision: 1, enabled: false, updatedBy: "professor", updatedAt: "2026-12-31T00:00:00Z" },
    { id: "professor", scope: "professor", scopeId: agent.id, body: "Professor rule", digest: "digest-professor", revision: 2, enabled: true, updatedBy: "professor", updatedAt: "2026-12-31T00:00:00Z" },
  ];
  const resolved = resolveProfessorPrompt(layers);
  expect(resolved.layers.map(layer => layer.id)).toEqual(["global", "professor", "project"]);
  expect(resolved.body).toBe("Global rule\n\nProfessor rule\n\nProject rule");
  expect(resolved.digest).toMatch(/^sha256:/);
});

test("keeps only the newest revision for each prompt scope and preserves lineage metadata", () => {
  const layers: PromptLayer[] = [
    { id: "global", scope: "global", body: "old global", digest: "digest-old", version: "1.0.0", revision: 1, enabled: true, updatedBy: "foreman", updatedAt: "2026-12-30T00:00:00Z", auditReceiptId: "receipt-old" },
    { id: "global", scope: "global", body: "new global", digest: "digest-new", version: "1.1.0", revision: 2, enabled: true, updatedBy: "principal:user", updatedAt: "2026-12-31T00:00:00Z", auditReceiptId: "receipt-new" },
    { id: "project", scope: "project", scopeId: "project:one", body: "project rule", digest: "digest-project", version: "2.0.0", revision: 3, enabled: true, updatedBy: "principal:user", updatedAt: "2026-12-31T00:00:00Z", auditReceiptId: "receipt-project" },
  ];
  const resolved = resolveProfessorPrompt(layers);
  expect(resolved.layers.map(layer => layer.id)).toEqual(["global", "project"]);
  expect(resolved.body).toBe("new global\n\nproject rule");
  expect(resolved.layers[0]).toMatchObject({ version: "1.1.0", auditReceiptId: "receipt-new", revision: 2 });
});

test("creates immutable run snapshots and detects drift", () => {
  const input = {
    professorId: agent.id,
    taskId: "task:one",
    promptDigest: "sha256:prompt",
    promptLayerIds: ["prompt:global:2", "prompt:professor:1"],
    promptLayerRevisions: ["prompt:global:2@2", "prompt:professor:1@1"],
    promptLayerVersions: ["1.1.0", "1.0.0"],
    skillDigests: ["sha256:b", "sha256:a"],
    skillVersionIds: ["version:b", "version:a"],
    skillProvenanceDigests: ["prov:b", "prov:a"],
    permissionDigest: "sha256:permission",
    effort: "xhigh",
    codeRevisions: { "repo:b": "rev-b", "repo:a": "rev-a" },
    workItemRevision: "work-1",
    environmentRevision: "env-1",
    createdAt: "2026-12-31T00:00:00.000Z",
  };
  const first = createProfessorRunSnapshot(input);
  const second = createProfessorRunSnapshot(input);
  expect(snapshotMatches(first, second)).toBe(true);
  expect(first.skillDigests).toEqual(["sha256:a", "sha256:b"]);
  expect(first.skillVersionIds).toEqual(["version:a", "version:b"]);
  expect(first.skillProvenanceDigests).toEqual(["prov:a", "prov:b"]);
  expect(first.promptLayerIds).toEqual(["prompt:global:2", "prompt:professor:1"]);
  expect(first.promptLayerRevisions).toEqual(["prompt:global:2@2", "prompt:professor:1@1"]);
  expect(first.promptLayerVersions).toEqual(["1.1.0", "1.0.0"]);
  expect(snapshotMatches(first, { ...second, effort: "high", snapshotDigest: first.snapshotDigest })).toBe(false);
});
