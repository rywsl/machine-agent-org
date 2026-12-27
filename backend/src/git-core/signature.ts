import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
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
    return { status: "unsupported", format: "gpgsig", reason: "OpenPGP commit signatures require an in-process verifier" };
  }
}

export function createGitSignatureVerifier(): GitSignatureVerifier { return new DefaultGitSignatureVerifier(); }

