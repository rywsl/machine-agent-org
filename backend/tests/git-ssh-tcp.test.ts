import { expect, test } from "bun:test";
import { sign } from "node:crypto";
import type { GitSshSigner } from "../src/git-credentials";
import { SshGitTransport } from "../src/git-core/ssh/transport";
import { sshTestServer } from "./ssh-git-server";

test("SSH refuses to sign after a denied or mismatched public key probe", async () => {
  for (const reply of ["deny", "mismatch"] as const) {
    const server = await sshTestServer(undefined, reply);
    let signed = 0;
    try {
      const signer: GitSshSigner = {
        keyId: "test", publicKeyBlob: server.userKeyBlob, algorithmNames: ["ssh-ed25519"],
        async sign() { signed++; return new Uint8Array(); }, async close() {},
      };
      const operation = new SshGitTransport({ tcp: true }).discover(server.remote, signer, { async allowed() { return true; } });
      await expect(operation).rejects.toThrow(reply === "deny" ? "authentication failed" : "confirmation mismatch");
      expect(signed).toBe(0);
    } finally { await server.close(); }
  }
});

test("native-free SSH TCP transport completes KEX, encryption, publickey auth, channel and exec", async () => {
  const server = await sshTestServer();
  const { remote, userKeyBlob, userKeys, hostKeyBlob } = server;
  try {
    const signer: GitSshSigner = { keyId: "fixture-user", publicKeyBlob: userKeyBlob, algorithmNames: ["ssh-ed25519"], async sign(data) { return new Uint8Array(sign(null, Buffer.from(data), userKeys.privateKey)); }, async close() {} };
    const output = await new SshGitTransport({ tcp: true }).exec(remote, signer, { async allowed(host, portValue, algorithm, keyBlob) { expect(host).toBe("127.0.0.1"); expect(portValue).toBe(remote.port); expect(algorithm).toBe("ssh-ed25519"); return Buffer.from(keyBlob).equals(hostKeyBlob); } }, "git-upload-pack");
    expect(Buffer.from(output).toString()).toBe("hello");
    expect(server.seenCommand).toBe("git-upload-pack 'team/repo.git'");
  } finally {
    await server.close();
  }
});

