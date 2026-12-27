import { expect, test } from "bun:test";
import { managementCapabilityRelayPath } from "../src/management-plane";

test("management plane admits projection-token reconcile requests alongside relay requests", () => {
  expect(managementCapabilityRelayPath.test("/api/v1/capabilities/relay")).toBe(true);
  expect(managementCapabilityRelayPath.test("/api/async/capabilities/reconcile")).toBe(true);
  expect(managementCapabilityRelayPath.test("/api/v1/capabilities/projections")).toBe(false);
});
