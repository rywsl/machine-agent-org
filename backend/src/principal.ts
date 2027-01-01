/**
 * A Principal is the accountable party behind an authenticated request.
 * Roles describe what the party may do.  Principal kind describes who or what
 * is acting so human decisions are not confused with Agent, service, or device
 * execution.
 */
export type PrincipalKind = "human" | "agent" | "service" | "device";
export type PrincipalRole = "admin" | "foreman" | "operator" | "professor" | "viewer";

export type Principal = {
  id: string;
  kind: PrincipalKind;
  role: PrincipalRole;
  name?: string;
};

const kinds = new Set<PrincipalKind>(["human", "agent", "service", "device"]);
const roles = new Set<PrincipalRole>(["admin", "foreman", "operator", "professor", "viewer"]);

export function principalKind(value: unknown, role: PrincipalRole): PrincipalKind {
  return typeof value === "string" && kinds.has(value as PrincipalKind)
    ? value as PrincipalKind
    : role === "operator" || role === "professor" ? "agent" : "human";
}

export function principalRole(value: unknown): PrincipalRole {
  return typeof value === "string" && roles.has(value as PrincipalRole)
    ? value as PrincipalRole : "viewer";
}

export function normalizePrincipal(value: Partial<Principal> & { role?: unknown; kind?: unknown; id?: unknown }): Principal {
  const role = principalRole(value.role);
  const id = typeof value.id === "string" && value.id.trim() ? value.id.trim() : `role:${role}`;
  const name = typeof value.name === "string" && value.name.trim() ? value.name.trim() : undefined;
  return { id, role, kind: principalKind(value.kind, role), ...(name ? { name } : {}) };
}
