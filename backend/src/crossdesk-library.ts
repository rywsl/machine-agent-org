import { FactoryError } from "./legacy/errors";
import { randomUuid } from "./legacy/foundation";

const unavailable = () => new FactoryError("CROSSDESK_UNAVAILABLE", "此桌面连接已失效或未获授权");
const maxReplyBytes = 96 * 1024 * 1024;

type NativeSymbols = {
  mao_computer_use_runtime_create: (bind: string) => unknown;
  mao_computer_use_runtime_request: (handle: unknown, request: string) => unknown;
  mao_computer_use_runtime_free_response: (response: unknown) => void;
  mao_computer_use_runtime_destroy: (handle: unknown) => void;
};
type NativeLibrary = { symbols: NativeSymbols; close(): void };
export type NativeDesktopReply = Record<string, unknown> & { ok: boolean; epoch?: number };
export type NativeDesktopPipe = {
  send(op: string, args: Record<string, unknown>): Promise<NativeDesktopReply>;
  close(): Promise<void>;
  exited: Promise<never>;
  setApplicationProvider?: (handler: (request: Record<string, unknown>) => Promise<Record<string, unknown>>) => void;
};

/** Convert a bounded Host diagnostic into the MAO stable error-code space. */
export function crossDeskHostErrorCode(raw: string): string {
  const token = raw.trim().split(":", 1)[0].replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
  if (!token) return "CROSSDESK_UNAVAILABLE";
  return `CROSSDESK_${token}`.slice(0, 96);
}

export function crossDeskHostError(raw: unknown): FactoryError {
  const value = typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 256) : "host_operation_failed";
  return new FactoryError(crossDeskHostErrorCode(value), value, {hostError:value});
}

function parseReply(value: string): NativeDesktopReply {
  if (typeof value !== "string" || value.length === 0 || value.length > maxReplyBytes) throw unavailable();
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw unavailable(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw unavailable();
  const reply = parsed as Record<string, unknown>;
  if (typeof reply.ok !== "boolean") throw unavailable();
  if (reply.epoch !== undefined && !Number.isSafeInteger(reply.epoch)) throw unavailable();
  return reply as NativeDesktopReply;
}

/** Load the production MAO shared library through the stable C ABI. */
export function startCrossDeskLibrary(path: string, sessionKey = randomUuid(), target = randomUuid()): NativeDesktopPipe {
  let library: NativeLibrary | undefined;
  let handle: unknown;
  let closed = false;
  let closing: Promise<void> | undefined;
  let resolveExit: (() => void) | undefined;
  let writes: Promise<void> = Promise.resolve();
  const exited = new Promise<never>(resolve => { resolveExit = () => resolve(undefined as never); });
  let loadPromise: Promise<NativeLibrary> | undefined;
  let readCString: ((pointer: unknown) => string) | undefined;

  const load = async () => {
    if (library) return library;
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try {
        const ffi = await import("bun:ffi");
        readCString = ffi.CString as unknown as (pointer: unknown) => string;
        const loaded = ffi.dlopen(path, {
          mao_computer_use_runtime_create: { args: ["cstring"], returns: "ptr" },
          mao_computer_use_runtime_request: { args: ["ptr", "cstring"], returns: "ptr" },
          mao_computer_use_runtime_free_response: { args: ["ptr"], returns: "void" },
          mao_computer_use_runtime_destroy: { args: ["ptr"], returns: "void" },
        }) as unknown as NativeLibrary;
        for (const symbol of ["mao_computer_use_runtime_create", "mao_computer_use_runtime_request", "mao_computer_use_runtime_free_response", "mao_computer_use_runtime_destroy"])
          if (typeof (loaded.symbols as Record<string, unknown>)[symbol] !== "function") throw unavailable();
        library = loaded;
        return loaded;
      } catch { throw unavailable(); }
    })();
    try { return await loadPromise; } finally { loadPromise = undefined; }
  };

  const request = async (message: Record<string, unknown>) => {
    if (closed) throw unavailable();
    const native = await load();
    const encoded = JSON.stringify(message);
    if (encoded.length > 256 * 1024) throw unavailable();
    if (!handle) {
      if (message.op !== "bind") throw unavailable();
      try { handle = native.symbols.mao_computer_use_runtime_create(encoded); } catch { throw unavailable(); }
      if (!handle) throw unavailable();
    }
    let response: unknown;
    try { response = native.symbols.mao_computer_use_runtime_request(handle, encoded); }
    catch { throw unavailable(); }
    if (!response) throw unavailable();
    let text: string;
    try { if (!readCString) throw unavailable(); text = readCString(response); }
    catch {
      try { native.symbols.mao_computer_use_runtime_free_response(response); } catch { /* The native buffer may already be released. */ }
      throw unavailable();
    }
    try { return parseReply(text); }
    finally { try { native.symbols.mao_computer_use_runtime_free_response(response); } catch { /* The native buffer may already be released. */ } }
  };

  const close = async () => {
    if (closing) return closing;
    closing = (async () => {
      if (closed) return;
      closed = true;
      try { if (handle && library) library.symbols.mao_computer_use_runtime_destroy(handle); } catch { /* The library may already have retired the handle. */ }
      handle = undefined;
      try { library?.close(); } catch { /* Closing an already retired library is harmless. */ }
      library = undefined;
      resolveExit?.();
    })();
    return closing;
  };
  return {
    exited,
    close,
    async send(op, args) {
      const next = writes.then(async () => {
        const reply = await request({ ...args, session: sessionKey, target, op });
        if (!reply.ok) {
          const code = typeof reply.code === "string" && /^[A-Z0-9_]{1,96}$/.test(reply.code) ? reply.code : undefined;
          throw code
            ? new FactoryError(code, typeof reply.error === "string" ? reply.error : code)
            : crossDeskHostError(reply.error);
        }
        return reply;
      });
      writes = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}
