import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitSignatureVerifier, GitRepository, SHA256_FORMAT } from "../src/git-core";

function wire(value: Uint8Array) {
  const output = Buffer.alloc(4 + value.byteLength); output.writeUInt32BE(value.byteLength, 0); Buffer.from(value).copy(output, 4); return output;
}

function mpi(value: Uint8Array) {
  const bytes = Buffer.from(value);
  let first = 0;
  while (first < bytes.length - 1 && bytes[first] === 0) first += 1;
  const body = bytes.subarray(first);
  const bits = body[0] === 0 ? 0 : (body.length - 1) * 8 + (8 - Math.clz32(body[0]) + 24);
  const output = Buffer.alloc(2 + body.length); output.writeUInt16BE(bits, 0); body.copy(output, 2); return output;
}

function openPgpSignature(commit: Buffer, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']) {
  const hashed = Buffer.from([4, 0, 1, 8, 0, 0]);
  const trailer = Buffer.alloc(6); trailer[0] = 4; trailer[1] = 0xff; trailer.writeUInt32BE(hashed.length, 2);
  const signedBytes = Buffer.concat([commit, hashed, trailer]);
  const digest = createHash("sha256").update(signedBytes).digest();
  const signature = sign("RSA-SHA256", signedBytes, privateKey);
  const packet = Buffer.concat([hashed, Buffer.alloc(2), digest.subarray(0, 2), mpi(signature)]);
  const length = packet.length < 192 ? Buffer.from([packet.length]) : Buffer.from([255, packet.length >>> 24, packet.length >>> 16, packet.length >>> 8, packet.length]);
  return `-----BEGIN PGP SIGNATURE-----\n\n${Buffer.concat([Buffer.from([0xc2]), length, packet]).toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END PGP SIGNATURE-----`;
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

test("commit signature verifier validates an in-process OpenPGP RSA signature", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const tree = "a".repeat(40);
  const unsigned = Buffer.from(`tree ${tree}\nauthor Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\n\nmessage\n`);
  const gpgsig = openPgpSignature(unsigned, privateKey);
  const armoredLines = gpgsig.split("\n");
  const signed = Buffer.from(`tree ${tree}\nauthor Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\ngpgsig ${armoredLines[0]}\n${armoredLines.slice(1).map(line => ` ${line}`).join("\n")}\n\nmessage\n`);
  const verifier = createGitSignatureVerifier();
  await expect(verifier.verify({ body: signed, headers: [["gpgsig", gpgsig]] }, { required: true, publicKeys: [publicKey] })).resolves.toMatchObject({ status: "valid", format: "gpgsig", algorithm: "rsa-sha256" });
});

