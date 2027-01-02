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

test("full verification gives Web regression the shared timeout policy", async () => {
  const source = await Bun.file(new URL("./harness.ts", import.meta.url)).text();
  const webRegression = source.split("\n").find((line) => line.includes("Web 回归") && line.includes("testTimeoutArg()"));
  expect(webRegression).toContain("testTimeoutArg()");
});

test("test timeout policy ignores invalid or unsafe overrides", () => {
  expect(testTimeoutMs({ MAO_TEST_TIMEOUT_MS: "invalid" })).toBe(90_000);
  expect(testTimeoutMs({ MAO_TEST_TIMEOUT_MS: "999" })).toBe(90_000);
});

test("test timeout policy keeps every explicit test limit at or above ninety seconds", async () => {
  const roots = ["backend/tests", "frontend/tests", "apps", "tools"];
  const violations: string[] = [];
  for (const root of roots) {
    for await (const file of new Bun.Glob("**/*.{test,spec}.{ts,tsx}").scan({ cwd: root, absolute: true })) {
      const source = await Bun.file(file).text();
      const pattern = /\{\s*timeout\s*:\s*([0-9][0-9_]*)\s*\}/g;
      for (const match of source.matchAll(pattern)) {
        const offset = match.index ?? 0;
        const prefix = source.slice(Math.max(0, offset - 1_200), offset);
        const testCall = Math.max(prefix.lastIndexOf("test("), prefix.lastIndexOf("test.skipIf("));
        const expectCall = prefix.lastIndexOf("expect(");
        if (testCall < expectCall) continue;
        if (Number.parseInt(match[1].replaceAll("_", ""), 10) < 90_000) violations.push(file);
      }
    }
  }
  expect(violations).toEqual([]);
});
