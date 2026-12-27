import { expect, test } from "bun:test";
import { ApiError } from "../src/api";
import { desktopFailure } from "../src/components/BrowserWorkbench";
import { mergeOperatorTerminalActivity, operatorTerminalActivityItem } from "../src/components/OperatorTerminalActivity";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("desktop setup errors map the lifecycle code to an actionable retry message", () => {
  const failure = desktopFailure(new ApiError("raw", 409, {
    code: "MACHINE_RUNTIME_LIFECYCLE_REQUIRED",
    error: "internal lifecycle detail",
  }), "zh-CN");
  expect(failure).toEqual({
    code: "MACHINE_RUNTIME_LIFECYCLE_REQUIRED",
    message: "桌面 Machine 生命周期未就绪，请先登记并启用 desktop Machine 后重试",
  });
});

test("desktop setup errors keep the safe server message for unknown codes", () => {
  const failure = desktopFailure(new ApiError("raw", 409, {
    code: "CROSSDESK_UNAVAILABLE",
    error: "桌面组件无法启动，请检查本机授权、组件来源和运行日志后重试",
  }), "zh-CN");
  expect(failure).toEqual({
    code: "CROSSDESK_UNAVAILABLE",
    message: "桌面组件无法启动，请检查本机授权、组件来源和运行日志后重试",
  });
});

test("Agent-created browser tabs keep the user close control disabled", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain('t.createdBy === "agent"');
  expect(source).toContain('disabled={!controlled || activePath!==path || t.createdBy === "agent"}');
});

test("Operator terminal activity keeps only projected tool and Machine events", () => {
  const tool = operatorTerminalActivityItem({ id: "1", seq: 1, kind: "operator.machine.exec.finished", at: "2026-12-27T00:00:00Z", data: {
    name: "build", status: "completed", output: "ok",
  } });
  const ignored = operatorTerminalActivityItem({ id: "2", seq: 2, kind: "operator.session.raw", at: "2026-12-27T00:00:01Z", data: { metadata: { private: true } } });
  expect(tool?.kind).toBe("operator.machine.exec.finished");
  expect(ignored).toBeUndefined();
  expect(mergeOperatorTerminalActivity([], tool ? [tool] : [])).toEqual([tool]);
});

test("Machine browse exposes a page-level Foreman reference action", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain('kind: "browser_page"');
  expect(source).toContain("<AskForemanButton compact reference={pageReference}");
  expect(source).toContain('tr(locale, "Machine浏览")');
  expect(source).toContain('"接管设备"');
});
