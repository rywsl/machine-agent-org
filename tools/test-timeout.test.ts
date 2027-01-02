import { expect, test } from "bun:test";
import { testTimeoutArg, testTimeoutMs } from "./test-timeout";

test("test timeout policy defaults all runners to ninety seconds", () => {
  expect(testTimeoutMs({})).toBe(90_000);
  expect(testTimeoutArg({})).toBe("--timeout=90000");
});

test("test timeout policy accepts an explicit bounded override", () => {
  expect(testTimeoutMs({ MAO_TEST_TIMEOUT_MS: "120000" })).toBe(120_000);
  expect(testTimeoutArg({ MAO_TEST_TIMEOUT_MS: "120000" })).toBe("--timeout=120000");
});

test("test timeout policy ignores invalid or unsafe overrides", () => {
  expect(testTimeoutMs({ MAO_TEST_TIMEOUT_MS: "invalid" })).toBe(90_000);
  expect(testTimeoutMs({ MAO_TEST_TIMEOUT_MS: "999" })).toBe(90_000);
});
