import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { GitRepository } from "../src/git-core/repository";
import { SHA256_FORMAT } from "../src/git-core/types";
import { deflate, gitBundle, loose, objectDigest, readGitBundle, unpackGit, SHA256_PACK_FORMAT, type GitObject } from "../src/machine-git-pack";

function encodeVarint(value: number) {
  const bytes: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value) byte |= 0x80;
    bytes.push(byte);
  } while (value);
  return Buffer.from(bytes);
}

function packEntryHeader(type: number, size: number) {
  const bytes: number[] = [];
  let byte = (type << 4) | (size & 0x0f);
  size = Math.floor(size / 16);
  while (size) {
    bytes.push(byte | 0x80);
    byte = size & 0x7f;
    size = Math.floor(size / 128);
  }
  bytes.push(byte);
  return Buffer.from(bytes);
}

function ofsDistance(distance: number) {
  const bytes = [distance & 0x7f];
  while ((distance >>>= 7)) bytes.unshift(0x80 | (--distance & 0x7f));
  return Buffer.from(bytes);
}

function deltaBody(base: Buffer, target: Buffer) {
  let prefix = 0;
  while (prefix < base.length && prefix < target.length && base[prefix] === target[prefix]) prefix += 1;
  const suffix = target.subarray(prefix);
  if (prefix > 255 || suffix.length >= 128) throw new Error("test delta bounds");
  const copy = Buffer.from([0x90, prefix]);
  const insert = Buffer.concat([Buffer.from([suffix.length]), suffix]);
  return Buffer.concat([encodeVarint(base.length), encodeVarint(target.length), copy, insert]);
}

function buildDeltaPack(base: GitObject, target: GitObject, format: typeof SHA256_PACK_FORMAT, mode: "ofs" | "ref") {
  const baseBody = base.body;
  const delta = deltaBody(baseBody, target.body);
  const baseEntry = Buffer.concat([packEntryHeader(3, baseBody.length), deflate(baseBody)]);
  const deltaHeader = packEntryHeader(6 + Number(mode === "ref"), delta.length);
  const deltaBase = mode === "ref"
    ? Buffer.from(objectDigest(base, format), "hex")
    : ofsDistance(baseEntry.length);
  const deltaEntry = Buffer.concat([deltaHeader, deltaBase, deflate(delta)]);
  const payload = Buffer.concat([Buffer.from("PACK"), (() => { const out = Buffer.alloc(8); out.writeUInt32BE(2, 0); out.writeUInt32BE(2, 4); return out; })(), baseEntry, deltaEntry]);
  return Buffer.concat([payload, createHash(format.hashAlgorithm).update(payload).digest()]);
}

test("SHA-256 bundles round-trip with v3 metadata and 32-byte checksums", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "mao-git-sha256-bundle-source-"));
  const targetRoot = await mkdtemp(join(tmpdir(), "mao-git-sha256-bundle-target-"));
  try {
    const source = await GitRepository.init(sourceRoot, SHA256_FORMAT);
    const blob = await source.objects.write({ kind: "blob", body: Buffer.from("hello sha256\n") });
    const tree = await source.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 README.md\0"), Buffer.from(blob, "hex")]) });
    const commit = await source.commit({ tree, author: "Test <test@example.invalid> 0 +0000", message: "initial\n" });
    await source.refs.update("refs/heads/main", commit, null);

    const bundle = await source.createBundle({ includeHead: true });
    const headerEnd = bundle.indexOf(Buffer.from("\n\n"));
    expect(headerEnd).toBeGreaterThan(0);
    expect(bundle.subarray(0, headerEnd).toString()).toContain("# v3 git bundle");
    expect(bundle.subarray(0, headerEnd).toString()).toContain("@object-format=sha256");
    expect(bundle.subarray(-32).equals(createHash("sha256").update(bundle.subarray(headerEnd + 2, -32)).digest())).toBe(true);

    const parsed = readGitBundle(bundle, ref => ref === "HEAD" || /^refs\//.test(ref), SHA256_PACK_FORMAT);
    expect(parsed.refs.get("refs/heads/main")).toBe(commit);
    expect(parsed.refs.get("HEAD")).toBe(commit);
    expect(parsed.objects.get(blob)).toEqual({ kind: "blob", body: Buffer.from("hello sha256\n") });
    expect(parsed.objects.get(commit)?.kind).toBe("commit");

    const target = await GitRepository.init(targetRoot, SHA256_FORMAT);
    const receipt = await target.importBundle(bundle);
    expect(receipt.objects.size).toBe(parsed.objects.size);
    for (const id of parsed.objects.keys()) expect(await target.objects.has(id)).toBe(true);
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
    await rm(targetRoot, { recursive: true, force: true });
  }
});

test("SHA-256 exportPack/importPack preserves full objects and pack checksum", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "mao-git-sha256-pack-source-"));
  const targetRoot = await mkdtemp(join(tmpdir(), "mao-git-sha256-pack-target-"));
  try {
    const source = await GitRepository.init(sourceRoot, SHA256_FORMAT);
    const blob = await source.objects.write({ kind: "blob", body: Buffer.from("pack payload\n") });
    const tree = await source.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 file\0"), Buffer.from(blob, "hex")]) });
    const commit = await source.commit({ tree, author: "Test <test@example.invalid> 0 +0000", message: "pack\n" });
    const pack = await source.exportPack([commit]);
    expect(pack.subarray(0, 4).toString()).toBe("PACK");
    expect(pack.length).toBeGreaterThan(32);
    expect(pack.subarray(-32).equals(createHash("sha256").update(pack.subarray(0, -32)).digest())).toBe(true);

    const target = await GitRepository.init(targetRoot, SHA256_FORMAT);
    const receipt = await target.importPack(pack);
    expect(receipt.objects.has(commit)).toBe(true);
    expect(receipt.objects.has(tree)).toBe(true);
    expect(receipt.objects.has(blob)).toBe(true);
    expect(await target.objects.read(commit, "commit")).toBeTruthy();

    const corrupt = Buffer.from(pack);
    corrupt[corrupt.length - 1] ^= 0xff;
    expect(() => unpackGit(corrupt, true, undefined, SHA256_PACK_FORMAT)).toThrow();
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
    await rm(targetRoot, { recursive: true, force: true });
  }
});

test("SHA-256 REF_DELTA and OFS_DELTA resolve against 32-byte object ids", () => {
  const base: GitObject = { kind: "blob", body: Buffer.from("base content\n") };
  const target: GitObject = { kind: "blob", body: Buffer.from("base content plus\n") };
  for (const mode of ["ref", "ofs"] as const) {
    const pack = buildDeltaPack(base, target, SHA256_PACK_FORMAT, mode);
    const objects = unpackGit(pack, true, undefined, SHA256_PACK_FORMAT);
    const baseId = objectDigest(base, SHA256_PACK_FORMAT);
    const targetId = objectDigest(target, SHA256_PACK_FORMAT);
    expect(objects.get(baseId)).toEqual(base);
    expect(objects.get(targetId)).toEqual(target);
  }
});

test("SHA-256 pack files load from the object pack directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-sha256-pack-store-"));
  try {
    const source = await GitRepository.init(root, SHA256_FORMAT);
    const blob = await source.objects.write({ kind: "blob", body: Buffer.from("packed\n") });
    const pack = await source.exportPack([blob]);
    const packRoot = join(root, "objects", "pack");
    await mkdir(packRoot, { recursive: true });
    const reopened = new GitRepository(root, SHA256_FORMAT);
    expect(await reopened.objects.has("f".repeat(64))).toBe(false);
    const packId = pack.subarray(-32).toString("hex");
    await writeFile(join(packRoot, `pack-${packId}.pack`), pack);
    await rm(join(root, "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    const resolved = await Promise.all(Array.from({ length: 8 }, () => reopened.resolve(blob.slice(0, 10), "blob")));
    expect(resolved).toEqual(Array(8).fill(blob));
    expect(await reopened.objects.read(blob, "blob")).toEqual({ kind: "blob", body: Buffer.from("packed\n") });
    expect(await readFile(join(packRoot, `pack-${packId}.pack`))).toEqual(pack);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
