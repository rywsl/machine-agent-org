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

const openPgpHashes: Record<number, string> = { 8: "sha256", 9: "sha384", 10: "sha512" };
const openPgpSigners: Record<number, string> = { 1: "rsa", 3: "rsa", 19: "ecdsa-p256", 22: "eddsa-legacy", 27: "ed25519" };

function decodeOpenPgpArmor(value: string): Buffer {
  const lines = value.trim().replace(/\r\n/g, "\n").split("\n");
  if (lines.shift() !== "-----BEGIN PGP SIGNATURE-----" || lines.pop() !== "-----END PGP SIGNATURE-----") {
    throw new Error("invalid OpenPGP armor");
  }
  const separator = lines.indexOf("");
  if (separator < 0 || lines.slice(0, separator).some(line => !/^[\w-]+: /.test(line))) throw new Error("invalid OpenPGP armor headers");
  // RFC 9580 section 6.1. CRC24 is optional and carries no signature authority.
  if (/^=[A-Za-z0-9+/]{4}$/.test(lines.at(-1) ?? "")) lines.pop();
  return decodeBase64(lines.slice(separator + 1).join(""));
}

function readOpenPgpPacket(input: Buffer): Buffer {
  // Accept exactly one signature packet. Partial lengths are not permitted
  // for signatures, and the old-format indeterminate length is ambiguous.
  const header = input[0];
  let offset = 1, length: number;
  if (header === 0xc2) {
    const first = input.readUInt8(offset++);
    if (first < 192) length = first;
    else if (first < 224) length = ((first - 192) << 8) + input.readUInt8(offset++) + 192;
    else if (first === 255) { length = input.readUInt32BE(offset); offset += 4; }
    else throw new Error("partial OpenPGP signature packet length");
  } else if (header === 0x88 || header === 0x89 || header === 0x8a) {
    const width = 1 << (header & 3);
    length = input.readUIntBE(offset, width);
    offset += width;
  } else throw new Error("invalid OpenPGP signature packet header");
  if (offset + length !== input.length) throw new Error("invalid OpenPGP signature packet length");
  return input.subarray(offset);
}

function checkOpenPgpSubpackets(bytes: Buffer): boolean {
  for (let offset = 0; offset < bytes.length;) {
    const first = bytes[offset++]!;
    let length = first;
    if (first === 255) {
      length = bytes.readUInt32BE(offset);
      offset += 4;
    } else if (first >= 192) length = ((first - 192) << 8) + bytes.readUInt8(offset++) + 192;
    if (!length || offset + length > bytes.length) throw new Error("invalid OpenPGP subpacket length");
    const type = bytes[offset]!;
    if ((type & 0x7f) === 2 && length !== 5) throw new Error("invalid OpenPGP creation time");
    if ((type & 0x80) && (type & 0x7f) !== 2) return false;
    offset += length;
  }
  return true;
}

function readMpi(input: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 2 > input.length) throw new Error("truncated OpenPGP MPI");
  const bits = input.readUInt16BE(offset);
  const length = Math.ceil(bits / 8);
  const start = offset + 2;
  const end = start + length;
  if (end > input.length) throw new Error("truncated OpenPGP MPI");
  if (!bits || !input[start] || bits !== 8 * (length - 1) + 32 - Math.clz32(input[start])) {
    throw new Error("non-canonical OpenPGP MPI");
  }
  return { value: input.subarray(start, end), next: end };
}

function openPgpSignatureBytes(input: Buffer, signer: string): Buffer {
  // RFC 9580 sections 5.2.3.1–4. Legacy Ed25519 MPIs wrap the native
  // octet strings, so restore stripped leading zeros without reversing them.
  if (signer === "ed25519") {
    if (input.length !== 64) throw new Error("invalid Ed25519 signature length");
    return input;
  }
  const first = readMpi(input, 0);
  if (signer === "rsa") {
    if (first.next !== input.length) throw new Error("trailing RSA signature data");
    return first.value;
  }
  const second = readMpi(input, first.next);
  if (second.next !== input.length) throw new Error("trailing signature data");
  return Buffer.concat([leftPad(first.value, 32), leftPad(second.value, 32)]);
}

function openPgpSignature(value: string, commit: Buffer, policy: GitSignaturePolicy): GitSignatureResult {
  const packet = readOpenPgpPacket(decodeOpenPgpArmor(value));
  if (packet[0] !== 4) return { status: "unsupported", format: "gpgsig", reason: "OpenPGP signature version is unsupported" };
  if (packet.length < 10) throw new Error("truncated OpenPGP signature");
  if (packet[1] !== 0) return { status: "unsupported", format: "gpgsig", reason: "OpenPGP signature type is unsupported" };
  const signer = openPgpSigners[packet[2]!];
  const hash = openPgpHashes[packet[3]!];
  if (!signer || !hash) return { status: "unsupported", format: "gpgsig", reason: "OpenPGP signature algorithm is unsupported" };
  const algorithm = signer + "-" + hash;
  const hashedEnd = 6 + packet.readUInt16BE(4);
  if (hashedEnd + 2 > packet.length) throw new Error("truncated OpenPGP hashed subpackets");
  const signatureOffset = hashedEnd + 2 + packet.readUInt16BE(hashedEnd);
  if (signatureOffset + 2 > packet.length) throw new Error("truncated OpenPGP unhashed subpackets");
  if (!checkOpenPgpSubpackets(packet.subarray(6, hashedEnd)) || !checkOpenPgpSubpackets(packet.subarray(hashedEnd + 2, signatureOffset))) {
    return { status: "unsupported", format: "gpgsig", algorithm, reason: "unsupported critical OpenPGP subpacket" };
  }
  const trailer = Buffer.alloc(6);
  trailer[0] = 4; trailer[1] = 0xff; trailer.writeUInt32BE(hashedEnd, 2);
  const signedBytes = Buffer.concat([commit, packet.subarray(0, hashedEnd), trailer]);
  const digest = createHash(hash).update(signedBytes).digest();
  if (!digest.subarray(0, 2).equals(packet.subarray(signatureOffset, signatureOffset + 2))) {
    return { status: "invalid", format: "gpgsig", algorithm, reason: "OpenPGP digest prefix mismatch" };
  }
  const signature = openPgpSignatureBytes(packet.subarray(signatureOffset + 2), signer);
  return checkWithTrustedKeys(policy, "gpgsig", algorithm, key => {
    if (signer === "rsa") {
      if (key.asymmetricKeyType !== "rsa") return false;
      const modulus = key.export({ format: "jwk" }).n;
      return !!modulus && cryptoVerify(hash, signedBytes, key, leftPad(signature, Buffer.from(modulus, "base64url").length));
    }
    if (signer === "ecdsa-p256") {
      return key.asymmetricKeyType === "ec" && key.export({ format: "jwk" }).crv === "P-256"
        && cryptoVerify(hash, signedBytes, { key, dsaEncoding: "ieee-p1363" }, signature);
    }
    return key.asymmetricKeyType === "ed25519" && cryptoVerify(null, digest, key, signature);
  });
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
      return openPgpSignature(value, unsigned, policy);
    } catch (error) {
      return { status: "invalid", format, reason: error instanceof Error ? error.message : "malformed Git signature" };
    }
  }
}

export function createGitSignatureVerifier(): GitSignatureVerifier { return new DefaultGitSignatureVerifier(); }

