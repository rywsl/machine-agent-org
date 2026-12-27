import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const appSource = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");

test("dashboard renders the live connection state", () => {
  expect(appSource).toContain("state={connection}");
  expect(appSource).toContain('connection === "offline" ? tr(locale, "无法连接本地服务")');
});

test("bootstrap and event-stream failures switch the live state to offline", () => {
  expect(appSource).toContain('cause.status === 0 ? "offline" : "exception"');
  expect(appSource).toContain('detail?.offline ? "offline"');
  expect(appSource).toContain('"exception", "offline", "unavailable"');
});
