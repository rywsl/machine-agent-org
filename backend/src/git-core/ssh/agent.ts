import { sshErrorCodes, SshTransportError } from "./errors";
import { connect, type Socket } from "node:net";

export type SshAgentIdentity = { blob: Uint8Array; comment: string; fingerprint: string };

export interface SshAgentChannel {
  request(payload: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
  close?(): Promise<void>;
}

export type SocketSshAgentChannelOptions = {
  /** Unix SSH_AUTH_SOCK path or a Windows named-pipe path. */
  path: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

/** Length-prefixed SSH agent channel backed by a Unix socket or Windows named pipe. */
export class SocketSshAgentChannel implements SshAgentChannel {
  private closed = false;
  constructor(private readonly options: SocketSshAgentChannelOptions) {
    if (!options.path || options.path.length > 4096) throw new SshTransportError(sshErrorCodes.agentUnavailable, "SSH agent endpoint is invalid");
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new SshTransportError(sshErrorCodes.agentUnavailable, "SSH agent timeout is invalid");
    }
  }

  async request(payload: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.closed) throw new SshTransportError(sshErrorCodes.agentUnavailable, "SSH agent channel is closed");
    if (payload.byteLength > 16 * 1024 * 1024) throw new SshTransportError(sshErrorCodes.agentFailure, "SSH agent request is too large");
    signal?.throwIfAborted();
    const frame = Buffer.alloc(4 + payload.byteLength);
    frame.writeUInt32BE(payload.byteLength, 0);
    Buffer.from(payload).copy(frame, 4);
    const maxResponse = this.options.maxResponseBytes ?? 16 * 1024 * 1024;
    return new Promise<Uint8Array>((resolve, reject) => {
      let socket: Socket | undefined;
      let settled = false;
      let response = Buffer.alloc(0);
      let expected: number | undefined;
      let abort: (() => void) | undefined;
      const finish = (error?: unknown, value?: Uint8Array) => {
        if (settled) return;
        settled = true;
        if (abort) signal?.removeEventListener("abort", abort);
        socket?.removeAllListeners();
        socket?.destroy();
        if (error) reject(error);
        else resolve(value ?? new Uint8Array());
      };
      const fail = (message: string, code: string = sshErrorCodes.agentFailure) => finish(new SshTransportError(code, message));
      const consume = (chunk: Buffer) => {
        response = Buffer.concat([response, chunk]);
        if (response.length > maxResponse + 4) return fail("SSH agent response is too large");
        if (expected === undefined && response.length >= 4) {
          const length = response.readUInt32BE(0);
          if (length > maxResponse) return fail("SSH agent response is too large");
          expected = length;
        }
        if (expected !== undefined && response.length >= expected + 4) {
          if (response.length !== expected + 4) return fail("SSH agent response has trailing data");
          finish(undefined, response.subarray(4));
        }
      };
      abort = () => {
        socket?.destroy();
        finish(new DOMException("The operation was aborted", "AbortError"));
      };
      if (signal) signal.addEventListener("abort", abort, { once: true });
      socket = connect({ path: this.options.path });
      const timeoutMs = this.options.timeoutMs ?? 10_000;
      socket.setTimeout(timeoutMs, () => fail("SSH agent request timed out", sshErrorCodes.agentUnavailable));
      socket.once("error", () => fail("SSH agent is unavailable", sshErrorCodes.agentUnavailable));
      socket.once("close", () => {
        if (!settled) fail("SSH agent closed before replying", sshErrorCodes.agentFailure);
      });
      socket.on("data", consume);
      socket.once("connect", () => {
        if (!settled && !socket!.write(frame)) socket!.once("drain", () => undefined);
      });
    });
  }

  async close(): Promise<void> { this.closed = true; }
}

export function localSshAgentChannel(path: string | undefined, options: Omit<SocketSshAgentChannelOptions, "path"> = {}): SocketSshAgentChannel {
  if (!path || /[\0\r\n]/.test(path) || (process.platform === "win32"
    ? !/^\\\\\.\\pipe\\[A-Za-z0-9][A-Za-z0-9_.-]*$/i.test(path) : !/^\/[^/]/.test(path))) {
    throw new SshTransportError(sshErrorCodes.agentUnavailable, "SSH agent endpoint is unavailable");
  }
  return new SocketSshAgentChannel({ ...options, path });
}

export function createSshAgentChannelFromEnvironment(options: Omit<SocketSshAgentChannelOptions, "path"> & { path?: string } = {}): SocketSshAgentChannel {
  const path = options.path ?? process.env.MAO_GIT_SSH_AGENT_PATH ?? (process.platform === "win32" ? undefined : process.env.SSH_AUTH_SOCK);
  return localSshAgentChannel(path, options);
}

function wire(value: Uint8Array | string) {
  const bytes = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
  const result = Buffer.alloc(4 + bytes.length);
  result.writeUInt32BE(bytes.length, 0);
  bytes.copy(result, 4);
  return result;
}

function readWire(input: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 4 > input.length) throw new SshTransportError(sshErrorCodes.agentFailure, "truncated SSH agent response");
  const length = input.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (end > input.length) throw new SshTransportError(sshErrorCodes.agentFailure, "invalid SSH agent response");
  return { value: input.subarray(start, end), next: end };
}

export class SshAgentClient {
  constructor(private readonly channel: SshAgentChannel) {}

  async identities(signal?: AbortSignal): Promise<SshAgentIdentity[]> {
    const response = Buffer.from(await this.channel.request(Buffer.from([11]), signal));
    if (response[0] === 5) throw new SshTransportError(sshErrorCodes.agentFailure, "SSH agent refused identities request");
    if (response[0] !== 12 || response.length < 5) throw new SshTransportError(sshErrorCodes.agentFailure, "invalid SSH agent identities response");
    const count = response.readUInt32BE(1);
    const result: SshAgentIdentity[] = [];
    let offset = 5;
    for (let index = 0; index < count; index++) {
      const blob = readWire(response, offset); offset = blob.next;
      const comment = readWire(response, offset); offset = comment.next;
      const fingerprint = await import("node:crypto").then(({ createHash }) => "SHA256:" + createHash("sha256").update(blob.value).digest("base64").replace(/=+$/, ""));
      result.push({ blob: new Uint8Array(blob.value), comment: comment.value.toString("utf8"), fingerprint });
    }
    if (offset !== response.length) throw new SshTransportError(sshErrorCodes.agentFailure, "trailing SSH agent identity data");
    return result;
  }

  async sign(identity: SshAgentIdentity, data: Uint8Array, flags = 0, signal?: AbortSignal): Promise<Uint8Array> {
    const request = Buffer.concat([Buffer.from([13]), wire(identity.blob), wire(data), Buffer.from([flags >> 24, flags >> 16, flags >> 8, flags])]);
    const response = Buffer.from(await this.channel.request(request, signal));
    if (response[0] === 5) throw new SshTransportError(sshErrorCodes.agentFailure, "SSH agent refused signing request");
    if (response[0] !== 14) throw new SshTransportError(sshErrorCodes.agentFailure, "invalid SSH agent signature response");
    const signature = readWire(response, 1);
    if (signature.next !== response.length) throw new SshTransportError(sshErrorCodes.agentFailure, "trailing SSH agent signature data");
    return new Uint8Array(signature.value);
  }

  async close() { await this.channel.close?.(); }
}
