import { expect, test } from "bun:test";
import { dependencyHealthText, operationFeedback, operationStateText, statusText } from "../components/interactive-interface-dashboard";
import { readInterfaceUiManifest } from "../components/interactive-interface-dashboard";

test("interactive interface dashboard localizes lifecycle and dependency states", () => {
  expect(statusText("ready")).toBe("就绪");
  expect(statusText("stopped")).toBe("已停止");
  expect(dependencyHealthText("ready")).toBe("就绪");
  expect(dependencyHealthText("rebind_required")).toBe("需要重新绑定");
});

test("interactive interface dashboard exposes receipt and uncertainty feedback", () => {
  expect(operationStateText("accepted")).toContain("等待回执");
  expect(operationStateText("cancelled")).toBe("已取消");
  expect(operationFeedback({ state: "unknown", receiptId: "request-1", errorCode: "MACHINE_OPERATION_UNKNOWN" }))
    .toBe("结果未知，需要对账 · 回执 request-1 · 错误 MACHINE_OPERATION_UNKNOWN");
});

test("generic surface renders only published manifest slots by default", () => {
  const manifest = readInterfaceUiManifest({});
  expect(manifest.profile).toBe("custom");
  expect(manifest.sections).toHaveLength(0);
  expect(manifest.actions).toHaveLength(0);
  expect(manifest.context).toEqual({});
  const published = readInterfaceUiManifest({ uiManifest: {
    profile: "assistant",
    sections: [{ id: "welcome", title: "欢迎", content: { message: "hello" } }],
    actions: [{ id: "refresh", label: "刷新", operation: "refresh" }],
  } });
  expect(published.profile).toBe("assistant");
  expect(published.sections[0]?.id).toBe("welcome");
  expect(published.actions[0]?.operation).toBe("refresh");
});
