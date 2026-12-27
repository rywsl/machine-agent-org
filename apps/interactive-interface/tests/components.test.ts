import { expect, test } from "bun:test";
import { dependencyHealthText, operationFeedback, operationStateText, statusText } from "../components/interactive-interface-dashboard";

test("interactive interface dashboard localizes lifecycle and dependency states", () => {
  expect(statusText("ready")).toBe("就绪");
  expect(statusText("stopped")).toBe("已停止");
  expect(dependencyHealthText("ready")).toBe("就绪");
  expect(dependencyHealthText("rebind_required")).toBe("需要重新绑定");
});

test("interactive interface dashboard exposes receipt and uncertainty feedback", () => {
  expect(operationStateText("accepted")).toContain("等待 Machine 回执");
  expect(operationStateText("cancelled")).toBe("已取消");
  expect(operationFeedback({ state: "unknown", receiptId: "request-1", errorCode: "MACHINE_OPERATION_UNKNOWN" }))
    .toBe("结果未知，需要对账 · 回执 request-1 · 错误 MACHINE_OPERATION_UNKNOWN");
});
