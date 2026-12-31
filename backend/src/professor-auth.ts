import { professorCan, validateProfessorGrant, type ProfessorCapability, type ProfessorGrant } from "./professor-domain";

export type ProfessorAuthPrincipalLike = {
  role?: string;
  businessSystems?: ReadonlySet<string> | readonly string[];
  projects?: ReadonlySet<string> | readonly string[];
  scoped?: boolean;
  professorId?: string;
};

export function professorProductionReadAllowed(principal: ProfessorAuthPrincipalLike): boolean {
  return principal.role === "professor";
}

/**
 * Production writes are always denied for Professor principals. Other roles
 * continue through their existing route-level governance checks.
 */
export function professorProductionWriteForbidden(principal: ProfessorAuthPrincipalLike): boolean {
  return principal.role === "professor";
}

export function professorProductionWriteAllowed(principal: ProfessorAuthPrincipalLike): boolean {
  return !professorProductionWriteForbidden(principal);
}

export type ProfessorAuthorization = {
  professorId: string;
  grant: ProfessorGrant;
  businessSystems: ReadonlySet<string> | "*";
  projects: ReadonlySet<string> | "*";
  can: (capability: ProfessorCapability, scope?: { businessSystemId?: string; projectId?: string }) => boolean;
};

function asScope(value: ReadonlySet<string> | readonly string[] | undefined, scoped: boolean): ReadonlySet<string> | "*" {
  if (!scoped) return "*";
  if (!value) return new Set();
  return new Set([...value].filter(item => typeof item === "string" && item.length > 0));
}

function intersectGrantScope(
  grantScope: string[] | "*",
  principalScope: ReadonlySet<string> | "*",
): string[] | "*" {
  if (principalScope === "*") return grantScope;
  if (grantScope === "*") return [...principalScope].sort();
  return grantScope.filter(item => principalScope.has(item)).sort();
}

function requireProfessorPrincipal(principal: ProfessorAuthPrincipalLike): asserts principal is ProfessorAuthPrincipalLike & { role: "professor" } {
  if (principal.role !== "professor") throw new Error("PROFESSOR_ROLE_REQUIRED");
}

export function resolveProfessorAuthorization(
  principal: ProfessorAuthPrincipalLike,
  grant: ProfessorGrant,
): ProfessorAuthorization {
  requireProfessorPrincipal(principal);
  const validated = validateProfessorGrant(grant);
  if (principal.professorId !== undefined && principal.professorId !== validated.professorId) throw new Error("PROFESSOR_ID_MISMATCH");
  const businessSystems = asScope(principal.businessSystems, principal.scoped === true);
  const projects = asScope(principal.projects, principal.scoped === true);
  const narrowed: ProfessorGrant = {
    ...validated,
    businessSystemIds: intersectGrantScope(validated.businessSystemIds, businessSystems),
    projectIds: intersectGrantScope(validated.projectIds, projects),
  };
  return {
    professorId: validated.professorId,
    grant: narrowed,
    businessSystems,
    projects,
    can: (capability, scope = {}) => {
      if (scope.businessSystemId && businessSystems !== "*" && !businessSystems.has(scope.businessSystemId)) return false;
      if (scope.projectId && projects !== "*" && !projects.has(scope.projectId)) return false;
      return professorCan(narrowed, capability, scope);
    },
  };
}

export function professorCapabilityAllowed(
  principal: ProfessorAuthPrincipalLike,
  grant: ProfessorGrant,
  capability: ProfessorCapability,
  scope: { businessSystemId?: string; projectId?: string } = {},
): boolean {
  return resolveProfessorAuthorization(principal, grant).can(capability, scope);
}
