import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRemote, GitSshSigner, parseGitRemote } from "../src/git-credentials";
import { SshAgentClient, SocketSshAgentChannel } from "../src/git-core/ssh/agent";
import { SshTransportError } from "../src/git-core/ssh/errors";
import { PinnedSshHostKeyPolicy } from "../src/git-core/ssh/host-key";
import { SshPacketDecoder, decodeSshPacket, encodeSshPacket } from "../src/git-core/ssh/packet";
import { SshGitTransport, sshGitExecCommand } from "../src/git-core/ssh/transport";

test("Git remote parsing preserves SSH user and separates host from port", () => {
  expect(parseGitRemote("git@example.invalid:team/repo.git")).toMatchObject({
    protocol: "ssh", host: "example.invalid", port: 22, user: "git",
    repositoryPath: "/team/repo.git", canonical: "ssh://git@example.invalid/team/repo.git",
  });
  expect(parseGitRemote("ssh://git@example.invalid:2222/team/repo.git")).toMatchObject({
    protocol: "ssh", host: "example.invalid", port: 2222, user: "git",
  });
});

test("SSH packets round-trip and streaming decoder handles partial frames", () => {
  const encoded = encodeSshPacket(Buffer.from("hello"), 8, Buffer.from([1, 2, 3, 4, 5, 6]));
  expect(decodeSshPacket(encoded)?.packet.payload.toString()).toBe("hello");
  const decoder = new SshPacketDecoder();
  expect(decoder.push(encoded.subarray(0, 3))).toEqual([]);
  expect(decoder.push(encoded.subarray(3)).map(item => item.payload.toString())).toEqual(["hello"]);
  decoder.finish();
});

test("pinned SSH host key rejects unknown and changed keys", async () => {
  const policy = new PinnedSshHostKeyPolicy();
  policy.pin("git.example", 22, "ssh-ed25519", Buffer.from("key-a"));
  await expect(policy.allowed("git.example", 22, "ssh-ed25519", Buffer.from("key-a"))).resolves.toBe(true);
  await expect(policy.allowed("git.example", 22, "ssh-ed25519", Buffer.from("key-b"))).rejects.toMatchObject({ code: "GIT_SSH_HOST_KEY_CHANGED" });
  await expect(policy.allowed("other.example", 22, "ssh-ed25519", Buffer.from("key-a"))).rejects.toMatchObject({ code: "GIT_SSH_HOST_KEY_UNKNOWN" });
});

test("SSH agent client parses identities and signs through an injected channel", async () => {
  const identityBlob = Buffer.from("identity");
  const responses = [Buffer.concat([Buffer.from([12, 0, 0, 0, 1]), Buffer.from([0, 0, 0, identityBlob.length]), identityBlob, Buffer.from([0, 0, 0, 7]), Buffer.from("comment")]), Buffer.concat([Buffer.from([14, 0, 0, 0, 3]), Buffer.from("sig")])];
  const requests: Buffer[] = [];
  const client = new SshAgentClient({ request: async payload => { requests.push(Buffer.from(payload)); return responses.shift()!; } });
  const identities = await client.identities();
  expect(identities[0]?.comment).toBe("comment");
  expect(await client.sign(identities[0]!, Buffer.from("data"))).toEqual(new Uint8Array(Buffer.from("sig")));
  expect(requests.map(item => item[0])).toEqual([11, 13]);
});

// Register only the platform transport that actually performs the handshake.
if (process.platform !== "win32") test("SSH agent client uses a native-free Unix socket channel", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-ssh-agent-"));
  const socketPath = join(root, "agent.sock");
  const identityBlob = Buffer.from("socket-identity");
  const server = createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < length + 4) break;
        const request = buffer.subarray(4, length + 4);
        buffer = buffer.subarray(length + 4);
        const response = request[0] === 11
          ? Buffer.concat([Buffer.from([12, 0, 0, 0, 1]), Buffer.from([0, 0, 0, identityBlob.length]), identityBlob, Buffer.from([0, 0, 0, 6]), Buffer.from("socket")])
          : Buffer.concat([Buffer.from([14, 0, 0, 0, 4]), Buffer.from("sign")]);
        const frame = Buffer.alloc(4 + response.length);
        frame.writeUInt32BE(response.length, 0);
        response.copy(frame, 4);
        socket.write(frame);
      }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => resolve()); });
    const client = new SshAgentClient(new SocketSshAgentChannel({ path: socketPath, timeoutMs: 2_000 }));
    const identities = await client.identities();
    expect(identities[0]?.comment).toBe("socket");
    expect(await client.sign(identities[0]!, Buffer.from("data"))).toEqual(new Uint8Array(Buffer.from("sign")));
    await client.close();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

if (process.platform === "win32") test("SSH agent client uses a native-free Windows named-pipe channel", async () => {
  const pipePath = `\\\\.\\pipe\\mao-ssh-agent-${process.pid}-${Date.now()}`;
  const identityBlob = Buffer.from("named-pipe-identity");
  const server = createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < length + 4) break;
        const request = buffer.subarray(4, length + 4);
        buffer = buffer.subarray(length + 4);
        const response = request[0] === 11
          ? Buffer.concat([Buffer.from([12, 0, 0, 0, 1]), Buffer.from([0, 0, 0, identityBlob.length]), identityBlob, Buffer.from([0, 0, 0, 10]), Buffer.from("named-pipe")])
          : Buffer.concat([Buffer.from([14, 0, 0, 0, 9]), Buffer.from("pipe-sign")]);
        const frame = Buffer.alloc(4 + response.length);
        frame.writeUInt32BE(response.length, 0);
        response.copy(frame, 4);
        socket.write(frame);
      }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(pipePath, () => resolve());
    });
    const client = new SshAgentClient(new SocketSshAgentChannel({ path: pipePath, timeoutMs: 2_000 }));
    const identities = await client.identities();
    expect(identities[0]?.comment).toBe("named-pipe");
    expect(await client.sign(identities[0]!, Buffer.from("data"))).toEqual(new Uint8Array(Buffer.from("pipe-sign")));
    await client.close();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("SSH Git command and unsupported transport have stable errors", async () => {
  expect(sshGitExecCommand("git-upload-pack", "/team/repo.git")).toBe("git-upload-pack 'team/repo.git'");
  for (const unsafe of ["/team/./repo", "//repo", "/-config", "/team/%2e%2e/repo", "/team/r'e", "/team/$key", "/team/a;ls"]) {
    expect(() => sshGitExecCommand("git-receive-pack", unsafe)).toThrow(SshTransportError);
  }
  expect(() => sshGitExecCommand("other" as "git-upload-pack", "/team/repo")).toThrow(SshTransportError);
  expect(() => sshGitExecCommand("git-upload-pack", "/team/../repo.git")).toThrow(SshTransportError);
  const key = generateKeyPairSync("ed25519");
  const signer = { keyId: "fixture", publicKeyBlob: new Uint8Array(), algorithmNames: ["ssh-ed25519"], sign: async () => new Uint8Array(), close: async () => {} } satisfies GitSshSigner;
  const remote: GitRemote = { protocol: "ssh", host: "git.example", port: 22, user: "git", repositoryPath: "/team/repo.git", canonical: "ssh://git@git.example/team/repo.git" };
  await expect(new SshGitTransport().exec(remote, signer, { allowed: async () => true }, "git-upload-pack")).rejects.toMatchObject({ code: "GIT_SSH_TRANSPORT_UNSUPPORTED" });
  expect(key.privateKey).toBeDefined();
});
