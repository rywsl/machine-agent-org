import { expect, test } from "bun:test";
import { normalizePrincipal, principalKind, principalRole } from "../src/principal";
import { managementActor } from "../src/machine-web-http";

test("Principal keeps human accountability separate from role", () => {
  expect(normalizePrincipal({ id: "person:alice", role: "foreman", kind: "human", name: "Alice" })).toEqual({
    id: "person:alice", role: "foreman", kind: "human", name: "Alice",
  });
});

test("Principal defaults agent roles to agent and human roles to human", () => {
  expect(normalizePrincipal({ id: "professor:architecture", role: "professor" })).toMatchObject({ kind: "agent" });
  expect(normalizePrincipal({ id: "admin:alice", role: "admin" })).toMatchObject({ kind: "human" });
});

test("Principal normalization fails closed for unknown role and kind", () => {
  expect(principalRole("owner")).toBe("viewer");
  expect(principalKind("robot", "viewer")).toBe("human");
  expect(normalizePrincipal({ id: "", role: "unknown", kind: "robot" })).toEqual({ id: "role:viewer", role: "viewer", kind: "human" });
});

test("management records prefer the authenticated Principal id", () => {
  const request = new Request("http://localhost/api/v1/machine-web/settings", {
    headers: { authorization: "Bearer compatibility-token" },
  });
  expect(managementActor(request, "admin", "person:alice")).toBe("person:alice");
  expect(managementActor(request, "admin")).toMatch(/^admin-[a-f0-9]{24}$/);
});
