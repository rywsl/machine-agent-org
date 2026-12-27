import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { canonicalBytes, digestBytes, SystemClock, utcIso, type Clock } from "./legacy/foundation";

export const releaseSigningSchema = "mao.release-signing/1";
export type ReleaseFile = { path: string; digest: string; size: number };
export type ReleaseManifest = {
  schema: typeof releaseSigningSchema;
  releaseId: string;
  version: string;
  createdAt: string;
  files: ReleaseFile[];
  metadata?: Record<string, string>;
};
export type SignedReleaseManifest = {
  schema: typeof releaseSigningSchema;
  manifest: ReleaseManifest;
  manifestDigest: string;
  algorithm: "ed25519";
  keyId: string;
  signature: string;
};

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const fail = (message: string): never => { throw new Error(`release-signing-${message}`); };

function assertManifest(value: unknown): asserts value is ReleaseManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("manifest-invalid");
  const item = value as ReleaseManifest;
  if (item.schema !== releaseSigningSchema || typeof item.releaseId !== "string" || !idPattern.test(item.releaseId)
    || typeof item.version !== "string" || !versionPattern.test(item.version)
    || typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt))
    || !Array.isArray(item.files) || item.files.length === 0 || item.files.length > 20_000) fail("manifest-invalid");
  const seen = new Set<string>();
  for (const file of item.files) {
    if (!file || typeof file.path !== "string" || !/^[A-Za-z0-9._/@+-]+$/.test(file.path)
      || file.path.split("/").some(part => !part || part === "." || part === "..")
      || seen.has(file.path) || !digestPattern.test(file.digest) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 1024 ** 3) fail("manifest-file-invalid");
    seen.add(file.path);
  }
  if (item.metadata !== undefined && (!item.metadata || typeof item.metadata !== "object" || Array.isArray(item.metadata)
    || Object.entries(item.metadata).some(([key, value]) => !/^[A-Za-z0-9_.-]{1,64}$/.test(key) || typeof value !== "string" || value.length > 1024))) fail("manifest-metadata-invalid");
}

function publicKeyId(key: KeyObject): string {
  const der = key.export({ type: "spki", format: "der" } as unknown as { type: "spki"; format: "pem" }) as Buffer;
  return digestBytes(new Uint8Array(der));
}

export function releaseManifestDigest(manifest: ReleaseManifest): string {
  assertManifest(manifest);
  return digestBytes(canonicalBytes(manifest));
}

export function generateReleaseSigningKeyPair(paths?: { privatePath?: string; publicPath?: string }) {
  const pair = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const publicKey = createPublicKey(pair.publicKey);
  const keyId = publicKeyId(publicKey);
  if (paths?.privatePath || paths?.publicPath) {
    const privatePath = paths.privatePath ?? fail("key-path-invalid");
    const publicPath = paths.publicPath ?? fail("key-path-invalid");
    if (!isAbsolute(privatePath) || !isAbsolute(publicPath)) fail("key-path-invalid");
    mkdirSync(dirname(privatePath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(publicPath), { recursive: true, mode: 0o755 });
    writeFileSync(privatePath, pair.privateKey, { mode: 0o600, flag: "wx", encoding: "utf8" });
    writeFileSync(publicPath, pair.publicKey, { mode: 0o644, flag: "wx", encoding: "utf8" });
    try { chmodSync(privatePath, 0o600); chmodSync(publicPath, 0o644); } catch { /* Windows ACLs are managed by the host. */ }
  }
  return { ...pair, keyId };
}

function privateKey(value: string | KeyObject): KeyObject { const key = typeof value === "string" ? createPrivateKey(value) : value; if (key.asymmetricKeyType !== "ed25519") fail("private-key-invalid"); return key; }
function publicKey(value: string | KeyObject): KeyObject { const key = typeof value === "string" ? createPublicKey(value) : value; if (key.asymmetricKeyType !== "ed25519") fail("public-key-invalid"); return key; }

export function signReleaseManifest(manifest: ReleaseManifest, key: string | KeyObject): SignedReleaseManifest {
  assertManifest(manifest);
  const privateKeyObject = privateKey(key);
  const publicKeyObject = createPublicKey(privateKeyObject);
  const bytes = canonicalBytes(manifest);
  return { schema: releaseSigningSchema, manifest, manifestDigest: digestBytes(bytes), algorithm: "ed25519", keyId: publicKeyId(publicKeyObject), signature: sign(null, bytes, privateKeyObject).toString("base64") };
}

export function verifyReleaseManifest(value: unknown, key: string | KeyObject): ReleaseManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("envelope-invalid");
  const envelope = value as SignedReleaseManifest;
  assertManifest(envelope.manifest);
  if (envelope.schema !== releaseSigningSchema || envelope.algorithm !== "ed25519" || typeof envelope.signature !== "string"
    || envelope.signature !== Buffer.from(envelope.signature, "base64").toString("base64") || !digestPattern.test(envelope.manifestDigest)) fail("envelope-invalid");
  const bytes = canonicalBytes(envelope.manifest);
  if (digestBytes(bytes) !== envelope.manifestDigest) fail("digest-mismatch");
  const publicKeyObject = publicKey(key);
  if (publicKeyId(publicKeyObject) !== envelope.keyId || !verify(null, bytes, publicKeyObject, Buffer.from(envelope.signature, "base64"))) fail("signature-invalid");
  return envelope.manifest;
}

export function readReleaseSigningKey(path: string, kind: "private" | "public"): string {
  if (!isAbsolute(path)) fail("key-path-invalid");
  const text = readFileSync(resolve(path), "utf8");
  if (!text.trim() || !text.includes(kind === "private" ? "PRIVATE KEY" : "PUBLIC KEY")) fail("key-file-invalid");
  return text;
}

export function buildReleaseManifest(input: { releaseId: string; version: string; files: Array<{ path: string; digest: string; size: number }>; metadata?: Record<string, string>; createdAt?: string }, clock: Clock = new SystemClock()): ReleaseManifest {
  const manifest: ReleaseManifest = { schema: releaseSigningSchema, releaseId: input.releaseId, version: input.version, createdAt: input.createdAt ?? utcIso(clock.now()), files: [...input.files].sort((a, b) => a.path.localeCompare(b.path)), ...(input.metadata ? { metadata: { ...input.metadata } } : {}) };
  assertManifest(manifest);
  return manifest;
}
