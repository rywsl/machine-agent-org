import { createHash } from "node:crypto";
import type { GitRemote, GitSshSigner, SshHostKeyPolicy } from "./git-credentials";
import { TcpSshSessionFactory, type SshExecDuplexResult, type SshSession, type SshSessionFactory } from "./git-core/ssh/client";
export type { SshSessionFactory } from "./git-core/ssh/client";
import { sshErrorCodes, SshTransportError } from "./git-core/ssh/errors";
import { SystemClock } from "./legacy/foundation";

export type SshCoreHostKeyPin = {
  host: string;
  port: number;
  algorithm: "ssh-ed25519" | "ssh-rsa";
  fingerprint: string;
};

export type SshCoreConnection = {
  host: string;
  port: number;
  user: string;
  credentialRef: string;
  hostKeyPin: SshCoreHostKeyPin;
  algorithms?: readonly string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
};

export type SshCoreLease = { leaseToken: string; generation: number };
export type SshCoreRequest = { requestId: string; lease: SshCoreLease };
export type SshCoreCredentialResolver = (credentialRef: string) => Promise<GitSshSigner>;

export type SshTypedOperation = {
  operation: string;
  executable: string;
  args: readonly string[];
  effect: "read" | "write";
  timeoutMs?: number;
  maxOutputBytes?: number;
};

export type SshCoreReceipt = {
  requestId: string;
  operation: string;
  host: string;
  port: number;
  hostKeyFingerprint: string;
  generation: number;
  leaseToken: string;
  status: "completed" | "failed" | "unknown_effect";
  resultDigest?: string;
  errorCode?: string;
  createdAt: string;
};

export type SshCoreResult<T> = { value: T; receipt: SshCoreReceipt };

export class SshCoreError extends Error {
  constructor(readonly code: string, message: string, readonly unknownEffect = false) {
    super(message);
    this.name = "SshCoreError";
  }
}

function fingerprint(blob: Uint8Array): string {
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

function validRef(value: string): boolean {
  return /^vault:\/\/[A-Za-z0-9._:/-]+$/.test(value);
}

function validPath(value: string): boolean {
  return /^\/[A-Za-z0-9._/-]+$/.test(value) && !value.split("/").some(part => part === "." || part === ".." || part.startsWith("-"));
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function commandFor(operation: SshTypedOperation): string {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(operation.operation)) throw new SshCoreError(sshErrorCodes.commandInvalid, "SSH operation identifier is invalid");
  const executable = operation.executable.split("/").at(-1) ?? operation.executable;
  const allowedExecutables = new Set(["cat", "df", "find", "free", "git", "hostname", "journalctl", "mkdir", "mv", "openssl", "sha256sum", "ss", "stat", "systemctl", "uname"]);
  if (!allowedExecutables.has(executable) || !/^[A-Za-z0-9._/-]+$/.test(operation.executable) || operation.executable.includes("..")) {
    throw new SshCoreError(sshErrorCodes.commandInvalid, "SSH operation executable is invalid");
  }
  if (operation.args.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw new SshCoreError(sshErrorCodes.commandInvalid, "SSH operation argument is invalid");
  }
  return [operation.executable, ...operation.args.map(quote)].join(" ");
}

function digest(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function makePolicy(pin: SshCoreHostKeyPin, algorithms: readonly string[] = []): SshHostKeyPolicy {
  return {
    async allowed(host, port, algorithm, blob) {
      if (host !== pin.host || port !== pin.port) throw new SshTransportError(sshErrorCodes.hostKeyUnknown, "SSH host key is not pinned for this host");
      if (algorithm !== pin.algorithm || fingerprint(blob) !== pin.fingerprint) throw new SshTransportError(sshErrorCodes.hostKeyChanged, "SSH host key changed");
      if (algorithms.length && !algorithms.includes(algorithm)) throw new SshTransportError(sshErrorCodes.unsupported, "SSH host key algorithm is not allowed");
      return true;
    },
  };
}

function remote(connection: SshCoreConnection): GitRemote {
  return { protocol: "ssh", host: connection.host, port: connection.port, user: connection.user, repositoryPath: "/mao", canonical: `ssh://${connection.user}@${connection.host}:${connection.port}/mao` };
}

export type SshCoreOptions = {
  resolveCredential: SshCoreCredentialResolver;
  factory?: SshSessionFactory;
  now?: () => string;
  validateLease?: (lease: SshCoreLease) => Promise<void> | void;
};

/** Shared native-free SSH implementation for Git SSH and SSH Machines.
 * Callers receive typed operations and cannot submit an arbitrary shell string. */
export class SshCore {
  private readonly factory: SshSessionFactory;
  private readonly now: () => string;

  constructor(private readonly options: SshCoreOptions) {
    this.factory = options.factory ?? new TcpSshSessionFactory();
    const clock = new SystemClock();
    this.now = options.now ?? (() => clock.now().toISOString());
  }

  async connect(connection: SshCoreConnection, request: SshCoreRequest, signal?: AbortSignal): Promise<SshCoreSession> {
    if (!validRef(connection.credentialRef)) throw new SshCoreError("SSH_CREDENTIAL_REF_INVALID", "SSH credential must be a Vault reference");
    if (!request.requestId || !request.lease.leaseToken || !Number.isSafeInteger(request.lease.generation) || request.lease.generation < 0) throw new SshCoreError("SSH_REQUEST_INVALID", "SSH request and lease are required");
    if (connection.host !== connection.hostKeyPin.host || connection.port !== connection.hostKeyPin.port) throw new SshCoreError(sshErrorCodes.hostKeyUnknown, "SSH host key pin does not match target");
    await this.options.validateLease?.(request.lease);
    const signer = await this.options.resolveCredential(connection.credentialRef);
    try {
      const session = await this.factory.connect(remote(connection), signer, makePolicy(connection.hostKeyPin, connection.algorithms), signal);
      return new SshCoreSession(session, signer, connection, request, this.options, this.now);
    } catch (error) {
      await signer.close().catch(() => undefined);
      throw error;
    }
  }
}

export class SshCoreSession {
  private closed = false;
  private readonly abort = new AbortController();
  private readonly active = new Set<AbortController>();

  constructor(private readonly session: SshSession, private readonly signer: GitSshSigner, private readonly connection: SshCoreConnection,
    private readonly request: SshCoreRequest, private readonly options: SshCoreOptions, private readonly now: () => string) {}

  private async guard(): Promise<void> {
    if (this.closed) throw new SshCoreError("SSH_SESSION_CLOSED", "SSH session is closed");
    await this.options.validateLease?.(this.request.lease);
  }

  private receipt(operation: string, status: SshCoreReceipt["status"], result?: Uint8Array, error?: unknown): SshCoreReceipt {
    return { requestId: this.request.requestId, operation, host: this.connection.host, port: this.connection.port,
      hostKeyFingerprint: this.connection.hostKeyPin.fingerprint, generation: this.request.lease.generation, leaseToken: this.request.lease.leaseToken,
      status, ...(result ? { resultDigest: digest(result) } : {}), ...(error instanceof SshCoreError ? { errorCode: error.code } : {}), createdAt: this.now() };
  }

  async typedExec(operation: SshTypedOperation, signal?: AbortSignal): Promise<SshCoreResult<Uint8Array>> {
    await this.guard();
    const command = commandFor(operation);
    const controller = new AbortController();
    this.active.add(controller);
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      const result = await this.session.execDuplex(command, { signal: controller.signal, timeoutMs: operation.timeoutMs ?? this.connection.timeoutMs, maxOutputBytes: operation.maxOutputBytes ?? this.connection.maxOutputBytes ?? 64 * 1024 * 1024 });
      if (result.exitStatus !== 0) throw new SshCoreError("SSH_OPERATION_FAILED", `SSH operation exited with status ${result.exitStatus}`);
      const output = result.stdout;
      return { value: output, receipt: this.receipt(operation.operation, "completed", output) };
    } catch (error) {
      const unknown = error instanceof Error && /closed|disconnect|timeout/i.test(error.message);
      throw new SshCoreError(unknown ? "SSH_UNKNOWN_EFFECT" : "SSH_OPERATION_FAILED", error instanceof Error ? error.message : "SSH operation failed", unknown);
    } finally { this.active.delete(controller); signal?.removeEventListener("abort", forwardAbort); }
  }

  async upload(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<SshCoreResult<{ bytes: number; digest: string }>> {
    await this.guard();
    if (!validPath(path)) throw new SshCoreError("SSH_PATH_INVALID", "SSH upload path is invalid");
    const temp = `${path}.mao-upload-${this.request.requestId.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
    const command = `cat > ${quote(temp)} && mv -f ${quote(temp)} ${quote(path)}`;
    const controller = new AbortController();
    this.active.add(controller);
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      const result: SshExecDuplexResult = await this.session.execDuplex(command, { stdin: bytes, signal: controller.signal, timeoutMs: this.connection.timeoutMs, maxOutputBytes: this.connection.maxOutputBytes ?? 64 * 1024 });
      if (result.exitStatus !== 0) throw new SshCoreError("SSH_UPLOAD_FAILED", "SSH upload failed");
      const value = { bytes: bytes.byteLength, digest: digest(bytes) };
      return { value, receipt: this.receipt("upload", "completed", bytes) };
    } catch (error) {
      if (error instanceof SshCoreError) throw error;
      throw new SshCoreError("SSH_UNKNOWN_EFFECT", error instanceof Error ? error.message : "SSH upload effect is unknown", true);
    } finally { this.active.delete(controller); signal?.removeEventListener("abort", forwardAbort); }
  }

  async download(path: string, signal?: AbortSignal): Promise<SshCoreResult<Uint8Array>> {
    if (!validPath(path)) throw new SshCoreError("SSH_PATH_INVALID", "SSH download path is invalid");
    const result = await this.typedExec({ operation: "download", executable: "cat", args: [path], effect: "read", timeoutMs: this.connection.timeoutMs, maxOutputBytes: this.connection.maxOutputBytes }, signal);
    return result;
  }

  async cancel(): Promise<void> {
    this.abort.abort();
    for (const controller of this.active) controller.abort();
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.session.close();
    await this.signer.close().catch(() => undefined);
  }
}
