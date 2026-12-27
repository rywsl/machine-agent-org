import { expect, test } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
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

function openPgpSignature(commit: Buffer, privateKey: KeyObject, id = 1, options: {
  hash?: number; subpackets?: Buffer; adjust?: (bytes: Buffer) => Buffer;
} = {}) {
  const { hash = 8, subpackets = Buffer.from([5, 2, 0, 0, 0, 1]) } = options;
  const hashName = hash === 10 ? "sha512" : hash === 9 ? "sha384" : "sha256";
  const hashed = Buffer.concat([Buffer.from([4, 0, id, hash, 0, subpackets.length]), subpackets]);
  const trailer = Buffer.alloc(6); trailer[0] = 4; trailer[1] = 0xff; trailer.writeUInt32BE(hashed.length, 2);
  const signedBytes = Buffer.concat([commit, hashed, trailer]);
  const digest = createHash(hashName).update(signedBytes).digest();
  const raw = id === 1 ? sign(hashName, signedBytes, privateKey)
    : id === 19 ? sign(hashName, signedBytes, { key: privateKey, dsaEncoding: "ieee-p1363" })
    : sign(null, digest, privateKey);
  const signature = id === 1 ? mpi(raw) : id === 27 ? raw : Buffer.concat([mpi(raw.subarray(0, 32)), mpi(raw.subarray(32))]);
  const packet = Buffer.concat([hashed, Buffer.alloc(2), digest.subarray(0, 2), options.adjust ? options.adjust(signature) : signature]);
  const length = packet.length < 192 ? Buffer.from([packet.length]) : Buffer.from([255, packet.length >>> 24, packet.length >>> 16, packet.length >>> 8, packet.length]);
  return "-----BEGIN PGP SIGNATURE-----\n\n" + Buffer.concat([Buffer.from([0xc2]), length, packet]).toString("base64").replace(/(.{64})/g, "$1\n") + "\n-----END PGP SIGNATURE-----";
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

const unsigned = Buffer.concat([
  Buffer.from("tree " + "a".repeat(40) + "\nauthor Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\nextra "),
  Buffer.from([0xff]), Buffer.from("\n\nmessage\n"), Buffer.from([0xfe]),
]);

function attach(armor: string, body = unsigned, name = "gpgsig") {
  const offset = body.indexOf(Buffer.from("\n\n"));
  const header = Buffer.from("\n" + name + " " + armor.replace(/\n/g, "\n "));
  return { body: Buffer.concat([body.subarray(0, offset), header, body.subarray(offset)]), headers: [[name, armor]] as Array<[string, string]> };
}

function makeSshSignature(key: KeyObject, options: { namespace?: string; embedded?: KeyObject; version?: number; algorithm?: string } = {}) {
  const rawKey = (options.embedded ?? createPublicKey(key)).export({ format: "der", type: "spki" }).subarray(-32);
  const publicBlob = Buffer.concat([wire(Buffer.from("ssh-ed25519")), wire(rawKey)]);
  const digest = createHash("sha256").update(unsigned).digest();
  const fields = Buffer.concat([wire(Buffer.from(options.namespace ?? "git")), wire(Buffer.alloc(0)), wire(Buffer.from("sha256"))]);
  const data = Buffer.concat([Buffer.from("SSHSIG"), fields, wire(digest)]);
  const signatureBlob = Buffer.concat([wire(Buffer.from(options.algorithm ?? "ssh-ed25519")), wire(sign(null, data, key))]);
  const bytes = Buffer.concat([Buffer.from("SSHSIG"), Buffer.from([0, 0, 0, options.version ?? 1]), wire(publicBlob), fields, wire(signatureBlob)]);
  return "-----BEGIN SSH SIGNATURE-----\n" + bytes.toString("base64") + "\n-----END SSH SIGNATURE-----";
}

test("commit signature verifier rejects unsigned commits and validates SSHSIG Ed25519", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const verifier = createGitSignatureVerifier();
  const policy = { required: true, publicKeys: [publicKey.export({ type: "spki", format: "pem" })] };
  const keyFingerprint = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const armor = makeSshSignature(privateKey);
  await expect(verifier.verify({ body: unsigned, headers: [] }, { required: true })).resolves.toMatchObject({ status: "invalid", reason: "GIT_SIGNATURE_REQUIRED" });
  expect((await verifier.verify({ body: unsigned, headers: [] })).status).toBe("unsigned");
  for (const name of ["gpgsig", "gpgsig-sha256", "sshsig"]) {
    expect(await verifier.verify(attach(armor, unsigned, name), policy)).toMatchObject({ status: "valid", format: "sshsig", algorithm: "ssh-ed25519", keyFingerprint });
  }
  const changed = Buffer.from(unsigned);
  changed[changed.indexOf(0xff)] = 0xfe;
  expect((await verifier.verify(attach(armor, changed), policy)).status).toBe("invalid");
});

test("SSHSIG enforces the Git namespace, trusted key, algorithm and envelope", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519").publicKey;
  const verifier = createGitSignatureVerifier();
  const policy = { publicKeys: [publicKey] };
  const armor = makeSshSignature(privateKey);
  expect((await verifier.verify(attach(armor), {})).status).toBe("unsupported");
  expect((await verifier.verify(attach(armor), { publicKeys: [other] })).status).toBe("invalid");
  expect((await verifier.verify(attach(armor), { ...policy, allowedAlgorithms: [] })).status).toBe("unsupported");
  expect((await verifier.verify(attach(makeSshSignature(privateKey, { namespace: "file" })), policy)).status).toBe("invalid");
  expect((await verifier.verify(attach(makeSshSignature(privateKey, { embedded: other })), policy)).status).toBe("invalid");
  expect((await verifier.verify(attach(makeSshSignature(privateKey, { version: 2 })), policy)).status).toBe("unsupported");
  expect((await verifier.verify(attach(makeSshSignature(privateKey, { algorithm: "unknown" })), policy)).status).toBe("unsupported");
  expect((await verifier.verify(attach(armor, attach(armor).body), policy)).status).toBe("invalid");
  expect((await verifier.verify({ ...attach(armor), body: unsigned }, policy)).status).toBe("invalid");
  expect((await verifier.verify(attach(armor.replace("\n-----END", "x\n-----END")), policy)).status).toBe("invalid");
});

test("commit signature verifier validates an in-process OpenPGP RSA signature", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signed = attach(openPgpSignature(unsigned, privateKey));
  const verifier = createGitSignatureVerifier();
  const policy = { required: true, publicKeys: [publicKey] };
  const keyFingerprint = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
  expect(await verifier.verify(signed, policy)).toMatchObject({ status: "valid", format: "gpgsig", algorithm: "rsa-sha256", keyFingerprint });
});

test("OpenPGP v4 verifies Ed25519, legacy EdDSA and ECDSA P-256 against trusted keys", async () => {
  const verifier = createGitSignatureVerifier();
  for (const [id, algorithm, hash] of [[27, "ed25519-sha512", 10], [22, "eddsa-legacy-sha384", 9], [19, "ecdsa-p256-sha256", 8]] as const) {
    const makeKeys = () => id === 19 ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("ed25519");
    const { privateKey, publicKey } = makeKeys();
    const wrongKey = makeKeys().publicKey;
    const signature = openPgpSignature(unsigned, privateKey, id, { hash });
    const policy = { required: true, allowedAlgorithms: [algorithm], publicKeys: [wrongKey, publicKey] };
    const keyFingerprint = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
    expect(await verifier.verify(attach(signature), policy)).toMatchObject({ status: "valid", format: "gpgsig", algorithm, keyFingerprint });
    expect((await verifier.verify(attach(signature), { publicKeys: [wrongKey] })).status).toBe("invalid");
    expect((await verifier.verify(attach(signature), { ...policy, allowedAlgorithms: ["rsa-sha256"] })).status).toBe("unsupported");
    expect((await verifier.verify(attach(signature), {})).status).toBe("unsupported");
    expect((await verifier.verify(attach(signature, Buffer.concat([unsigned, Buffer.from("!")])), policy)).status).toBe("invalid");
    const corrupt = openPgpSignature(unsigned, privateKey, id, {
      hash, adjust: bytes => { bytes[bytes.length - 1] ^= 1; return bytes; },
    });
    expect((await verifier.verify(attach(corrupt), policy)).status).toBe("invalid");
  }
});

test("OpenPGP v4 rejects unsupported algorithms, malformed packets and trailing signature data", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const verifier = createGitSignatureVerifier();
  const check = async (signature: string) => (await verifier.verify(attach(signature), { publicKeys: [publicKey] })).status;
  for (const id of [2, 17, 28]) expect(await check(openPgpSignature(unsigned, privateKey, id))).toBe("unsupported");
  expect(await check(openPgpSignature(unsigned, privateKey, 27, { hash: 2 }))).toBe("unsupported");
  expect(await check(openPgpSignature(unsigned, privateKey, 27, { subpackets: Buffer.from([1, 0xfe]) }))).toBe("unsupported");
  expect(await check(openPgpSignature(unsigned, privateKey, 27, { subpackets: Buffer.from([2, 2]) }))).toBe("invalid");
  for (const id of [22, 27]) {
    expect(await check(openPgpSignature(unsigned, privateKey, id, { adjust: bytes => bytes.subarray(0, -1) }))).toBe("invalid");
    expect(await check(openPgpSignature(unsigned, privateKey, id, { adjust: bytes => Buffer.concat([bytes, Buffer.from([0])]) }))).toBe("invalid");
  }
  expect(await check(openPgpSignature(unsigned, privateKey, 22, {
    adjust: bytes => { bytes.writeUInt16BE(0xffff, 0); return bytes; },
  }))).toBe("invalid");
  const valid = openPgpSignature(unsigned, privateKey, 22);
  const packet = Buffer.from(valid.split("\n").slice(2, -1).join(""), "base64");
  const extra = Buffer.concat([packet, packet]).toString("base64");
  expect(await check("-----BEGIN PGP SIGNATURE-----\n\n" + extra + "\n-----END PGP SIGNATURE-----")).toBe("invalid");
  expect(await check("-----BEGIN SIGNED MESSAGE-----")).toBe("unsupported");
});

