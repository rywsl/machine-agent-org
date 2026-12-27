import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { GitRemote, GitSshSigner } from "../src/git-credentials";
import { SshAgentClient } from "../src/git-core/ssh/agent";
import { SshTransportError } from "../src/git-core/ssh/errors";
import { PinnedSshHostKeyPolicy } from "../src/git-core/ssh/host-key";
import { SshPacketDecoder, decodeSshPacket, encodeSshPacket } from "../src/git-core/ssh/packet";
import { SshGitTransport, sshGitExecCommand } from "../src/git-core/ssh/transport";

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

test("SSH Git command and unsupported transport have stable errors", async () => {
  expect(sshGitExecCommand("git-upload-pack", "/team/repo.git")).toBe("git-upload-pack '/team/repo.git'");
  expect(() => sshGitExecCommand("git-upload-pack", "/team/../repo.git")).toThrow(SshTransportError);
  const key = generateKeyPairSync("ed25519");
  const signer = { keyId: "fixture", publicKeyBlob: new Uint8Array(), algorithmNames: ["ssh-ed25519"], sign: async () => new Uint8Array(), close: async () => {} } satisfies GitSshSigner;
  const remote: GitRemote = { protocol: "ssh", host: "git.example", port: 22, user: "git", repositoryPath: "/team/repo.git", canonical: "ssh://git@git.example/team/repo.git" };
  await expect(new SshGitTransport().exec(remote, signer, { allowed: async () => true }, "git-upload-pack")).rejects.toMatchObject({ code: "GIT_SSH_TRANSPORT_UNSUPPORTED" });
  expect(key.privateKey).toBeDefined();
});
