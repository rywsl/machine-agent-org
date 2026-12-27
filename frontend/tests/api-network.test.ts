import { expect, test } from "bun:test";
import { ApiError, api, subscribeToEvents } from "../src/api";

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

test("event-stream network failures report an offline state", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as typeof globalThis & { window?: unknown }).window;
  const errors: Array<{ offline?: boolean; status?: number }> = [];
  globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
  (globalThis as typeof globalThis & { window: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout; localStorage: Storage } }).window = {
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null } as Storage,
  };
  const close = subscribeToEvents(() => undefined, detail => errors.push(detail ?? {}));
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(errors[0]).toEqual({ offline: true, status: undefined });
  } finally {
    close();
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as typeof globalThis & { window?: unknown }).window;
    else (globalThis as typeof globalThis & { window: unknown }).window = originalWindow;
  }
});
