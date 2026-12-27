import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitSignatureVerifier, GitRepository, SHA256_FORMAT } from "../src/git-core";

function wire(value: Uint8Array) {
  const output = Buffer.alloc(4 + value.byteLength); output.writeUInt32BE(value.byteLength, 0); Buffer.from(value).copy(output, 4); return output;
}

test("SHA-256 repository writes and resolves 32-byte object ids", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-sha256-"));
  try {
    const repo = await GitRepository.init(root, SHA256_FORMAT);
    const blob = await repo.objects.write({ kind: "blob", body: Buffer.from("hello\n") });
    expect(blob).toMatch(/^[0-9a-f]{64}$/);
    const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 README.md\0"), Buffer.from(blob, "hex")]) });
    const commit = await repo.commit({ tree, author: "Test <test@example.invalid> 0 +0000", message: "initial\n" });
    expect(commit).toMatch(/^[0-9a-f]{64}$/);
    await repo.refs.update("refs/heads/main", commit, null);
    expect(await repo.resolve("HEAD", "commit")).toBe(commit);
    expect((await repo.files(commit)).get("README.md")?.data?.toString()).toBe("hello\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("commit signature verifier rejects unsigned commits and validates SSHSIG Ed25519", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const tree = "a".repeat(40);
  const unsigned = Buffer.from(`tree ${tree}\nauthor Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\n\nmessage\n`);
  const digest = createHash("sha256").update(unsigned).digest();
  const signedData = Buffer.concat([Buffer.from("SSHSIG"), wire(Buffer.from("git")), wire(Buffer.alloc(0)), wire(Buffer.from("sha256")), wire(digest)]);
  const signature = sign(null, signedData, privateKey);
  const signatureBlob = Buffer.concat([wire(Buffer.from("ssh-ed25519")), wire(signature)]);
  const sshsig = Buffer.concat([Buffer.from("SSHSIG"), wire(Buffer.from("git")), wire(Buffer.alloc(0)), wire(Buffer.from("sha256")), wire(signatureBlob)]).toString("base64");
  const signed = Buffer.from(`tree ${tree}\nauthor Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\nsshsig ${sshsig}\n\nmessage\n`);
  const verifier = createGitSignatureVerifier();
  await expect(verifier.verify({ body: unsigned, headers: [] }, { required: true })).resolves.toMatchObject({ status: "invalid", reason: "GIT_SIGNATURE_REQUIRED" });
  await expect(verifier.verify({ body: signed, headers: [["sshsig", sshsig]] }, { required: true, publicKeys: [publicKey] })).resolves.toMatchObject({ status: "valid", format: "sshsig" });
});

