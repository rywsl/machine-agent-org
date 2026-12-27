import { expect, test } from "bun:test";
import { createCipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { createServer as createNetServer, type Socket } from "node:net";
import type { GitRemote, GitSshSigner } from "../src/git-credentials";
import { decodeSshPacket, encodeSshPacket } from "../src/git-core/ssh/packet";
import { readSshString, sshMpint, sshNameList, sshString, sshU32 } from "../src/git-core/ssh/wire";
import { SshGitTransport } from "../src/git-core/ssh/transport";

const MSG = { serviceRequest: 5, serviceAccept: 6, kexInit: 20, newKeys: 21, kexEcdhInit: 30, kexEcdhReply: 31, userauthRequest: 50, userauthSuccess: 52, channelOpen: 90, channelOpenConfirmation: 91, channelData: 94, channelExtendedData: 95, channelEof: 96, channelClose: 97, channelRequest: 98, channelSuccess: 99 } as const;
const BLOCK_SIZE = 16;
const MAC_SIZE = 32;
type CipherState = { cipher: ReturnType<typeof createCipheriv>; mac: Buffer; sequence: number };

class SocketReader {
  private buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  constructor(private readonly socket: Socket) {
    socket.on("data", chunk => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
      const waiters = this.waiters.splice(0);
      for (const resolve of waiters) resolve();
    });
  }
  private async wait() { await new Promise<void>(resolve => this.waiters.push(resolve)); }
  async exact(length: number): Promise<Buffer> {
    while (this.buffer.length < length) await this.wait();
    const result = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return result;
  }
  async line(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf("\r\n");
      if (end >= 0) {
        const line = this.buffer.subarray(0, end).toString("ascii");
        this.buffer = this.buffer.subarray(end + 2);
        return line;
      }
      await this.wait();
    }
  }
  async plainPacket(): Promise<Buffer> {
    const header = await this.exact(4);
    const packetLength = header.readUInt32BE(0);
    const frame = Buffer.concat([header, await this.exact(packetLength)]);
    return decodeSshPacket(frame)!.packet.payload;
  }
  async encryptedPacket(state: CipherState): Promise<Buffer> {
    const first = await this.exact(BLOCK_SIZE);
    const prefix = state.cipher.update(first);
    const packetLength = prefix.readUInt32BE(0);
    if (packetLength < 5 || packetLength > 1024 * 1024 || (packetLength + 4) % BLOCK_SIZE !== 0) throw new Error("invalid fixture packet length");
    const body = await this.exact(packetLength + 4 - BLOCK_SIZE);
    const mac = await this.exact(MAC_SIZE);
    const plain = Buffer.concat([prefix, state.cipher.update(body)]);
    const expected = createHmac("sha256", state.mac).update(sshU32(state.sequence)).update(plain).digest();
    state.sequence += 1;
    if (!mac.equals(expected)) throw new Error("fixture MAC mismatch");
    const paddingLength = plain[4]!;
    return plain.subarray(5, 4 + packetLength - paddingLength);
  }
}

function fixtureKexInit(): Buffer {
  const names = ["curve25519-sha256", "ssh-ed25519", "aes128-ctr", "aes128-ctr", "hmac-sha2-256", "hmac-sha2-256", "none", "none", "", ""];
  return Buffer.concat([Buffer.from([MSG.kexInit]), Buffer.alloc(16, 0x24), ...names.map(name => sshNameList(name ? [name] : [])), Buffer.from([0]), sshU32(0)]);
}
function x25519Spki(raw: Buffer): Buffer { return Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]); }
function exchangeHash(clientVersion: string, serverVersion: string, clientKex: Buffer, serverKex: Buffer, hostKey: Buffer, qC: Buffer, qS: Buffer, shared: Buffer): Buffer {
  const digest = createHash("sha256");
  for (const part of [sshString(clientVersion), sshString(serverVersion), sshString(clientKex), sshString(serverKex), sshString(hostKey), sshString(qC), sshString(qS), sshMpint(shared)]) digest.update(part);
  return digest.digest();
}
function deriveKeys(shared: Buffer, h: Buffer) {
  const derive = (letter: string, length: number) => {
    const chunks = [createHash("sha256").update(sshMpint(shared)).update(h).update(letter).update(h).digest()];
    while (Buffer.concat(chunks).length < length) chunks.push(createHash("sha256").update(sshMpint(shared)).update(h).update(Buffer.concat(chunks)).digest());
    return Buffer.concat(chunks).subarray(0, length);
  };
  return { ivC2S: derive("A", 16), ivS2C: derive("B", 16), keyC2S: derive("C", 16), keyS2C: derive("D", 16), macC2S: derive("E", 32), macS2C: derive("F", 32) };
}
function encryptedPacket(payload: Buffer, state: CipherState): Buffer {
  const plain = encodeSshPacket(payload, BLOCK_SIZE);
  const encrypted = state.cipher.update(plain);
  const mac = createHmac("sha256", state.mac).update(sshU32(state.sequence)).update(plain).digest();
  state.sequence += 1;
  return Buffer.concat([encrypted, mac]);
}
function publicBlob(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" }) as JsonWebKey & { x?: string };
  return Buffer.concat([sshString("ssh-ed25519"), sshString(Buffer.from(jwk.x!, "base64url"))]);
}

test("native-free SSH TCP transport completes KEX, encryption, publickey auth, channel and exec", async () => {
  const hostKeys = generateKeyPairSync("ed25519");
  const userKeys = generateKeyPairSync("ed25519");
  const hostKeyBlob = publicBlob(hostKeys.publicKey);
  const userKeyBlob = publicBlob(userKeys.publicKey);
  const serverVersion = "SSH-2.0-mao-fixture";
  const clientVersion = "SSH-2.0-mao-typescript";
  const server = createNetServer();
  let seenCommand = "";
  const ready = new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("fixture did not bind"));
      else resolve(address.port);
    });
  });
  server.on("connection", socket => {
    void (async () => {
      const reader = new SocketReader(socket);
      socket.write("fixture notice\r\n" + serverVersion + "\r\n");
      expect(await reader.line()).toBe(clientVersion);
      const clientKex = await reader.plainPacket();
      const serverKex = fixtureKexInit();
      socket.write(encodeSshPacket(serverKex));
      const clientInit = await reader.plainPacket();
      expect(clientInit[0]).toBe(MSG.kexEcdhInit);
      const qC = readSshString(clientInit, 1).value;
      const serverEcdh = generateKeyPairSync("x25519");
      const qS = (serverEcdh.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32);
      const shared = diffieHellman({ privateKey: serverEcdh.privateKey, publicKey: createPublicKey({ key: x25519Spki(qC), format: "der", type: "spki" }) });
      const h = exchangeHash(clientVersion, serverVersion, clientKex, serverKex, hostKeyBlob, qC, qS, shared);
      const hostSignature = Buffer.concat([sshString("ssh-ed25519"), sshString(sign(null, h, hostKeys.privateKey))]);
      socket.write(encodeSshPacket(Buffer.concat([Buffer.from([MSG.kexEcdhReply]), sshString(hostKeyBlob), sshString(qS), sshString(hostSignature)])));
      expect((await reader.plainPacket())[0]).toBe(MSG.newKeys);
      const keys = deriveKeys(shared, h);
      const inbound: CipherState = { cipher: createCipheriv("aes-128-ctr", keys.keyC2S, keys.ivC2S), mac: keys.macC2S, sequence: 3 };
      const outbound: CipherState = { cipher: createCipheriv("aes-128-ctr", keys.keyS2C, keys.ivS2C), mac: keys.macS2C, sequence: 3 };
      socket.write(Buffer.concat([
        encodeSshPacket(Buffer.from([MSG.newKeys])),
        encryptedPacket(Buffer.from([7, 0, 0, 0, 0]), outbound),
      ]));
      const serviceRequest = await reader.encryptedPacket(inbound);
      expect(serviceRequest[0]).toBe(MSG.serviceRequest);
      expect(readSshString(serviceRequest, 1).value.toString()).toBe("ssh-userauth");
      socket.write(encryptedPacket(Buffer.concat([Buffer.from([MSG.serviceAccept]), sshString("ssh-userauth")]), outbound));
      const auth = await reader.encryptedPacket(inbound);
      let offset = 1;
      const user = readSshString(auth, offset); offset = user.next;
      const service = readSshString(auth, offset); offset = service.next;
      const method = readSshString(auth, offset); offset = method.next;
      expect(auth[0]).toBe(MSG.userauthRequest);
      expect(user.value.toString()).toBe("git");
      expect(service.value.toString()).toBe("ssh-connection");
      expect(method.value.toString()).toBe("publickey");
      expect(auth[offset++]).toBe(1);
      const algorithm = readSshString(auth, offset); offset = algorithm.next;
      const key = readSshString(auth, offset); offset = key.next;
      const signature = readSshString(auth, offset);
      expect(algorithm.value.toString()).toBe("ssh-ed25519");
      expect(Buffer.from(key.value).equals(userKeyBlob)).toBe(true);
      const signatureAlgorithm = readSshString(signature.value, 0);
      const rawSignature = readSshString(signature.value, signatureAlgorithm.next);
      expect(signatureAlgorithm.value.toString()).toBe("ssh-ed25519");
      expect(verify(null, Buffer.concat([sshString(h), auth.subarray(0, offset)]), userKeys.publicKey, rawSignature.value)).toBe(true);
      socket.write(encryptedPacket(Buffer.from([MSG.userauthSuccess]), outbound));
      const open = await reader.encryptedPacket(inbound);
      expect(open[0]).toBe(MSG.channelOpen);
      const localChannelOffset = readSshString(open, 1).next;
      const localChannel = open.readUInt32BE(localChannelOffset);
      expect(localChannel).toBe(0);
      socket.write(encryptedPacket(Buffer.concat([Buffer.from([MSG.channelOpenConfirmation]), sshU32(localChannel), sshU32(7), sshU32(2 ** 20), sshU32(32768)]), outbound));
      const exec = await reader.encryptedPacket(inbound);
      expect(exec[0]).toBe(MSG.channelRequest);
      const execChannel = exec.readUInt32BE(1);
      expect(execChannel).toBe(7);
      const execName = readSshString(exec, 5);
      expect(execName.value.toString()).toBe("exec");
      seenCommand = readSshString(exec, execName.next + 1).value.toString();
      socket.write(encryptedPacket(Buffer.concat([Buffer.from([MSG.channelSuccess]), sshU32(localChannel)]), outbound));
      socket.write(encryptedPacket(Buffer.concat([Buffer.from([MSG.channelExtendedData]), sshU32(localChannel), sshU32(1), sshString("progress")]), outbound));
      socket.write(encryptedPacket(Buffer.concat([Buffer.from([MSG.channelData]), sshU32(localChannel), sshString("hello")]), outbound));
      socket.write(encryptedPacket(Buffer.concat([Buffer.from([MSG.channelRequest]), sshU32(localChannel), sshString("exit-status"), Buffer.from([0]), sshU32(0)]), outbound));
      socket.write(encryptedPacket(Buffer.concat([Buffer.from([MSG.channelEof]), sshU32(localChannel)]), outbound));
      const close = await reader.encryptedPacket(inbound);
      expect(close[0]).toBe(MSG.channelClose);
      expect(close.readUInt32BE(1)).toBe(7);
      socket.destroy();
    })().catch(error => socket.destroy(error instanceof Error ? error : new Error(String(error))));
  });
  try {
    const port = await ready;
    const remote: GitRemote = { protocol: "ssh", host: "127.0.0.1", port, user: "git", repositoryPath: "/team/repo.git", canonical: `ssh://git@127.0.0.1:${port}/team/repo.git` };
    const signer: GitSshSigner = { keyId: "fixture-user", publicKeyBlob: userKeyBlob, algorithmNames: ["ssh-ed25519"], async sign(data) { return new Uint8Array(sign(null, Buffer.from(data), userKeys.privateKey)); }, async close() {} };
    const output = await new SshGitTransport({ tcp: true }).exec(remote, signer, { async allowed(host, portValue, algorithm, keyBlob) { expect(host).toBe("127.0.0.1"); expect(portValue).toBe(port); expect(algorithm).toBe("ssh-ed25519"); return Buffer.from(keyBlob).equals(hostKeyBlob); } }, "git-upload-pack");
    expect(Buffer.from(output).toString()).toBe("hello");
    expect(seenCommand).toBe("git-upload-pack '/team/repo.git'");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

