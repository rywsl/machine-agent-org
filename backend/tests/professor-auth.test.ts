import { expect, test } from "bun:test";
import { professorCapabilityAllowed, professorProductionReadAllowed, professorProductionWriteAllowed, professorProductionWriteForbidden, resolveProfessorAuthorization } from "../src/professor-auth";
import type { ProfessorGrant } from "../src/professor-domain";

const grant: ProfessorGrant = {
  professorId: "professor:one",
  businessSystemIds: ["system:one", "system:two"],
  projectIds: ["project:one", "project:two"],
  capabilities: ["platform.read", "production.read", "project.write", "development.execute"],
  productionRead: true,
  productionWrite: false,
  externalGit: "bound-only",
  revision: "grant-1",
  grantedBy: "foreman:main",
};

test("normalizes an unscoped Professor principal to the grant scope", () => {
  const authorization = resolveProfessorAuthorization({ role: "professor", professorId: grant.professorId, scoped: false }, grant);
  expect(authorization.businessSystems).toBe("*");
  expect(authorization.projects).toBe("*");
  expect(authorization.can("production.read", { businessSystemId: "system:two" })).toBe(true);
});

test("narrows Professor grants to the principal scope", () => {
  const authorization = resolveProfessorAuthorization({
    role: "professor",
    professorId: grant.professorId,
    scoped: true,
    businessSystems: ["system:one", "system:other"],
    projects: ["project:two"],
  }, grant);
  expect(authorization.grant.businessSystemIds).toEqual(["system:one"]);
  expect(authorization.grant.projectIds).toEqual(["project:two"]);
  expect(authorization.can("project.write", { businessSystemId: "system:one", projectId: "project:two" })).toBe(true);
  expect(authorization.can("project.write", { businessSystemId: "system:two", projectId: "project:two" })).toBe(false);
  expect(authorization.can("project.write", { businessSystemId: "system:one", projectId: "project:one" })).toBe(false);
});

test("rejects non-Professor roles and mismatched identities", () => {
  expect(() => resolveProfessorAuthorization({ role: "foreman" }, grant)).toThrow("PROFESSOR_ROLE_REQUIRED");
  expect(() => resolveProfessorAuthorization({ role: "professor", professorId: "professor:two" }, grant)).toThrow("PROFESSOR_ID_MISMATCH");
});

test("provides a compact capability predicate for route adapters", () => {
  const principal = { role: "professor", professorId: grant.professorId, scoped: true, businessSystems: ["system:one"], projects: ["project:one"] };
  expect(professorCapabilityAllowed(principal, grant, "production.read", { businessSystemId: "system:one" })).toBe(true);
  expect(professorCapabilityAllowed(principal, grant, "production.read", { businessSystemId: "system:two" })).toBe(false);
  expect(professorCapabilityAllowed(principal, grant, "test.execute", { businessSystemId: "system:one" })).toBe(false);
});

test("keeps production read open to Professor and production writes closed only to Professor", () => {
  expect(professorProductionReadAllowed({ role: "professor" })).toBe(true);
  expect(professorProductionReadAllowed({ role: "foreman" })).toBe(false);
  expect(professorProductionWriteForbidden({ role: "professor" })).toBe(true);
  expect(professorProductionWriteAllowed({ role: "professor" })).toBe(false);
  expect(professorProductionWriteForbidden({ role: "foreman" })).toBe(false);
  expect(professorProductionWriteAllowed({ role: "foreman" })).toBe(true);
  expect(professorProductionWriteAllowed({ role: "admin" })).toBe(true);
});
