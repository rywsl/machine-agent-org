import { createHash, createPublicKey, verify as cryptoVerify, timingSafeEqual, type KeyObject } from "node:crypto";
import type { CommitObject } from "./types";

export type GitSignaturePolicy = {
  required?: boolean;
  publicKeys?: readonly (string | KeyObject)[];
  allowedAlgorithms?: readonly string[];
};

export type GitSignatureResult = {
  status: "valid" | "unsigned" | "unsupported" | "invalid";
  format?: "sshsig" | "gpgsig";
  algorithm?: string;
  reason?: string;
};

export interface GitSignatureVerifier {
  verify(commit: Pick<CommitObject, "body" | "headers">, policy?: GitSignaturePolicy): Promise<GitSignatureResult>;
}

function wireString(value: Uint8Array): Buffer {
  const result = Buffer.alloc(4 + value.byteLength);
  result.writeUInt32BE(value.byteLength, 0);
  Buffer.from(value).copy(result, 4);
  return result;
}

function readWireString(value: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 4 > value.length) throw new Error("truncated SSH signature");
  const length = value.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (end > value.length) throw new Error("truncated SSH signature");
  return { value: value.subarray(start, end), next: end };
}

function signatureHeaderValue(commit: Pick<CommitObject, "body" | "headers">, name: "sshsig" | "gpgsig") {
  const header = commit.headers.find(([key]) => key === name)?.[1];
  if (header) return header;
  const boundary = commit.body.indexOf(Buffer.from("\n\n"));
  if (boundary < 0) return undefined;
  const lines = commit.body.subarray(0, boundary).toString("utf8").split("\n");
  const values: string[] = [];
  let active = false;
  for (const line of lines) {
    if (line.startsWith(name + " ")) {
      values.push(line.slice(name.length + 1)); active = true;
    } else if (active && line.startsWith(" ")) values.push(line.slice(1));
    else active = false;
  }
  return values.length ? values.join("\n") : undefined;
}

function unsignedCommitBody(body: Buffer): Buffer {
  const boundary = body.indexOf(Buffer.from("\n\n"));
  if (boundary < 0) return body;
  const lines = body.subarray(0, boundary).toString("utf8").split("\n");
  const output: string[] = [];
  let skip = false;
  for (const line of lines) {
    if (/^(?:gpgsig|sshsig) /.test(line)) { skip = true; continue; }
    if (skip && line.startsWith(" ")) continue;
    skip = false; output.push(line);
  }
  return Buffer.concat([Buffer.from(output.join("\n")), Buffer.from("\n\n"), body.subarray(boundary + 2)]);
}

function decodeSshSignature(value: string): { algorithm: string; signature: Buffer; namespace: Buffer; reserved: Buffer; hashAlgorithm: string } {
  const base64 = value.replace(/-----BEGIN SSH SIGNATURE-----/g, "").replace(/-----END SSH SIGNATURE-----/g, "").replace(/\s+/g, "");
  const wire = Buffer.from(base64, "base64");
  if (wire.subarray(0, 6).toString("ascii") !== "SSHSIG") throw new Error("invalid SSH signature magic");
  let offset = 6;
  const namespace = readWireString(wire, offset); offset = namespace.next;
  const reserved = readWireString(wire, offset); offset = reserved.next;
  const hashAlgorithm = readWireString(wire, offset); offset = hashAlgorithm.next;
  const signatureBlob = readWireString(wire, offset).value;
  const algorithm = readWireString(signatureBlob, 0);
  const signature = readWireString(signatureBlob, algorithm.next);
  if (signature.next !== signatureBlob.length) throw new Error("trailing SSH signature data");
  return { algorithm: algorithm.value.toString("ascii"), signature: signature.value, namespace: namespace.value, reserved: reserved.value, hashAlgorithm: hashAlgorithm.value.toString("ascii") };
}

function sshSignedData(namespace: Buffer, reserved: Buffer, hashAlgorithm: string, commit: Buffer): Buffer {
  const normalized = hashAlgorithm.toLowerCase();
  if (normalized !== "sha256" && normalized !== "sha512") throw new Error("unsupported SSH signature digest");
  const digest = normalized === "sha256" ? createHash("sha256").update(commit).digest() : createHash("sha512").update(commit).digest();
  return Buffer.concat([Buffer.from("SSHSIG"), wireString(namespace), wireString(reserved), wireString(Buffer.from(normalized)), wireString(digest)]);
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
    const sshsig = signatureHeaderValue(commit, "sshsig");
    const gpgsig = signatureHeaderValue(commit, "gpgsig");
    if (!sshsig && !gpgsig) return policy.required ? { status: "invalid", reason: "GIT_SIGNATURE_REQUIRED" } : { status: "unsigned" };
    if (sshsig) {
      let parsed: ReturnType<typeof decodeSshSignature>;
      try { parsed = decodeSshSignature(sshsig); } catch (error) { return { status: "invalid", format: "sshsig", reason: error instanceof Error ? error.message : "invalid SSH signature" }; }
      if (policy.allowedAlgorithms && !policy.allowedAlgorithms.includes(parsed.algorithm)) return { status: "unsupported", format: "sshsig", algorithm: parsed.algorithm, reason: "algorithm is not allowed" };
      const keys = policy.publicKeys ?? [];
      if (!keys.length) return { status: "unsupported", format: "sshsig", algorithm: parsed.algorithm, reason: "no public key policy" };
      let keyError = false;
      for (const material of keys) {
        try {
          const key = typeof material === "string" ? createPublicKey(material) : material;
          const digest = parsed.algorithm === "rsa-sha2-512" ? "RSA-SHA512" : parsed.algorithm === "rsa-sha2-256" ? "RSA-SHA256" : parsed.algorithm.startsWith("ecdsa-") ? "SHA256" : null;
          const valid = cryptoVerify(digest, sshSignedData(parsed.namespace, parsed.reserved, parsed.hashAlgorithm, unsignedCommitBody(Buffer.from(commit.body))), key, parsed.signature);
          if (valid) return { status: "valid", format: "sshsig", algorithm: parsed.algorithm };
        } catch { keyError = true; }
      }
      return { status: keyError ? "invalid" : "invalid", format: "sshsig", algorithm: parsed.algorithm, reason: "signature verification failed" };
    }
    return openPgpSignature(gpgsig!, unsignedCommitBody(Buffer.from(commit.body)), policy.publicKeys ?? [], policy);
  }
}

export function createGitSignatureVerifier(): GitSignatureVerifier { return new DefaultGitSignatureVerifier(); }

