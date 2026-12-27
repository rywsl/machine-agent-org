import {
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  getDiffieHellman,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
  verify,
} from "node:crypto";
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
    try {
      return await SshClientSession.open(connection, remote, signer, hostKeyPolicy, signal, this.options);
    } catch (error) {
      await connection.close();
      throw error;
    }
  }
}

export class SshClientSession {
  private constructor(
    private readonly connection: SocketConnection,
    private readonly sessionId: Buffer,
    private readonly channelId: number,
    private remoteChannel: number,
    private window = 2 ** 20,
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
    const request = Buffer.concat([
      Buffer.from([MSG.channelRequest]),
      sshU32(this.remoteChannel),
      sshString("exec"),
      bool(true),
      sshString(command),
    ]);
    await this.connection.writePacket(request);
    const output: Buffer[] = [];
    let requestResult: "pending" | "success" | "failure" = "pending";
    for (;;) {
      signal?.throwIfAborted();
      const packet = await this.connection.readPacket();
      const type = packet[0];
      if (type === MSG.channelData) {
        const channel = packet.readUInt32BE(1);
        if (channel !== this.channelId) continue;
        const data = readSshString(packet, 5);
        output.push(data.value);
        this.window -= data.value.length;
        if (this.window < 262144) {
          const adjustment = 2 ** 20 - this.window;
          await this.connection.writePacket(Buffer.concat([
            Buffer.from([MSG.channelWindowAdjust]),
            sshU32(this.remoteChannel),
            sshU32(adjustment),
          ]));
          this.window = 2 ** 20;
        }
      } else if (type === MSG.channelExtendedData) {
        // Extended data is stderr for a session channel. Git's pack/protocol
        // stream is stdout, so keep stderr out of the returned byte stream.
      } else if (type === MSG.channelSuccess) {
        if (packet.readUInt32BE(1) === this.channelId) requestResult = "success";
      } else if (type === MSG.channelFailure) {
        if (packet.readUInt32BE(1) === this.channelId) requestResult = "failure";
      } else if (type === MSG.channelRequest) {
        const channel = packet.readUInt32BE(1);
        const requestName = readSshString(packet, 5).value.toString("ascii");
        if (channel === this.channelId && requestName === "exit-status") {
          const request = readSshString(packet, 5);
          const wantReplyOffset = request.next;
          const statusOffset = wantReplyOffset + 1;
          if (statusOffset + 4 > packet.length) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH exit status");
          const status = packet.readUInt32BE(statusOffset);
          if (status !== 0) throw new SshTransportError(sshErrorCodes.protocol, `SSH exec exited with status ${status}`);
          break;
        }
      } else if (type === MSG.channelEof || type === MSG.channelClose) {
        break;
      }
    }
    if (requestResult === "failure") throw new SshTransportError(sshErrorCodes.protocol, "SSH exec request failed");
    await this.connection.writePacket(Buffer.concat([Buffer.from([MSG.channelClose]), sshU32(this.remoteChannel)]));
    return Buffer.concat(output);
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
    const requestWithoutSignature = Buffer.concat([
      Buffer.from([MSG.userauthRequest]),
      sshString(user),
      sshString("ssh-connection"),
      sshString("publickey"),
      bool(true),
      sshString(algorithm),
      sshString(publicKey),
    ]);
    const signedData = Buffer.concat([sshString(this.sessionId), requestWithoutSignature]);
    const signerResult = Buffer.from(await signer.sign(signedData, algorithm));
    const rawSignature = unwrapSignature(signerResult, algorithm);
    const signatureBlob = Buffer.concat([sshString(algorithm), sshString(rawSignature)]);
    await this.connection.writePacket(Buffer.concat([requestWithoutSignature, sshString(signatureBlob)]));
    const response = await this.connection.readPacket();
    if (response[0] === MSG.userauthSuccess) return;
    if (response[0] === MSG.userauthFailure) {
      const methods = readSshString(response, 1).value.toString("ascii");
      throw new SshTransportError(sshErrorCodes.protocol, `SSH user authentication failed (${methods})`);
    }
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
    const packet = await this.connection.readPacket();
    if (packet[0] === MSG.channelOpenFailure) throw new SshTransportError(sshErrorCodes.protocol, "SSH session channel refused");
    if (packet[0] !== MSG.channelOpenConfirmation || packet.readUInt32BE(1) !== this.channelId) {
      throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH session channel confirmation");
    }
    this.remoteChannel = packet.readUInt32BE(5);
    signal?.throwIfAborted();
  }
}

export type SshSession = {
  exec(command: string, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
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
  const cookie = randomBytes(16);
  const names = [
    "curve25519-sha256,diffie-hellman-group14-sha256",
    "ssh-ed25519,rsa-sha2-512,rsa-sha2-256,ssh-rsa",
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
    kex: lists[0]?.find(item => item === "curve25519-sha256" || item === "diffie-hellman-group14-sha256") ?? "",
    host: lists[1]?.find(item => ["ssh-ed25519", "rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"].includes(item)) ?? "",
    cipher: lists[2]?.find(item => item === "aes128-ctr") ?? "",
    mac: lists[4]?.find(item => item === "hmac-sha2-256") ?? "",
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
