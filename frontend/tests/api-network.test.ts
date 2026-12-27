import { expect, test } from "bun:test";
import { ApiError, api } from "../src/api";

test("API network failures use the localized local-service message", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
  try {
    await expect(api("/api/web/bootstrap")).rejects.toMatchObject({
      name: "ApiError",
      status: 0,
      message: "无法连接本地服务",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("API aborts remain aborts instead of becoming offline errors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))) as typeof fetch;
  try {
    await expect(api("/api/web/bootstrap")).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("network failures are represented by ApiError for callers that need connection state", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error("network unavailable"))) as typeof fetch;
  try {
    await api("/api/web/bootstrap");
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
