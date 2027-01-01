import {
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  getDiffieHellman,
  generateKeyPairSync,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { randomBytesForTransport } from "../../legacy/foundation";
import { connect, type Socket } from "node:net";
import type { GitRemote, GitSshSigner, SshHostKeyPolicy } from "../../git-credentials";
import { sshErrorCodes, SshTransportError } from "./errors";
import { decodeSshPacket, encodeSshPacket } from "./packet";
import { requireHostKey } from "./host-key";
import { readSshNameList, readSshString, sshMpint, sshNameList, sshString, sshU32 } from "./wire";

const MSG = {
  disconnect: 1,
  serviceRequest: 5,
  serviceAccept: 6,
  extInfo: 7,
  kexInit: 20,
  newKeys: 21,
  kexEcdhInit: 30,
  kexEcdhReply: 31,
  userauthRequest: 50,
  userauthFailure: 51,
  userauthSuccess: 52,
  publicKeyOk: 60,
  channelOpen: 90,
  channelOpenConfirmation: 91,
  channelOpenFailure: 92,
  channelWindowAdjust: 93,
  channelData: 94,
  channelExtendedData: 95,
  channelEof: 96,
  channelClose: 97,
  channelRequest: 98,
  channelSuccess: 99,
  channelFailure: 100,
} as const;

const MAX_PACKET = 1024 * 1024;
const SSH_BLOCK_SIZE = 16;
const SSH_MAC_SIZE = 32;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const DEFAULT_EXEC_OUTPUT_BYTES = 64 * 1024 * 1024;
const SSH_CHANNEL_DATA_LIMIT = 32 * 1024;

type CryptoKeys = {
  ivC2S: Buffer;
  ivS2C: Buffer;
  keyC2S: Buffer;
  keyS2C: Buffer;
  macC2S: Buffer;
  macS2C: Buffer;
};

type CryptoDirection = {
  cipher: ReturnType<typeof createCipheriv>;
  mac: Buffer;
};

type PendingEncryptedPacket = {
  packetLength: number;
  plainPrefix: Buffer;
  remainingCipherBytes: number;
};

export type SshTcpSessionOptions = {
  clientVersion?: string;
  connectTimeoutMs?: number;
};

export type SshExecStdin = Uint8Array | AsyncIterable<Uint8Array>;
export type SshExecOutputCallback = (chunk: Uint8Array) => void | Promise<void>;

export type SshExecDuplexOptions = {
  stdin?: SshExecStdin;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  onStdout?: SshExecOutputCallback;
  /** Release a duplex request generator if the peer closes before advertising refs. */
  onStdoutEnd?: () => void;
  onStderr?: SshExecOutputCallback;
};

export type SshExecDuplexResult = {
  stdout: Uint8Array;
  stderr: Uint8Array;
  exitStatus: number;
};

/** A TCP SSH wire connection with no dependency on a native SSH executable. */
class SocketConnection {
  private buffer = Buffer.alloc(0);
  private packetMode = false;
  private waiters: Array<(value: Buffer) => void> = [];
  private dataWaiters: Array<() => void> = [];
  private queue: Buffer[] = [];
  private error?: Error;
  private outbound?: CryptoDirection;
  private inbound?: CryptoDirection;
  private pendingEncrypted?: PendingEncryptedPacket;
  private sequenceIn = 0;
  private sequenceOut = 0;

  private constructor(readonly socket: Socket) {
    socket.on("data", chunk => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
      const dataWaiters = this.dataWaiters.splice(0);
      for (const resolve of dataWaiters) resolve();
      if (this.packetMode) this.pumpSafely();
    });
    socket.on("error", error => {
      this.error = error;
      this.pumpSafely();
      const dataWaiters = this.dataWaiters.splice(0);
      for (const resolve of dataWaiters) resolve();
    });
    socket.on("close", () => {
      if (!this.error) this.error = new Error("SSH connection closed");
      this.pumpSafely();
      const dataWaiters = this.dataWaiters.splice(0);
      for (const resolve of dataWaiters) resolve();
    });
  }

  static async connect(host: string, port: number, timeoutMs = 15_000, signal?: AbortSignal): Promise<SocketConnection> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host, port });
      let settled = false;
      const abort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.destroy();
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        signal?.removeEventListener("abort", abort);
        reject(new SshTransportError(sshErrorCodes.protocol, "SSH connection timed out"));
      }, timeoutMs);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        resolve(new SocketConnection(socket));
      });
      socket.once("error", error => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        reject(error);
      });
      if (signal) {
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
      }
    });
  }

  async readIdentification(signal?: AbortSignal): Promise<string> {
    for (;;) {
      signal?.throwIfAborted();
      const end = this.buffer.indexOf("\r\n");
      if (end >= 0) {
        const line = this.buffer.subarray(0, end).toString("ascii");
        this.buffer = this.buffer.subarray(end + 2);
        if (!line.startsWith("SSH-2.0-") && !line.startsWith("SSH-1.99-")) continue;
        this.packetMode = true;
        this.pumpSafely();
        return line;
      }
      if (this.buffer.length > 8192) throw new SshTransportError(sshErrorCodes.protocol, "SSH server identification is too long");
      await this.waitForData(signal);
    }
  }

  async writeIdentification(version: string): Promise<void> {
    await this.writeRaw(Buffer.from(version + "\r\n", "ascii"));
  }

  enableOutbound(keys: CryptoKeys): void {
    if (this.outbound) throw new SshTransportError(sshErrorCodes.protocol, "SSH outbound cipher already enabled");
    this.outbound = {
      cipher: createCipheriv("aes-128-ctr", keys.keyC2S, keys.ivC2S),
      mac: keys.macC2S,
    };
  }

  enableInbound(keys: CryptoKeys): void {
    if (this.inbound) throw new SshTransportError(sshErrorCodes.protocol, "SSH inbound cipher already enabled");
    this.inbound = {
      cipher: createCipheriv("aes-128-ctr", keys.keyS2C, keys.ivS2C),
      mac: keys.macS2C,
    };
    this.pumpSafely();
  }

  private async waitForData(signal?: AbortSignal): Promise<void> {
    if (this.error) throw this.error;
    await new Promise<void>((resolve, reject) => {
      let abort: (() => void) | undefined;
      const done = () => {
        if (abort) signal?.removeEventListener("abort", abort);
        resolve();
      };
      if (signal) {
        abort = () => {
          const index = this.dataWaiters.indexOf(done);
          if (index >= 0) this.dataWaiters.splice(index, 1);
          reject(new DOMException("The operation was aborted", "AbortError"));
        };
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
      }
      this.dataWaiters.push(done);
    });
    if (this.error && !this.buffer.length) throw this.error;
  }

  private deliver(packet: Buffer): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(packet);
    else this.queue.push(packet);
  }

  private pumpSafely(): void {
    try {
      this.pump();
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
      while (this.waiters.length) this.waiters.shift()!(Buffer.alloc(0));
    }
  }

  private pump(): void {
    for (;;) {
      if (this.error) {
        while (this.waiters.length) this.waiters.shift()!(Buffer.alloc(0));
        return;
      }
      if (!this.inbound) {
        const decoded = decodeSshPacket(this.buffer);
        if (!decoded) return;
        this.buffer = decoded.rest;
        this.sequenceIn += 1;
        this.deliver(decoded.packet.payload);
        if (!this.waiters.length) return;
        continue;
      }

      if (!this.pendingEncrypted) {
        if (this.buffer.length < SSH_BLOCK_SIZE) return;
        const firstCipher = this.buffer.subarray(0, SSH_BLOCK_SIZE);
        const plainPrefix = this.inbound.cipher.update(firstCipher);
        this.buffer = this.buffer.subarray(SSH_BLOCK_SIZE);
        const packetLength = plainPrefix.readUInt32BE(0);
        if (packetLength < 5 || packetLength > MAX_PACKET || (packetLength + 4) % SSH_BLOCK_SIZE !== 0) {
          this.error = new SshTransportError(sshErrorCodes.protocol, "invalid encrypted SSH packet length");
          continue;
        }
        this.pendingEncrypted = {
          packetLength,
          plainPrefix,
          remainingCipherBytes: packetLength + 4 - SSH_BLOCK_SIZE,
        };
      }

      const pending = this.pendingEncrypted;
      const required = pending.remainingCipherBytes + SSH_MAC_SIZE;
      if (this.buffer.length < required) return;
      const bodyCipher = this.buffer.subarray(0, pending.remainingCipherBytes);
      const mac = this.buffer.subarray(pending.remainingCipherBytes, required);
      const plain = Buffer.concat([pending.plainPrefix, this.inbound.cipher.update(bodyCipher)]);
      this.buffer = this.buffer.subarray(required);
      this.pendingEncrypted = undefined;
      const expected = createHmac("sha256", this.inbound.mac)
        .update(sshU32(this.sequenceIn))
        .update(plain)
        .digest();
      this.sequenceIn += 1;
      if (mac.length !== expected.length || !timingSafeEqual(expected, mac)) {
        this.error = new SshTransportError(sshErrorCodes.protocol, "SSH packet MAC verification failed");
        continue;
      }
      const paddingLength = plain[4]!;
      if (paddingLength < 4 || paddingLength >= pending.packetLength) {
        this.error = new SshTransportError(sshErrorCodes.protocol, "invalid encrypted SSH padding");
        continue;
      }
      this.deliver(plain.subarray(5, 4 + pending.packetLength - paddingLength));
      if (!this.waiters.length) return;
    }
  }

  async readPacket(): Promise<Buffer> {
    if (this.queue.length) return this.queue.shift()!;
    if (this.error) throw this.error;
    return new Promise((resolve, reject) => {
      this.waiters.push(value => {
        if (this.error) reject(this.error);
        else resolve(value);
      });
      this.pumpSafely();
    });
  }

  async writePacket(payload: Uint8Array): Promise<void> {
    let bytes: Buffer;
    if (!this.outbound) {
      bytes = encodeSshPacket(payload);
    } else {
      const plain = encodeSshPacket(payload, SSH_BLOCK_SIZE);
      const encrypted = this.outbound.cipher.update(plain);
      const mac = createHmac("sha256", this.outbound.mac)
        .update(sshU32(this.sequenceOut))
        .update(plain)
        .digest();
      bytes = Buffer.concat([encrypted, mac]);
    }
    this.sequenceOut += 1;
    await this.writeRaw(bytes);
  }

  private async writeRaw(bytes: Uint8Array): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.socket.write(bytes, error => error ? reject(error) : resolve());
    });
  }

  async close(): Promise<void> {
    this.socket.destroy();
  }
}

export class TcpSshSessionFactory {
  constructor(private readonly options: SshTcpSessionOptions = {}) {}

  async connect(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy, signal?: AbortSignal): Promise<SshSession> {
    if (remote.protocol !== "ssh") throw new SshTransportError(sshErrorCodes.protocol, "SSH remote required");
    const connection = await SocketConnection.connect(remote.host, remote.port, this.options.connectTimeoutMs, signal);
    const timeout = setTimeout(() => void connection.close(), this.options.connectTimeoutMs ?? 15_000);
    const abort = () => void connection.close();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await SshClientSession.open(connection, remote, signer, hostKeyPolicy, signal, this.options);
    } catch (error) {
      await connection.close();
      signal?.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
}

export class SshClientSession {
  private writeTail: Promise<void> = Promise.resolve();

  private constructor(
    private readonly connection: SocketConnection,
    private readonly sessionId: Buffer,
    private readonly channelId: number,
    private remoteChannel: number,
    private window = 2 ** 20,
    private remoteWindow = 0,
    private remoteMaxPacketSize = SSH_CHANNEL_DATA_LIMIT,
  ) {}

  static async open(
    connection: SocketConnection,
    remote: GitRemote,
    signer: GitSshSigner,
    hostKeyPolicy: SshHostKeyPolicy,
    signal?: AbortSignal,
    options: SshTcpSessionOptions = {},
  ): Promise<SshClientSession> {
    const clientVersion = options.clientVersion ?? "SSH-2.0-mao-typescript";
    const serverVersion = await connection.readIdentification(signal);
    await connection.writeIdentification(clientVersion);

    const clientKex = kexInit();
    await connection.writePacket(clientKex);
    const serverKex = await nextMessage(connection, MSG.kexInit, signal);
    const selected = selectAlgorithms(serverKex);
    if (selected.kex !== "curve25519-sha256" && selected.kex !== "diffie-hellman-group14-sha256") {
      throw new SshTransportError(sshErrorCodes.unsupported, "SSH server does not support curve25519-sha256 or diffie-hellman-group14-sha256");
    }
    if (!selected.host) throw new SshTransportError(sshErrorCodes.unsupported, "SSH server has no supported host key");
    if (selected.cipher !== "aes128-ctr" || selected.mac !== "hmac-sha2-256") {
      throw new SshTransportError(sshErrorCodes.unsupported, "SSH server does not support the required cipher or MAC");
    }

    let qCField: Buffer;
    let kexInitMessage: Buffer;
    let computeShared: (serverValue: Buffer) => Buffer;
    if (selected.kex === "curve25519-sha256") {
      const ecdh = generateKeyPairSync("x25519");
      const qC = (ecdh.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32);
      qCField = sshString(qC);
      kexInitMessage = Buffer.concat([Buffer.from([MSG.kexEcdhInit]), qCField]);
      computeShared = serverValue => diffieHellman({
        privateKey: ecdh.privateKey,
        publicKey: createPublicKey({ key: x25519Spki(serverValue), format: "der", type: "spki" }),
      });
    } else {
      const dh = getDiffieHellman("modp14");
      dh.generateKeys();
      const e = dh.getPublicKey();
      qCField = sshMpint(e);
      kexInitMessage = Buffer.concat([Buffer.from([MSG.kexEcdhInit]), qCField]);
      computeShared = serverValue => {
        const normalized = serverValue.length > 1 && serverValue[0] === 0 ? serverValue.subarray(1) : serverValue;
        return dh.computeSecret(normalized);
      };
    }
    await connection.writePacket(kexInitMessage);
    const reply = await nextMessage(connection, MSG.kexEcdhReply, signal);
    const hostKey = readSshString(reply, 1);
    let offset = hostKey.next;
    const qS = readSshString(reply, offset);
    offset = qS.next;
    const exchangeHashSignature = readSshString(reply, offset);
    const host = algorithmFromHostKey(hostKey.value);
    await requireHostKey(hostKeyPolicy, {
      host: remote.host,
      port: remote.port,
      algorithm: host.algorithm,
      blob: hostKey.value,
    });
    if (selected.kex === "curve25519-sha256" && qS.value.length !== 32) {
      throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH server X25519 key");
    }
    const shared = computeShared(qS.value);
    const exchangeHash = computeExchangeHash(
      clientVersion,
      serverVersion,
      clientKex,
      serverKex,
      hostKey.value,
      qCField,
      selected.kex === "curve25519-sha256" ? sshString(qS.value) : sshMpint(qS.value),
      shared,
    );
    const parsedSignature = parseSignature(exchangeHashSignature.value);
    if (parsedSignature.algorithm !== selected.host) {
      throw new SshTransportError(sshErrorCodes.protocol, "unexpected SSH host signature algorithm");
    }
    validateHostSignatureAlgorithm(host.algorithm, parsedSignature.algorithm);
    if (!verifyHostSignature(host.publicKey, parsedSignature.algorithm, exchangeHash, parsedSignature.signature)) {
      throw new SshTransportError(sshErrorCodes.protocol, "SSH host key signature invalid");
    }

    const keys = deriveKeys(shared, exchangeHash);
    await connection.writePacket(Buffer.from([MSG.newKeys]));
    await nextMessage(connection, MSG.newKeys, signal);
    connection.enableOutbound(keys);
    connection.enableInbound(keys);

    const session = new SshClientSession(connection, exchangeHash, 0, 0);
    await session.authenticate(remote.user ?? "git", signer, signal);
    await session.openChannel(signal);
    return session;
  }

  async exec(command: string, signal?: AbortSignal): Promise<Uint8Array> {
    const result = await this.execDuplex(command, { signal });
    return result.stdout;
  }

  async execDuplex(command: string, options: SshExecDuplexOptions = {}): Promise<SshExecDuplexResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_EXEC_OUTPUT_BYTES;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new SshTransportError(sshErrorCodes.protocol, "SSH exec timeout must be a positive finite number");
    }
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
      throw new SshTransportError(sshErrorCodes.protocol, "SSH exec output limit must be a non-negative safe integer");
    }
    options.signal?.throwIfAborted();

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let accepted = false;
    let exitStatus: number | undefined;
    let readerEnded = false;
    let remoteEof = false;
    let closeSent = false;
    let stdinEofSent = false;
    let failure: unknown;
    const remoteWindowWaiters: Array<() => void> = [];
    const abortReason = { value: undefined as unknown };
    const wakeRemoteWindow = () => {
      while (remoteWindowWaiters.length) remoteWindowWaiters.shift()!();
    };
    const fail = (error: unknown) => {
      if (failure === undefined) failure = error;
      readerEnded = true;
      wakeRemoteWindow();
    };
    const onAbort = () => {
      abortReason.value = options.signal?.reason ?? new DOMException("The operation was aborted", "AbortError");
      fail(abortReason.value);
      void this.connection.close();
    };
    const timer = setTimeout(() => {
      abortReason.value = new SshTransportError(sshErrorCodes.protocol, "SSH exec timed out");
      fail(abortReason.value);
      void this.connection.close();
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const readChannelPayload = (packet: Buffer, offset: number, label: string): Buffer => {
      if (offset > packet.length - 4) throw new SshTransportError(sshErrorCodes.protocol, `truncated SSH ${label}`);
      try {
        return readSshString(packet, offset).value;
      } catch {
        throw new SshTransportError(sshErrorCodes.protocol, `truncated SSH ${label}`);
      }
    };
    const accountOutput = async (target: Buffer[], data: Buffer, callback?: SshExecOutputCallback) => {
      outputBytes += data.length;
      if (outputBytes > maxOutputBytes) {
        throw new SshTransportError(sshErrorCodes.protocol, "SSH exec output exceeds the configured limit");
      }
      target.push(data);
      if (callback) await callback(data);
    };
    const sendWindowAdjustment = async () => {
      if (this.window >= 262144) return;
      const adjustment = 2 ** 20 - this.window;
      await this.sendPacket(Buffer.concat([
        Buffer.from([MSG.channelWindowAdjust]),
        sshU32(this.remoteChannel),
        sshU32(adjustment),
      ]));
      this.window = 2 ** 20;
    };

    const readPackets = async (): Promise<void> => {
      try {
        for (;;) {
          if (readerEnded) return;
          const packet = await this.connection.readPacket();
          if (readerEnded) return;
          if (!packet.length) throw new SshTransportError(sshErrorCodes.protocol, "empty SSH channel packet");
          const type = packet[0];
          if (type === MSG.channelData) {
            if (packet.length < 9) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH channel data");
            if (packet.readUInt32BE(1) !== this.channelId) continue;
            const data = readChannelPayload(packet, 5, "channel data");
            await accountOutput(stdout, data, options.onStdout);
            if (data.length > this.window) throw new SshTransportError(sshErrorCodes.protocol, "SSH channel data exceeds the receive window");
            this.window -= data.length;
            await sendWindowAdjustment();
          } else if (type === MSG.channelExtendedData) {
            if (packet.length < 13) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH channel extended data");
            if (packet.readUInt32BE(1) !== this.channelId) continue;
            if (packet.readUInt32BE(5) !== 1) throw new SshTransportError(sshErrorCodes.protocol, "unsupported SSH extended data type");
            const data = readChannelPayload(packet, 9, "channel extended data");
            await accountOutput(stderr, data, options.onStderr);
            if (data.length > this.window) throw new SshTransportError(sshErrorCodes.protocol, "SSH channel extended data exceeds the receive window");
            this.window -= data.length;
            await sendWindowAdjustment();
          } else if (type === MSG.channelWindowAdjust) {
            if (packet.length < 9) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH channel window adjustment");
            if (packet.readUInt32BE(1) !== this.channelId) continue;
            const adjustment = packet.readUInt32BE(5);
            if (adjustment === 0 || this.remoteWindow > 0xffffffff - adjustment) {
              throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH channel window adjustment");
            }
            this.remoteWindow += adjustment;
            wakeRemoteWindow();
          } else if (type === MSG.channelSuccess || type === MSG.channelFailure) {
            if (packet.length < 5) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH channel request result");
            if (packet.readUInt32BE(1) !== this.channelId) continue;
            if (type === MSG.channelFailure) throw new SshTransportError(sshErrorCodes.protocol, "SSH exec request failed");
            accepted = true;
          } else if (type === MSG.channelRequest) {
            if (packet.length < 6) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH channel request");
            if (packet.readUInt32BE(1) !== this.channelId) continue;
            const request = readSshString(packet, 5);
            const requestName = request.value.toString("ascii");
            if (requestName === "exit-status") {
              if (request.next + 5 > packet.length) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH exit status");
              exitStatus = packet.readUInt32BE(request.next + 1);
              if (remoteEof) return;
            }
          } else if (type === MSG.channelEof) {
            if (packet.length < 5) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH channel EOF");
            if (packet.readUInt32BE(1) === this.channelId) {
              remoteEof = true;
              wakeRemoteWindow();
              options.onStdoutEnd?.();
              if (exitStatus !== undefined) return;
            }
          } else if (type === MSG.channelClose) {
            if (packet.length < 5) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH channel close");
            if (packet.readUInt32BE(1) === this.channelId) {
              return;
            }
          }
        }
      } finally {
        readerEnded = true;
        if (!remoteEof) options.onStdoutEnd?.();
        wakeRemoteWindow();
      }
    };

    const waitForRemoteWindow = async (): Promise<boolean> => {
      while (!readerEnded && !remoteEof && this.remoteWindow <= 0) {
        await new Promise<void>(resolve => remoteWindowWaiters.push(resolve));
      }
      return !readerEnded && !remoteEof && this.remoteWindow > 0;
    };
    const sendStdin = async (): Promise<void> => {
      try {
        const input = options.stdin;
        if (input) {
          const chunks = input instanceof Uint8Array ? [input] : input;
          for await (const value of chunks) {
            if (!(value instanceof Uint8Array)) throw new SshTransportError(sshErrorCodes.protocol, "SSH exec stdin chunks must be Uint8Array");
            let offset = 0;
            while (offset < value.length) {
              if (!(await waitForRemoteWindow())) return;
              const length = Math.min(value.length - offset, this.remoteWindow, this.remoteMaxPacketSize, SSH_CHANNEL_DATA_LIMIT);
              if (length <= 0) return;
              const data = Buffer.from(value.subarray(offset, offset + length));
              await this.sendPacket(Buffer.concat([Buffer.from([MSG.channelData]), sshU32(this.remoteChannel), sshString(data)]));
              this.remoteWindow -= length;
              offset += length;
            }
          }
        }
        if (input !== undefined && !readerEnded && !remoteEof && !stdinEofSent) {
          await this.sendPacket(Buffer.concat([Buffer.from([MSG.channelEof]), sshU32(this.remoteChannel)]));
          stdinEofSent = true;
        }
      } catch (error) {
        fail(error);
        void this.connection.close();
        throw error;
      } finally {
        wakeRemoteWindow();
      }
    };

    try {
      await this.sendPacket(Buffer.concat([
        Buffer.from([MSG.channelRequest]),
        sshU32(this.remoteChannel),
        sshString("exec"),
        bool(true),
        sshString(command),
      ]));
      const reader = readPackets();
      const writer = sendStdin();
      const outcomes = await Promise.allSettled([reader, writer]);
      for (const outcome of outcomes) if (outcome.status === "rejected" && failure === undefined) failure = outcome.reason;
      if (failure !== undefined) throw failure;
      if (!accepted) throw new SshTransportError(sshErrorCodes.protocol, "SSH exec request was not confirmed");
      if (exitStatus === undefined) throw new SshTransportError(sshErrorCodes.protocol, "SSH exec completed without an exit status");
      if (exitStatus !== 0) throw new SshTransportError(sshErrorCodes.protocol, `SSH exec exited with status ${exitStatus}`);
      if (!closeSent) {
        await this.sendPacket(Buffer.concat([Buffer.from([MSG.channelClose]), sshU32(this.remoteChannel)]));
        closeSent = true;
      }
      return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitStatus };
    } catch (error) {
      if (abortReason.value !== undefined) throw abortReason.value;
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (!closeSent) {
        try {
          await this.sendPacket(Buffer.concat([Buffer.from([MSG.channelClose]), sshU32(this.remoteChannel)]));
        } catch {
          // The connection may already be closed after timeout or cancellation.
        }
      }
    }
  }

  private async sendPacket(payload: Uint8Array): Promise<void> {
    const next = this.writeTail.then(() => this.connection.writePacket(payload));
    this.writeTail = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    await this.connection.close();
  }

  private async authenticate(user: string, signer: GitSshSigner, signal?: AbortSignal): Promise<void> {
    await this.connection.writePacket(Buffer.concat([Buffer.from([MSG.serviceRequest]), sshString("ssh-userauth")]));
    await nextMessage(this.connection, MSG.serviceAccept, signal);
    const algorithm = signer.algorithmNames.find(name => ["ssh-ed25519", "rsa-sha2-512", "rsa-sha2-256", "ecdsa-sha2-nistp256"].includes(name));
    if (!algorithm) throw new SshTransportError(sshErrorCodes.unsupported, "SSH signer has no supported algorithm");
    const publicKey = Buffer.from(signer.publicKeyBlob);
    const keyAlgorithm = readSshString(publicKey, 0).value.toString("ascii");
    if (algorithm.startsWith("rsa-sha2-") && keyAlgorithm !== "ssh-rsa") {
      throw new SshTransportError(sshErrorCodes.protocol, "SSH RSA public key blob has an invalid algorithm");
    }
    if (algorithm === "ssh-ed25519" && keyAlgorithm !== "ssh-ed25519") {
      throw new SshTransportError(sshErrorCodes.protocol, "SSH Ed25519 public key blob has an invalid algorithm");
    }
    if (algorithm === "ecdsa-sha2-nistp256" && keyAlgorithm !== algorithm) {
      throw new SshTransportError(sshErrorCodes.protocol, "SSH ECDSA public key blob has an invalid algorithm");
    }
    const header = Buffer.concat([
      Buffer.from([MSG.userauthRequest]),
      sshString(user),
      sshString("ssh-connection"),
      sshString("publickey"),
    ]);
    const credential = Buffer.concat([sshString(algorithm), sshString(publicKey)]);
    const readReply = async () => {
      for (;;) {
        signal?.throwIfAborted();
        const packet = await this.connection.readPacket();
        if ([2, 4, 53].includes(packet[0]!)) continue;
        if (packet[0] === MSG.userauthFailure) {
          throw new SshTransportError(sshErrorCodes.protocol, "SSH user authentication failed");
        }
        return packet;
      }
    };
    // RFC 4252 section 7. Avoid a signing prompt for an unrecognized key.
    await this.connection.writePacket(Buffer.concat([header, bool(false), credential]));
    const accepted = await readReply();
    if (accepted[0] !== MSG.publicKeyOk || !accepted.subarray(1).equals(credential)) {
      throw new SshTransportError(sshErrorCodes.protocol, "SSH public key confirmation mismatch");
    }
    signal?.throwIfAborted();
    const requestWithoutSignature = Buffer.concat([header, bool(true), credential]);
    const signedData = Buffer.concat([sshString(this.sessionId), requestWithoutSignature]);
    const signerResult = Buffer.from(await signer.sign(signedData, algorithm));
    const rawSignature = unwrapSignature(signerResult, algorithm);
    const signatureBlob = Buffer.concat([sshString(algorithm), sshString(rawSignature)]);
    await this.connection.writePacket(Buffer.concat([requestWithoutSignature, sshString(signatureBlob)]));
    const response = await readReply();
    if (response[0] === MSG.userauthSuccess) return;
    throw new SshTransportError(sshErrorCodes.protocol, `unexpected SSH user authentication response ${response[0]}`);
  }

  private async openChannel(signal?: AbortSignal): Promise<void> {
    await this.connection.writePacket(Buffer.concat([
      Buffer.from([MSG.channelOpen]),
      sshString("session"),
      sshU32(this.channelId),
      sshU32(2 ** 20),
      sshU32(32768),
    ]));
    let packet = await this.connection.readPacket();
    // OpenSSH may send informational messages and hostkeys announcements
    // before confirming the channel. Never adopt keys from an announcement.
    while ([2, 4, 80].includes(packet[0]!)) {
      if (packet[0] === 80 && packet[readSshString(packet, 1).next]) {
        await this.connection.writePacket(Buffer.from([82]));
      }
      packet = await this.connection.readPacket();
    }
    if (packet[0] === MSG.channelOpenFailure) throw new SshTransportError(sshErrorCodes.protocol, "SSH session channel refused");
    if (packet[0] !== MSG.channelOpenConfirmation || packet.readUInt32BE(1) !== this.channelId) {
      throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH session channel confirmation");
    }
    if (packet.length < 17) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH session channel confirmation");
    this.remoteChannel = packet.readUInt32BE(5);
    this.remoteWindow = packet.readUInt32BE(9);
    this.remoteMaxPacketSize = packet.readUInt32BE(13);
    if (this.remoteMaxPacketSize === 0) {
      throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH session channel window");
    }
    signal?.throwIfAborted();
  }
}

export type SshSession = {
  exec(command: string, signal?: AbortSignal): Promise<Uint8Array>;
  execDuplex(command: string, options?: SshExecDuplexOptions): Promise<SshExecDuplexResult>;
  close(): Promise<void>;
};

/** Shared factory contract used by Git SSH and SSH Machine transports. */
export type SshSessionFactory = {
  connect(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy, signal?: AbortSignal): Promise<SshSession>;
};

export function algorithmFromHostKey(blob: Buffer): { algorithm: string; publicKey: ReturnType<typeof createPublicKey> } {
  const name = readSshString(blob, 0);
  const algorithm = name.value.toString("ascii");
  let offset = name.next;
  if (algorithm === "ssh-ed25519") {
    const key = readSshString(blob, offset);
    if (key.value.length !== 32) throw new SshTransportError(sshErrorCodes.protocol, "invalid ed25519 host key");
    return {
      algorithm,
      publicKey: createPublicKey({
        key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.value]),
        format: "der",
        type: "spki",
      }),
    };
  }
  if (algorithm === "ssh-rsa" || algorithm === "rsa-sha2-512" || algorithm === "rsa-sha2-256") {
    const exponent = readSshString(blob, offset);
    offset = exponent.next;
    const modulus = readSshString(blob, offset);
    return {
      algorithm,
      publicKey: createPublicKey({ key: rsaSpki(exponent.value, modulus.value), format: "der", type: "spki" }),
    };
  }
  throw new SshTransportError(sshErrorCodes.protocol, "unsupported SSH host key");
}

function derLength(length: number): Buffer {
  if (length < 128) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let value = length; value; value >>>= 8) bytes.unshift(value & 255);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derInt(value: Buffer): Buffer {
  let normalized = Buffer.from(value);
  while (normalized.length > 1 && normalized[0] === 0) normalized = normalized.subarray(1);
  if (normalized[0]! & 0x80) normalized = Buffer.concat([Buffer.from([0]), normalized]);
  return der(2, normalized);
}

function rsaSpki(exponent: Buffer, modulus: Buffer): Buffer {
  const rsa = der(0x30, Buffer.concat([derInt(modulus), derInt(exponent)]));
  return der(
    0x30,
    Buffer.concat([der(0x30, Buffer.from("06092a864886f70d0101010500", "hex")), der(3, Buffer.concat([Buffer.from([0]), rsa]))]),
  );
}

function parseSignature(blob: Buffer): { algorithm: string; signature: Buffer } {
  const algorithm = readSshString(blob, 0);
  const signature = readSshString(blob, algorithm.next);
  if (signature.next !== blob.length) throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH signature blob");
  return { algorithm: algorithm.value.toString("ascii"), signature: signature.value };
}

function unwrapSignature(signature: Buffer, algorithm: string): Buffer {
  try {
    const parsed = parseSignature(signature);
    if (parsed.algorithm === algorithm) return parsed.signature;
  } catch {
    // Local signers return raw signatures. Agent-backed signers may return SSH blobs.
  }
  return signature;
}

function validateHostSignatureAlgorithm(hostAlgorithm: string, signatureAlgorithm: string): void {
  if (hostAlgorithm === "ssh-ed25519" && signatureAlgorithm !== "ssh-ed25519") {
    throw new SshTransportError(sshErrorCodes.protocol, "SSH host signature algorithm does not match the host key");
  }
  if (hostAlgorithm === "ssh-rsa" && !["rsa-sha2-512", "rsa-sha2-256"].includes(signatureAlgorithm)) {
    throw new SshTransportError(sshErrorCodes.protocol, "SSH RSA SHA-1 host signatures are not allowed");
  }
  if (["rsa-sha2-512", "rsa-sha2-256"].includes(hostAlgorithm) && signatureAlgorithm !== hostAlgorithm) {
    throw new SshTransportError(sshErrorCodes.protocol, "SSH host signature algorithm does not match the host key");
  }
}

function hash(...parts: Uint8Array[]): Buffer {
  const digest = createHash("sha256");
  for (const part of parts) digest.update(part);
  return digest.digest();
}

function wireByte(value: number): Buffer {
  return Buffer.from([value & 255]);
}

function bool(value: boolean): Buffer {
  return wireByte(value ? 1 : 0);
}

function x25519Spki(raw: Buffer): Buffer {
  return Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]);
}

function kexInit(): Buffer {
  const cookie = Buffer.from(randomBytesForTransport(16));
  const names = [
    "curve25519-sha256,diffie-hellman-group14-sha256",
    "ssh-ed25519,rsa-sha2-512,rsa-sha2-256",
    "aes128-ctr",
    "aes128-ctr",
    "hmac-sha2-256",
    "hmac-sha2-256",
    "none",
    "none",
    "",
    "",
  ];
  return Buffer.concat([Buffer.from([MSG.kexInit]), cookie, ...names.map(name => sshNameList(name ? [name] : [])), bool(false), sshU32(0)]);
}

function parseKexLists(packet: Buffer): string[][] {
  let offset = 17;
  const result: string[][] = [];
  for (let index = 0; index < 10; index += 1) {
    const list = readSshNameList(packet, offset);
    result.push(list.values);
    offset = list.next;
  }
  return result;
}

function selectAlgorithms(packet: Buffer): { kex: string; host: string; cipher: string; mac: string } {
  const lists = parseKexLists(packet);
  return {
    kex: ["curve25519-sha256", "diffie-hellman-group14-sha256"].find(item => lists[0]?.includes(item)) ?? "",
    host: ["ssh-ed25519", "rsa-sha2-512", "rsa-sha2-256"].find(item => lists[1]?.includes(item)) ?? "",
    cipher: lists[2]?.includes("aes128-ctr") && lists[3]?.includes("aes128-ctr") ? "aes128-ctr" : "",
    mac: lists[4]?.includes("hmac-sha2-256") && lists[5]?.includes("hmac-sha2-256") ? "hmac-sha2-256" : "",
  };
}

function computeExchangeHash(
  clientVersion: string,
  serverVersion: string,
  clientKex: Buffer,
  serverKex: Buffer,
  hostKey: Buffer,
  qC: Buffer,
  qS: Buffer,
  shared: Buffer,
): Buffer {
  return hash(
    sshString(clientVersion),
    sshString(serverVersion),
    sshString(clientKex),
    sshString(serverKex),
    sshString(hostKey),
    qC,
    qS,
    sshMpint(shared),
  );
}

function deriveKeys(shared: Buffer, exchangeHash: Buffer): CryptoKeys {
  const derive = (letter: string, length: number): Buffer => {
    const chunks: Buffer[] = [];
    let material = hash(sshMpint(shared), exchangeHash, Buffer.from(letter, "ascii"), exchangeHash);
    chunks.push(material);
    while (Buffer.concat(chunks).length < length) {
      material = hash(sshMpint(shared), exchangeHash, Buffer.concat(chunks));
      chunks.push(material);
    }
    return Buffer.concat(chunks).subarray(0, length);
  };
  return {
    ivC2S: derive("A", 16),
    ivS2C: derive("B", 16),
    keyC2S: derive("C", 16),
    keyS2C: derive("D", 16),
    macC2S: derive("E", 32),
    macS2C: derive("F", 32),
  };
}

function verifyHostSignature(
  publicKey: ReturnType<typeof createPublicKey>,
  algorithm: string,
  data: Buffer,
  signature: Buffer,
): boolean {
  if (algorithm === "ssh-ed25519") return verify(null, data, publicKey, signature);
  if (algorithm === "rsa-sha2-512") return verify("RSA-SHA512", data, publicKey, signature);
  if (algorithm === "rsa-sha2-256") return verify("RSA-SHA256", data, publicKey, signature);
  return false;
}

async function nextMessage(connection: SocketConnection, expected: number, signal?: AbortSignal): Promise<Buffer> {
  for (;;) {
    signal?.throwIfAborted();
    const packet = await connection.readPacket();
    if (packet[0] === expected) return packet;
    if (packet[0] === MSG.extInfo) continue;
    if (packet[0] === MSG.kexInit && expected !== MSG.kexInit) continue;
    throw new SshTransportError(sshErrorCodes.protocol, `unexpected SSH message ${packet[0]}`);
  }
}
