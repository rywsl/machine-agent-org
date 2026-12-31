import workerSource from "./crossdesk-library-worker.mjs" with { type: "text" };
import { FactoryError } from "./legacy/errors";
import { randomUuid } from "./legacy/foundation";

const unavailable = () => new FactoryError("CROSSDESK_UNAVAILABLE", "此桌面连接已失效或未获授权");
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

/** Each native handle lives on a dedicated thread, including creation and teardown.
 * Embed the worker so a compiled Bun executable needs no companion script. */
export function startCrossDeskLibrary(path: string, sessionKey = randomUuid(), target = randomUuid()): NativeDesktopPipe {
  let worker: Worker | undefined;
  let url: string | undefined;
  let closed = false;
  let writes: Promise<void> = Promise.resolve();
  let finishExit!: () => void;
  const exited = new Promise<never>(resolve => { finishExit = () => resolve(undefined as never); });
  let pending: { resolve(reply: NativeDesktopReply): void; reject(error: Error): void } | undefined;
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  let shuttingDown = false;

  function finish() {
    if (shutdownTimer) {
      clearTimeout(shutdownTimer);
      shutdownTimer = undefined;
    }
    closed = true;
    shuttingDown = true;
    pending?.reject(unavailable());
    pending = undefined;
    const active = worker;
    worker = undefined;
    active?.terminate();
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    finishExit();
  }

  function requestShutdown() {
    const active = worker;
    if (!active) return finish();
    try {
      // The worker performs destroy and closes both FFI handles before it
      // acknowledges this message. Keep a bounded escape hatch for a worker
      // that has already faulted or is stuck inside native code.
      active.postMessage(null);
      shutdownTimer = setTimeout(finish, 1500);
    } catch {
      finish();
    }
  }

  function start() {
    const source = new Blob([workerSource, '\nimport * as ffi from "bun:ffi"; serveCrossDeskLibrary(ffi);'],
      { type: "application/javascript" });
    url = URL.createObjectURL(source);
    worker = new Worker(url);
    worker.onerror = () => {
      if (shuttingDown) return finish();
      closed = true;
      shuttingDown = true;
      pending?.reject(unavailable());
      pending = undefined;
      requestShutdown();
    };
    worker.onmessageerror = () => {
      if (shuttingDown) return finish();
      closed = true;
      shuttingDown = true;
      pending?.reject(unavailable());
      pending = undefined;
      requestShutdown();
    };
    worker.addEventListener("close", () => {
      if (shuttingDown) finish();
      else {
        closed = true;
        shuttingDown = true;
        finish();
      }
    });
    worker.onmessage = ({data}) => {
      if (data === "closed") return finish();
      // close() rejects the caller immediately, while the native request that
      // is already running is still allowed to drain before the queued null
      // shutdown message reaches the worker. Ignore that late reply and wait
      // for the worker's explicit closed acknowledgement.
      if (!pending) return shuttingDown ? undefined : finish();
      const current = pending;
      pending = undefined;
      if (!data) current.reject(unavailable());
      else current.resolve(data);
    };
    return worker;
  }

  function close() {
    if (!closed && !shuttingDown) {
      closed = true;
      shuttingDown = true;
      pending?.reject(unavailable());
      pending = undefined;
      // FIFO shutdown lets a running native call finish before destroy.
      // Queued JS requests will see closed and cannot reach the handle.
      requestShutdown();
    }
    return exited;
  }

  function request(message: Record<string, unknown>): Promise<NativeDesktopReply> {
    if (closed) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      // The writes chain permits one in-flight request per handle. The worker
      // completes each synchronous FFI call before reading the next message.
      pending = { resolve, reject };
      try { (worker ?? start()).postMessage({path,message}); }
      catch {
        pending = undefined;
        reject(unavailable());
        void close();
      }
    });
  }

  return {
    exited,
    close,
    send(op, args) {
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
