import { createHash } from "node:crypto";
import type { GitRemote, GitSshSigner, SshHostKeyPolicy } from "./git-credentials";
import { TcpSshSessionFactory, type SshExecDuplexResult, type SshSession, type SshSessionFactory } from "./git-core/ssh/client";
export type { SshSessionFactory } from "./git-core/ssh/client";
import { sshErrorCodes, SshTransportError } from "./git-core/ssh/errors";
import { SystemClock } from "./legacy/foundation";
import { remoteFrameDelta } from "./ssh-perf";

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
  /** Host-selected deployment directory. No caller-provided paths escape it. */
  remoteRoot?: string;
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

export function validSshRoot(path: string): boolean {
  return path.length <= 1024 && /^\/(?:[A-Za-z0-9_.][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(path)
    && !path.split("/").some(part => part === "." || part === "..");
}
function checkedPath(root: string, path: string): string {
  if (!validSshRoot(root) || typeof path !== "string" || !path.startsWith(root + "/") || !validSshRoot(path)) {
    throw new SshCoreError("SSH_PATH_INVALID", "SSH path is outside the deployment directory");
  }
  // The host provisions root privately. Grant at most one release directory
  // and its two immutable objects. Never follow a symlink out of that directory.
  const relative = path.slice(root.length + 1);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,239}(?:\/(?:bundle|manifest))?$/.test(relative)) {
    throw new SshCoreError("SSH_PATH_INVALID", "SSH path is invalid");
  }
  return `'${path}'`;
}
function pathGuard(root: string, path: string): string {
  const parent = path.slice(0, path.lastIndexOf("/"));
  return `[ ! -L '${root}' ] && [ ! -L '${parent}' ] && [ ! -L ${checkedPath(root, path)} ]`;
}

// SSH exec carries a command string on the wire. Only these exact templates
// are admitted. Merely allowlisting an executable would permit e.g. find -exec.
const checks = {
  health: ["uname", "-s"],
  inspect: ["uname", "-srmo"],
  system_version: ["uname", "-sr"],
  disk_usage: ["df", "-Pk", "/"],
  check_ssh_config: ["sha256sum", "/etc/ssh/sshd_config"],
  file_permissions: ["stat", "-c", "%a", "/etc/ssh/sshd_config"],
  memory: ["free", "-b"],
} as const;
export function sshReadOperation(operation: string): SshTypedOperation {
  if (!Object.hasOwn(checks, operation)) throw new SshCoreError("SSH_SKILL_UNAVAILABLE", "SSH_SKILL_UNAVAILABLE");
  const [executable, ...args] = checks[operation as keyof typeof checks];
  return { operation, executable, args, effect: "read" };
}

function commandFor(op: SshTypedOperation, root: string): string {
  if (Object.hasOwn(checks, op.operation)) {
    const expected = sshReadOperation(op.operation);
    if (op.effect === "read" && op.executable === expected.executable && JSON.stringify(op.args) === JSON.stringify(expected.args)) {
      return [expected.executable, ...expected.args.map(value => `'${value}'`)].join(" ");
    }
  }
  const [path, to] = op.args;
  if (op.operation === "perf.benchmark" && op.executable === "/usr/bin/python3" && op.effect === "read"
    && op.args.length === 2 && path?.endsWith("/bundle") && to && /^sha256:[a-f0-9]{64}$/.test(to)) {
    const file = checkedPath(root, path);
    return `${pathGuard(root, path)} && [ -f ${file} ] && /usr/bin/python3 -I -B -S -c '${remoteFrameDelta}' ${file} '${to.slice(7)}'`;
  }
  if (path && op.args.length === 1) {
    if (op.operation === "download" && op.effect === "read" && op.executable === "cat") return `${pathGuard(root, path)} && cat -- ${checkedPath(root, path)}`;
    if (op.operation === "stage" && op.effect === "write" && op.executable === "mkdir" && path.includes(".mao-stage-")) {
      return `${pathGuard(root, path)} && mkdir -m 700 -- ${checkedPath(root, path)}`;
    }
    if (op.operation === "digest" && op.effect === "read" && op.executable === "sha256sum") {
      return `${pathGuard(root, path)} && sha256sum -- ${checkedPath(root, path)}`;
    }
    if (op.operation === "size" && op.effect === "read" && op.executable === "stat") {
      return `${pathGuard(root, path)} && stat -c %s -- ${checkedPath(root, path)}`;
    }
  }
  if (path && to && op.args.length === 2 && op.operation === "publish" && op.effect === "write"
    && op.executable === "mv" && path.startsWith(to + ".mao-stage-") && !to.slice(root.length + 1).includes("/")) {
    const staged = checkedPath(root, path);
    const target = checkedPath(root, to);
    // GNU mv -n reports success even if the destination exists. Both the
    // disappearance of our stage and the final evidence are mandatory.
    return `${pathGuard(root, path)} && ${pathGuard(root, to)} && [ ! -e ${target} ] && mv -nT -- ${staged} ${target} && [ ! -e ${staged} ]`;
  }
  throw new SshCoreError(sshErrorCodes.commandInvalid, "SSH operation is not allowed");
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
    let signer: GitSshSigner;
    try { signer = await this.options.resolveCredential(connection.credentialRef); }
    catch { throw new SshCoreError("SSH_CREDENTIAL_UNAVAILABLE", "SSH_CREDENTIAL_UNAVAILABLE"); }
    try {
      const deadline = AbortSignal.timeout(connection.timeoutMs ?? 15_000);
      const session = await this.factory.connect(remote(connection), signer, makePolicy(connection.hostKeyPin, connection.algorithms),
        signal ? AbortSignal.any([signal, deadline]) : deadline);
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
    signal?.throwIfAborted();
    const command = commandFor(operation, this.connection.remoteRoot ?? "/srv/mao");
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
      if (error instanceof SshCoreError) throw error;
      const message = error instanceof Error ? error.message : "";
      const unknown = operation.effect === "write" && !/^SSH exec exited with status \d+$/.test(message);
      const code = unknown ? "SSH_UNKNOWN_EFFECT" : /timed out|timeout/i.test(message) ? "SSH_TIMEOUT"
        : /closed|disconnect/i.test(message) ? "SSH_DISCONNECTED" : "SSH_OPERATION_FAILED";
      throw new SshCoreError(code, code, unknown);
    } finally { this.active.delete(controller); signal?.removeEventListener("abort", forwardAbort); }
  }

  async upload(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<SshCoreResult<{ bytes: number; digest: string }>> {
    await this.guard();
    signal?.throwIfAborted();
    const root = this.connection.remoteRoot ?? "/srv/mao";
    const output = checkedPath(root, path);
    const temp = `'${path}.mao-upload-${this.request.requestId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64)}'`;
    const command = `umask 077 && set -C && ${pathGuard(root, path)} && [ ! -e ${output} ] && cat > ${temp} && mv -nT -- ${temp} ${output} && [ ! -e ${temp} ]`;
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
    try { await this.session.close(); }
    finally { await this.signer.close().catch(() => undefined); }
  }
}
