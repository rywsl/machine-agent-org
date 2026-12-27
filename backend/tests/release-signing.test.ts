import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildReleaseManifest, generateReleaseSigningKeyPair, releaseManifestDigest, signReleaseManifest, verifyReleaseManifest } from "../src/release-signing";

test("release signing generates an Ed25519 self-signed envelope and verifies its canonical digest", () => {
  const keys = generateReleaseSigningKeyPair();
  const manifest = buildReleaseManifest({ releaseId: "mao-ci", version: "ci-1", createdAt: "2026-12-27T00:00:00.000Z", files: [
    { path: "backend/src/index.ts", digest: "sha256:" + "a".repeat(64), size: 10 },
    { path: "frontend/dist/index.html", digest: "sha256:" + "b".repeat(64), size: 20 },
  ], metadata: { channel: "ci" } });
  const signed = signReleaseManifest(manifest, keys.privateKey);
  expect(signed.manifestDigest).toBe(releaseManifestDigest(manifest));
  expect(signed.keyId).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(verifyReleaseManifest(signed, keys.publicKey)).toEqual(manifest);
});

test("release signing is invariant to file input order and rejects tampering or a wrong key", () => {
  const first = generateReleaseSigningKeyPair();
  const second = generateReleaseSigningKeyPair();
  const createdAt = "2026-12-27T00:00:00.000Z";
  const a = buildReleaseManifest({ releaseId: "mao", version: "1", createdAt, files: [{ path: "z.txt", digest: "sha256:" + "c".repeat(64), size: 1 }, { path: "a.txt", digest: "sha256:" + "d".repeat(64), size: 2 }] });
  const b = buildReleaseManifest({ releaseId: "mao", version: "1", createdAt, files: [{ path: "a.txt", digest: "sha256:" + "d".repeat(64), size: 2 }, { path: "z.txt", digest: "sha256:" + "c".repeat(64), size: 1 }] });
  expect(releaseManifestDigest(a)).toBe(releaseManifestDigest(b));
  const signed = signReleaseManifest(a, first.privateKey);
  expect(() => verifyReleaseManifest({ ...signed, manifest: { ...signed.manifest, version: "2" } }, first.publicKey)).toThrow("digest-mismatch");
  expect(() => verifyReleaseManifest(signed, second.publicKey)).toThrow("signature-invalid");
});

test("release signing persists a self-signed CI fixture without external tools", async () => {
  const root = await mkdtemp(join(process.cwd(), "tmp", "release-signing-"));
  try {
    const privatePath = join(root, "private.pem");
    const publicPath = join(root, "public.pem");
    const keys = generateReleaseSigningKeyPair({ privatePath, publicPath });
    const manifest = buildReleaseManifest({ releaseId: "ci-fixture", version: "0.0.1", files: [{ path: "fixture.txt", digest: "sha256:" + "e".repeat(64), size: 3 }] });
    const signed = signReleaseManifest(manifest, await Bun.file(privatePath).text());
    expect(verifyReleaseManifest(JSON.parse(JSON.stringify(signed)), await Bun.file(publicPath).text())).toEqual(manifest);
    expect(keys.keyId).toBe(signed.keyId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("release signing rejects traversal, duplicate files and unsupported key types", () => {
  expect(() => buildReleaseManifest({ releaseId: "mao", version: "1", files: [{ path: "../secret", digest: "sha256:" + "a".repeat(64), size: 1 }] })).toThrow("manifest-file-invalid");
  expect(() => buildReleaseManifest({ releaseId: "mao", version: "1", files: [
    { path: "same", digest: "sha256:" + "a".repeat(64), size: 1 }, { path: "same", digest: "sha256:" + "a".repeat(64), size: 1 },
  ] })).toThrow("manifest-file-invalid");
  expect(() => signReleaseManifest(buildReleaseManifest({ releaseId: "mao", version: "1", files: [{ path: "a", digest: "sha256:" + "a".repeat(64), size: 1 }] }), "not-a-key")).toThrow();
});
