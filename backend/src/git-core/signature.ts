import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type { CommitObject } from "./types";
import { readSshString, readSshU32, sshMpint, sshString } from "./ssh/wire";

export type GitSignaturePolicy = {
  required?: boolean;
  publicKeys?: readonly (string | KeyObject)[];
  allowedAlgorithms?: readonly string[];
};

export type GitSignatureResult = {
  status: "valid" | "unsigned" | "unsupported" | "invalid";
  format?: "sshsig" | "gpgsig";
  algorithm?: string;
  /** SHA-256 of the trusted public key's DER-encoded SubjectPublicKeyInfo. */
  keyFingerprint?: string;
  reason?: string;
};

export interface GitSignatureVerifier {
  verify(commit: Pick<CommitObject, "body" | "headers">, policy?: GitSignaturePolicy): Promise<GitSignatureResult>;
}

// Read the raw object once. Re-encoding the other headers as UTF-8 would
// change the signed bytes for commits with a different declared encoding.
function extractSignature(body: Buffer) {
  const boundary = body.indexOf(Buffer.from("\n\n"));
  if (boundary < 0) throw new Error("missing Git commit header boundary");
  let signature: { name: string; value: string; unsigned: Buffer } | undefined;
  for (let offset = 0; offset < boundary;) {
    const end = body.indexOf(10, offset);
    const field = body.subarray(offset, Math.min(end, offset + 14)).toString("latin1");
    const match = /^(gpgsig-sha256|gpgsig|sshsig) /.exec(field);
    if (!match) { offset = end + 1; continue; }
    if (signature) throw new Error("ambiguous Git signatures");
    const start = offset;
    offset = end + 1;
    while (offset < boundary && body[offset] === 32) offset = body.indexOf(10, offset) + 1;
    if (offset - start > 1024 * 1024) throw new Error("Git signature is too large");
    const value = body.subarray(start + match[0].length, offset - 1).toString("latin1").replace(/\n /g, "\n");
    signature = { name: match[1]!, value, unsigned: Buffer.concat([body.subarray(0, start), body.subarray(offset)]) };
  }
  return signature;
}

function decodeBase64(text: string): Buffer {
  const bytes = Buffer.from(text, "base64");
  if (!bytes.length || bytes.toString("base64") !== text) throw new Error("invalid signature base64");
  return bytes;
}

function checkWithTrustedKeys(
  policy: GitSignaturePolicy, format: "sshsig" | "gpgsig", algorithm: string, verify: (key: KeyObject) => boolean,
): GitSignatureResult {
  if (policy.allowedAlgorithms && !policy.allowedAlgorithms.includes(algorithm)) {
    return { status: "unsupported", format, algorithm, reason: "algorithm is not allowed" };
  }
  if (!policy.publicKeys?.length) return { status: "unsupported", format, algorithm, reason: "no public key policy" };
  for (const material of policy.publicKeys) {
    try {
      const key = typeof material === "string" ? createPublicKey(material) : material;
      if (key.type !== "public" || !verify(key)) continue;
      const der = key.export({ type: "spki", format: "der" });
      const keyFingerprint = createHash("sha256").update(der).digest("hex");
      return { status: "valid", format, algorithm, keyFingerprint };
    } catch { /* A malformed or inapplicable key cannot grant trust. */ }
  }
  return { status: "invalid", format, algorithm, reason: "signature verification failed" };
}

// Compare the complete canonical OpenSSH public-key blob, including its
// algorithm, against the configured key. The embedded key never grants trust.
function sshPublicBlob(key: KeyObject, algorithm: string): Buffer | undefined {
  const jwk = key.export({ format: "jwk" });
  if (algorithm === "ssh-ed25519" && jwk.kty === "OKP" && jwk.crv === "Ed25519" && jwk.x) {
    return Buffer.concat([sshString(algorithm), sshString(Buffer.from(jwk.x, "base64url"))]);
  }
  if (algorithm === "ecdsa-sha2-nistp256" && jwk.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y) {
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
    return Buffer.concat([sshString(algorithm), sshString("nistp256"), sshString(point)]);
  }
  if (algorithm.startsWith("rsa-sha2-") && key.asymmetricKeyType === "rsa" && jwk.e && jwk.n) {
    return Buffer.concat([sshString("ssh-rsa"), sshMpint(Buffer.from(jwk.e, "base64url")), sshMpint(Buffer.from(jwk.n, "base64url"))]);
  }
  return undefined;
}

function leftPad(bytes: Buffer, width: number): Buffer {
  if (bytes.length > width) throw new Error("oversized signature integer");
  return Buffer.concat([Buffer.alloc(width - bytes.length), bytes]);
}

function sshP256Signature(bytes: Buffer) {
  const r = readSshString(bytes, 0);
  const s = readSshString(bytes, r.next);
  if (s.next !== bytes.length) throw new Error("trailing ECDSA signature data");
  return Buffer.concat([r.value, s.value].map(part => {
    if (!part.length || part[0] >= 128 || (part[0] === 0 && !(part[1] & 128))) throw new Error("invalid ECDSA mpint");
    return leftPad(part[0] === 0 ? part.subarray(1) : part, 32);
  }));
}

function sshSignature(value: string, commit: Buffer, policy: GitSignaturePolicy): GitSignatureResult {
  const armor = /^-----BEGIN SSH SIGNATURE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END SSH SIGNATURE-----$/.exec(value.trim());
  if (!armor) throw new Error("invalid SSH signature armor");
  const wire = decodeBase64(armor[1]!.replace(/[\r\n]/g, ""));
  if (!wire.subarray(0, 6).equals(Buffer.from("SSHSIG"))) throw new Error("invalid SSH signature magic");
  const version = readSshU32(wire, 6);
  if (version.value !== 1) return { status: "unsupported", format: "sshsig", reason: "unsupported SSH signature version" };
  const publicBlob = readSshString(wire, version.next);
  const namespace = readSshString(wire, publicBlob.next);
  const reserved = readSshString(wire, namespace.next);
  const hash = readSshString(wire, reserved.next);
  const blob = readSshString(wire, hash.next);
  if (blob.next !== wire.length || !namespace.value.equals(Buffer.from("git")) || reserved.value.length) {
    throw new Error("invalid Git SSH signature envelope");
  }
  const hashName = hash.value.toString("latin1");
  if (hashName !== "sha256" && hashName !== "sha512") return { status: "unsupported", format: "sshsig", reason: "unsupported SSH signature digest" };
  const name = readSshString(blob.value, 0);
  const signature = readSshString(blob.value, name.next);
  if (signature.next !== blob.value.length) throw new Error("trailing SSH signature data");
  const algorithm = name.value.toString("latin1");
  if (!["ssh-ed25519", "ecdsa-sha2-nistp256", "rsa-sha2-256", "rsa-sha2-512"].includes(algorithm)) {
    return { status: "unsupported", format: "sshsig", reason: "unsupported SSH signature algorithm" };
  }
  const digest = createHash(hashName).update(commit).digest();
  const data = Buffer.concat([Buffer.from("SSHSIG"), wire.subarray(publicBlob.next, hash.next), sshString(digest)]);
  return checkWithTrustedKeys(policy, "sshsig", algorithm, key => {
    if (!sshPublicBlob(key, algorithm)?.equals(publicBlob.value)) return false;
    if (algorithm === "ssh-ed25519") return cryptoVerify(null, data, key, signature.value);
    if (algorithm === "ecdsa-sha2-nistp256") {
      return cryptoVerify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sshP256Signature(signature.value));
    }
    return cryptoVerify(algorithm === "rsa-sha2-512" ? "sha512" : "sha256", data, key, signature.value);
  });
}

const openPgpHashAlgorithms: Record<number, { name: string; node: string }> = {
  2: { name: "sha1", node: "sha1" },
  8: { name: "sha256", node: "sha256" },
  9: { name: "sha384", node: "sha384" },
  10: { name: "sha512", node: "sha512" },
  11: { name: "sha224", node: "sha224" },
};

function decodeOpenPgpArmor(value: string): Buffer {
  const match = /-----BEGIN PGP SIGNATURE-----([\s\S]*?)-----END PGP SIGNATURE-----/.exec(value.trim());
  if (!match) throw new Error("invalid OpenPGP armor");
  const lines = match[1]!.replace(/\r/g, "").split("\n");
  let body = false;
  const encoded: string[] = [];
  for (const line of lines) {
    if (!body) {
      if (!line.trim()) body = true;
      continue;
    }
    if (!line || line.startsWith("=")) continue;
    encoded.push(line.trim());
  }
  const text = encoded.join("");
  if (!text || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 === 1) throw new Error("invalid OpenPGP base64");
  return Buffer.from(text, "base64");
}

function readOpenPgpPacket(input: Buffer): Buffer {
  if (!input.length || !(input[0]! & 0x80)) throw new Error("invalid OpenPGP packet header");
  const first = input[0]!;
  if (first & 0x40) {
    const tag = first & 0x3f;
    if (tag !== 2) throw new Error("OpenPGP packet is not a signature");
    let offset = 1;
    const chunks: Buffer[] = [];
    for (;;) {
      if (offset >= input.length) throw new Error("truncated OpenPGP packet length");
      const value = input[offset++]!;
      if (value < 192) {
        const end = offset + value;
        if (end > input.length) throw new Error("truncated OpenPGP packet");
        chunks.push(input.subarray(offset, end));
        offset = end;
        break;
      }
      if (value < 224) {
        if (offset >= input.length) throw new Error("truncated OpenPGP packet length");
        const length = ((value - 192) << 8) + input[offset++]! + 192;
        const end = offset + length;
        if (end > input.length) throw new Error("truncated OpenPGP packet");
        chunks.push(input.subarray(offset, end));
        offset = end;
        break;
      }
      if (value === 255) {
        if (offset + 4 > input.length) throw new Error("truncated OpenPGP packet length");
        const length = input.readUInt32BE(offset); offset += 4;
        const end = offset + length;
        if (end > input.length) throw new Error("truncated OpenPGP packet");
        chunks.push(input.subarray(offset, end));
        offset = end;
        break;
      }
      const length = 1 << (value & 0x1f);
      const end = offset + length;
      if (end > input.length) throw new Error("truncated OpenPGP partial packet");
      chunks.push(input.subarray(offset, end));
      offset = end;
    }
    return Buffer.concat(chunks);
  }
  const tag = (first >> 2) & 0x0f;
  if (tag !== 2) throw new Error("OpenPGP packet is not a signature");
  const lengthType = first & 3;
  let offset = 1;
  let length: number;
  if (lengthType === 0) {
    if (offset >= input.length) throw new Error("truncated OpenPGP packet length");
    length = input[offset++]!;
  } else if (lengthType === 1) {
    if (offset + 2 > input.length) throw new Error("truncated OpenPGP packet length");
    length = input.readUInt16BE(offset); offset += 2;
  } else if (lengthType === 2) {
    length = input.length - offset;
  } else {
    throw new Error("indeterminate OpenPGP packet length");
  }
  if (offset + length > input.length) throw new Error("truncated OpenPGP packet");
  return input.subarray(offset, offset + length);
}

function readMpi(input: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 2 > input.length) throw new Error("truncated OpenPGP MPI");
  const bits = input.readUInt16BE(offset);
  const length = Math.ceil(bits / 8);
  const start = offset + 2;
  const end = start + length;
  if (end > input.length) throw new Error("truncated OpenPGP MPI");
  return { value: input.subarray(start, end), next: end };
}

function rsaWidth(key: KeyObject, signature: Buffer): number {
  const details = key.asymmetricKeyDetails as { modulusLength?: number } | undefined;
  if (details?.modulusLength) return Math.ceil(details.modulusLength / 8);
  try {
    const jwk = key.export({ format: "jwk" }) as { n?: string };
    if (jwk.n) return Math.ceil(Buffer.from(jwk.n, "base64url").length);
  } catch { /* fall back to the MPI width below */ }
  return signature.length;
}

function openPgpSignature(value: string, commit: Buffer, keys: readonly (string | KeyObject)[], policy: GitSignaturePolicy): GitSignatureResult {
  let packet: Buffer;
  try { packet = readOpenPgpPacket(decodeOpenPgpArmor(value)); }
  catch (error) { return { status: "invalid", format: "gpgsig", reason: error instanceof Error ? error.message : "invalid OpenPGP signature" }; }
  if (packet.length < 10 || packet[0] !== 4) return { status: "unsupported", format: "gpgsig", reason: "OpenPGP signature version is unsupported" };
  const signatureType = packet[1]!;
  const publicKeyAlgorithm = packet[2]!;
  const hashAlgorithm = openPgpHashAlgorithms[packet[3]!];
  if (signatureType !== 0) return { status: "unsupported", format: "gpgsig", reason: "non-document OpenPGP signature type is unsupported" };
  if (!hashAlgorithm) return { status: "unsupported", format: "gpgsig", reason: "OpenPGP digest algorithm is unsupported" };
  const algorithm = publicKeyAlgorithm === 1 || publicKeyAlgorithm === 2 ? `rsa-${hashAlgorithm.name}` : `openpgp-${publicKeyAlgorithm}-${hashAlgorithm.name}`;
  if (policy.allowedAlgorithms && !policy.allowedAlgorithms.includes(algorithm)) return { status: "unsupported", format: "gpgsig", algorithm, reason: "algorithm is not allowed" };
  if (publicKeyAlgorithm !== 1 && publicKeyAlgorithm !== 2) return { status: "unsupported", format: "gpgsig", algorithm, reason: "OpenPGP public-key algorithm is unsupported" };
  const hashedLength = packet.readUInt16BE(4);
  const hashedEnd = 6 + hashedLength;
  if (hashedEnd + 2 > packet.length) return { status: "invalid", format: "gpgsig", algorithm, reason: "truncated OpenPGP hashed subpackets" };
  const unhashedLength = packet.readUInt16BE(hashedEnd);
  const signatureOffset = hashedEnd + 2 + unhashedLength;
  if (signatureOffset + 2 > packet.length) return { status: "invalid", format: "gpgsig", algorithm, reason: "truncated OpenPGP unhashed subpackets" };
  const digestPrefix = packet.subarray(0, hashedEnd);
  const trailer = Buffer.alloc(6);
  trailer[0] = 4; trailer[1] = 0xff; trailer.writeUInt32BE(digestPrefix.length, 2);
  const signedBytes = Buffer.concat([commit, digestPrefix, trailer]);
  const digest = createHash(hashAlgorithm.node).update(signedBytes).digest();
  if (packet[signatureOffset] !== digest[0] || packet[signatureOffset + 1] !== digest[1]) return { status: "invalid", format: "gpgsig", algorithm, reason: "OpenPGP digest prefix mismatch" };
  const mpi = readMpi(packet, signatureOffset + 2);
  if (mpi.next !== packet.length) return { status: "invalid", format: "gpgsig", algorithm, reason: "trailing OpenPGP signature data" };
  if (!keys.length) return { status: "unsupported", format: "gpgsig", algorithm, reason: "no public key policy" };
  for (const material of keys) {
    try {
      const key = typeof material === "string" ? createPublicKey(material) : material;
      const signature = Buffer.alloc(rsaWidth(key, mpi.value));
      if (mpi.value.length > signature.length) continue;
      mpi.value.copy(signature, signature.length - mpi.value.length);
      if (cryptoVerify(hashAlgorithm.node, signedBytes, key, signature)) return { status: "valid", format: "gpgsig", algorithm };
    } catch { /* try the next key */ }
  }
  return { status: "invalid", format: "gpgsig", algorithm, reason: "OpenPGP signature verification failed" };
}

class DefaultGitSignatureVerifier implements GitSignatureVerifier {
  async verify(commit: Pick<CommitObject, "body" | "headers">, policy: GitSignaturePolicy = {}): Promise<GitSignatureResult> {
    let format: GitSignatureResult["format"];
    try {
      const signature = extractSignature(commit.body);
      const headers = commit.headers.filter(([key]) => key === "sshsig" || key === "gpgsig" || key === "gpgsig-sha256");
      if (headers.length && (headers.length !== 1 || headers[0]![0] !== signature?.name || headers[0]![1] !== signature?.value)) {
        throw new Error("inconsistent Git signature headers");
      }
      if (!signature) return policy.required ? { status: "invalid", reason: "GIT_SIGNATURE_REQUIRED" } : { status: "unsigned" };
      const { name, value, unsigned } = signature;
      if (name === "sshsig" || value.startsWith("-----BEGIN SSH SIGNATURE-----")) {
        format = "sshsig";
        return sshSignature(value, unsigned, policy);
      }
      format = "gpgsig";
      if (value.startsWith("-----BEGIN ") && !value.startsWith("-----BEGIN PGP SIGNATURE-----")) {
        return { status: "unsupported", format, reason: "unsupported Git signature format" };
      }
      return openPgpSignature(value, unsigned, policy.publicKeys ?? [], policy);
    } catch (error) {
      return { status: "invalid", format, reason: error instanceof Error ? error.message : "malformed Git signature" };
    }
  }
}

export function createGitSignatureVerifier(): GitSignatureVerifier { return new DefaultGitSignatureVerifier(); }

