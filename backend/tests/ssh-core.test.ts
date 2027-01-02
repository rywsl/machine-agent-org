import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { SshCore, SshCoreError, type SshCoreConnection, type SshSessionFactory } from "../src/ssh-core";
import type { GitSshSigner } from "../src/git-credentials";
import type { SshExecDuplexOptions, SshExecDuplexResult, SshSession } from "../src/git-core/ssh/client";

const blob = new Uint8Array([1, 2, 3, 4]);
const fingerprint = "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
const connection: SshCoreConnection = { host: "server.example", port: 22, user: "mao", credentialRef: "vault://ssh/server", hostKeyPin: { host: "server.example", port: 22, algorithm: "ssh-ed25519", fingerprint }, timeoutMs: 2_000 };
const signer = (): GitSshSigner => ({ keyId: "key", publicKeyBlob: new Uint8Array([9]), algorithmNames: ["ssh-ed25519"], sign: async () => new Uint8Array([1]), close: async () => undefined });

class FixtureSession implements SshSession {
  commands: string[] = [];
  async exec(command: string): Promise<Uint8Array> { this.commands.push(command); return new TextEncoder().encode("ok"); }
  async execDuplex(command: string, options: SshExecDuplexOptions = {}): Promise<SshExecDuplexResult> { this.commands.push(command); if (options.stdin instanceof Uint8Array) return { stdout: new Uint8Array(), stderr: new Uint8Array(), exitStatus: 0 }; return { stdout: new TextEncoder().encode("ok"), stderr: new Uint8Array(), exitStatus: 0 }; }
  async close(): Promise<void> {}
}

describe("SSH Core", () => {
  test("connects through the native-free session factory and enforces host pin", async () => {
    const fixture = new FixtureSession();
    const factory: SshSessionFactory = { connect: async (remote, _signer, policy) => { expect(remote.host).toBe(connection.host); await policy.allowed(connection.host, connection.port, "ssh-ed25519", blob); return fixture; } };
    const core = new SshCore({ factory, resolveCredential: async ref => { expect(ref).toBe(connection.credentialRef); return signer(); } });
    const session = await core.connect(connection, { requestId: "request-1", lease: { leaseToken: "lease-1", generation: 2 } });
    const result = await session.typedExec({ operation: "health", executable: "uname", args: ["-s"], effect: "read" });
    expect(result.receipt.status).toBe("completed");
    expect(fixture.commands[0]).toBe("uname '-s'");
    await session.close();
  });

  test("rejects arbitrary shell syntax and non-vault credentials", async () => {
    const core = new SshCore({ factory: { connect: async () => new FixtureSession() }, resolveCredential: async () => signer() });
    await expect(core.connect({ ...connection, credentialRef: "raw-secret" }, { requestId: "r", lease: { leaseToken: "l", generation: 1 } })).rejects.toThrow("SSH credential must be a Vault reference");
    const session = await core.connect(connection, { requestId: "r", lease: { leaseToken: "l", generation: 1 } });
    await expect(session.typedExec({ operation: "unsafe", executable: "sh", args: ["-c", "rm -rf /"], effect: "write" })).rejects.toBeInstanceOf(SshCoreError);
  });

  test("rejects executable lookalikes, shell escapes, arbitrary paths and effect drift before any SSH exec", async () => {
    const fixture = new FixtureSession();
    const core = new SshCore({ factory: { connect: async () => fixture }, resolveCredential: async () => signer() });
    const session = await core.connect(connection, { requestId: "secure", lease: { leaseToken: "lease", generation: 1 } });
    for (const op of [
      { operation: "health", executable: "/tmp/uname", args: ["-s"] },
      { operation: "health", executable: "sudo", args: ["uname"] },
      { operation: "inspect", executable: "find", args: ["-exec", "sh"] },
      { operation: "digest", executable: "sha256sum", args: ["/srv/mao/../config"] },
      { operation: "stage", executable: "mkdir", args: ["/srv/mao/x.mao-stage-test"] },
      { operation: "download", executable: "cat", args: ["/srv/mao/file' && true"] },
    ]) await expect(session.typedExec({ ...op, effect: "read" })).rejects.toBeInstanceOf(SshCoreError);
    await expect(session.upload("/srv/mao1/a", new Uint8Array())).rejects.toBeInstanceOf(SshCoreError);
    expect(fixture.commands).toEqual([]);
    await session.cancel();
    await expect(session.download("/srv/mao/app.tar")).rejects.toThrow("closed");
  });

  test("uploads through a temporary path and applies lease fencing", async () => {
    let calls = 0;
    const fixture = new FixtureSession();
    const core = new SshCore({ factory: { connect: async () => fixture }, resolveCredential: async () => signer(), validateLease: () => { calls += 1; if (calls > 2) throw new Error("lease expired"); } });
    const session = await core.connect(connection, { requestId: "upload-1", lease: { leaseToken: "lease", generation: 4 } });
    const result = await session.upload("/srv/mao/app.tar", new Uint8Array([1, 2, 3]));
    expect(result.value.bytes).toBe(3);
    expect(fixture.commands[0]).toContain(".mao-upload-upload-1");
    await expect(session.download("/srv/mao/app.tar")).rejects.toThrow("lease expired");
  });
});
