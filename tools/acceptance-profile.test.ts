import { expect, test } from "bun:test";
import { acceptsAcceptanceProfile } from "./acceptance-profile";
import { classifyTestSource } from "./test-manifest";

test("fast profile keeps pure and audited process-isolated files", () => {
  const pure = classifyTestSource("backend/tests/pure.test.ts", "expect(true).toBe(true);");
  const isolated = classifyTestSource("backend/tests/operator-tools.test.ts", "Bun.spawn([]);");
  const heavy = classifyTestSource("backend/tests/legacy-runner.test.ts", "Bun.spawn([]); new SqliteStore(path);");
  const matrix = classifyTestSource("backend/tests/harness-matrix.test.ts", "expect(true).toBe(true);");
  const longIsolated = classifyTestSource("backend/tests/dynamic-map.test.ts", "Bun.spawn([]);");
  expect(acceptsAcceptanceProfile(pure, "fast")).toBe(true);
  expect(acceptsAcceptanceProfile(isolated, "fast")).toBe(true);
  expect(acceptsAcceptanceProfile(heavy, "fast")).toBe(false);
  expect(acceptsAcceptanceProfile(matrix, "fast")).toBe(false);
  expect(acceptsAcceptanceProfile(longIsolated, "fast")).toBe(false);
  expect(acceptsAcceptanceProfile(heavy, "full")).toBe(true);
});
