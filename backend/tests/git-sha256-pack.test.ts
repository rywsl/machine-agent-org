import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { GitRepository } from "../src/git-core/repository";
import { SHA1_FORMAT, SHA256_FORMAT } from "../src/git-core/types";
import { deflate, gitBundle, gitPack, objectDigest, readGitBundle, unpackGit, SHA256_PACK_FORMAT, type GitObject } from "../src/machine-git-pack";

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

test("bundle v2 and v3 restore incremental commits only against declared prerequisites and CAS refs", async () => {
  for (const [format, version] of [[SHA1_FORMAT, 2], [SHA1_FORMAT, 3], [SHA256_FORMAT, 3]] as const) {
    const root = await mkdtemp(join(tmpdir(), "mao-git-bundle-incremental-"));
    try {
      const source = await GitRepository.init(join(root, "source"), format);
      const target = await GitRepository.init(join(root, "target"), format);
      const ref = "refs/heads/main", other = "refs/heads/other";
      const tree = await source.objects.write({ kind: "tree", body: Buffer.alloc(0) });
      const author = "Alice <alice@example.test> 123 +0000";
      const first = await source.commit({ tree, author, message: "base" });
      const second = await source.commit({ tree, author, message: "increment", parents: [first] });
      const base = await source.createBundle({ refs: new Map([[ref, first]]), version });
      const increment = await source.createBundle({ refs: new Map([[other, second], [ref, second]]), version, prerequisites: [first] });
      expect(increment.toString("ascii", 0, increment.indexOf("\n\n"))).toContain("-" + first + " prerequisite");
      expect(() => readGitBundle(increment, () => true, format)).toThrow();
      await expect(target.importBundle(increment, { publishRefs: true })).rejects.toMatchObject({ code: "GIT_BUNDLE_PREREQUISITE_MISSING" });
      expect(await target.objects.has(second)).toBe(false);
      expect((await target.refs.list()).size).toBe(0);
      await target.importBundle(base, { publishRefs: true });
      await expect(target.importBundle(increment, { publishRefs: true })).rejects.toMatchObject({ code: "GIT_REF_MOVED" });
      expect(await target.refs.read(ref)).toBe(first);
      expect(await target.refs.read(other)).toBeNull();
      const receipt = await target.importBundle(increment, { publishRefs: true, expectedRefs: new Map([[ref, first]]) });
      expect([...receipt.prerequisites]).toEqual([first]);
      expect([...receipt.objects.keys()]).toEqual([second]);
      expect(await target.resolve("HEAD")).toBe(second);
      expect(await target.refs.read(other)).toBe(second);
      expect(await target.fsck()).toEqual({ objects: 3, refs: 2 });
      if (format.name === "sha256") await expect(source.createBundle({ version: 2, refs: new Map([[ref, first]]) }))
        .rejects.toMatchObject({ code: "GIT_OBJECT_FORMAT_UNSUPPORTED" });
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("quarantine rejects incomplete and mistyped graphs before exposing any object", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-pack-quarantine-"));
  try {
    const target = await GitRepository.init(root);
    const blob: GitObject = { kind: "blob", body: Buffer.from("staged only") };
    const blobId = objectDigest(blob);
    const tree: GitObject = { kind: "tree", body: Buffer.concat([Buffer.from("40000 dir\0"), Buffer.from(blobId, "hex")]) };
    const treeId = objectDigest(tree);
    const invalid = gitPack(new Map([[treeId, tree], [blobId, blob]]));
    await expect(target.importPack(invalid)).rejects.toMatchObject({ code: "GIT_OBJECT_INVALID" });
    await expect(target.importPack(invalid, { maxBytes: invalid.length - 1 })).rejects.toMatchObject({ code: "GIT_PACK_INVALID" });
    const absent = "1".repeat(40);
    const bundle = gitBundle(new Map([["refs/heads/main", absent]]), new Map([[blobId, blob]]));
    await expect(target.importBundle(bundle, { publishRefs: true })).rejects.toMatchObject({ code: "GIT_OBJECT_MISSING" });
    expect(await target.objects.has(blobId)).toBe(false);
    expect(await target.objects.has(treeId)).toBe(false);
    expect(await target.refs.read("refs/heads/main")).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("SHA-256 pack permits fifty delta levels and rejects deeper chains and duplicate objects", () => {
  const chain = (depth: number, duplicate = false) => {
    const header = Buffer.alloc(12);
    header.write("PACK");
    header.writeUInt32BE(3, 4);
    header.writeUInt32BE(depth + 1, 8);
    let base: GitObject = { kind: "blob", body: Buffer.from("x") };
    const chunks = [header, packEntryHeader(3, base.body.length), deflate(base.body)];
    for (let i = 0; i < depth; i++) {
      const target: GitObject = { kind: "blob", body: Buffer.from("x".repeat(i + 2)) };
      const delta = deltaBody(base.body, target.body);
      if (duplicate) chunks.push(packEntryHeader(3, base.body.length), deflate(base.body));
      else chunks.push(packEntryHeader(7, delta.length), Buffer.from(objectDigest(base, SHA256_FORMAT), "hex"), deflate(delta));
      base = target;
    }
    const payload = Buffer.concat(chunks);
    return Buffer.concat([payload, createHash("sha256").update(payload).digest()]);
  };
  expect(unpackGit(chain(50), true, undefined, SHA256_FORMAT).size).toBe(51);
  expect(() => unpackGit(chain(51), true, undefined, SHA256_FORMAT)).toThrow();
  expect(() => unpackGit(chain(1, true), true, undefined, SHA256_FORMAT)).toThrow();
});

test("packed storage publishes verified SHA-1 and SHA-256 indexes and rejects tampered entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-index-"));
  try {
    for (const format of [SHA1_FORMAT, SHA256_FORMAT]) {
      const repo = await GitRepository.init(join(root, format.name), format);
      const blobs = ["abc", "xyz", "def"].map(value => ({ kind: "blob" as const, body: Buffer.from(value) }));
      const objects = new Map(blobs.map(blob => [objectDigest(blob, format), blob]));
      const pack = gitPack(objects, format);
      const packId = pack.subarray(-format.packChecksumBytes).toString("hex");
      const path = join(repo.root, "objects", "pack", "pack-" + packId + ".idx");
      await repo.importPack(pack, { storage: "packed" });
      const index = await readFile(path);
      expect(index.readUInt32BE(0)).toBe(0xff744f63);
      expect(index.readUInt32BE(4)).toBe(2);
      expect(index.readUInt32BE(8 + 255 * 4)).toBe(3);
      const reopened = new GitRepository(repo.root);
      for (const [id, object] of objects) expect(await reopened.objects.read(id)).toEqual(object);
      const [id] = objects.keys();
      // Recompute the index hash so this exercises CRC/entry correspondence.
      index[8 + 256 * 4 + objects.size * format.oidBytes] ^= 1;
      const body = index.subarray(0, -format.packChecksumBytes);
      await writeFile(path, Buffer.concat([body, createHash(format.hashAlgorithm).update(body).digest()]));
      const corrupt = new GitRepository(repo.root);
      await expect(corrupt.objects.read(id)).rejects.toMatchObject({ code: "GIT_PACK_INVALID" });
      await expect(corrupt.objects.read(id)).rejects.toMatchObject({ code: "GIT_PACK_INVALID" });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function* fragments(bytes: Buffer, size: number) {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

test("streamed pack shares delta accounting and accepts split SHA-1 and SHA-256 entries and trailers", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-stream-pack-"));
  try {
    for (const format of [SHA1_FORMAT, SHA256_FORMAT]) {
      const repo = await GitRepository.init(join(root, format.name), format);
      const first: GitObject = { kind: "blob", body: Buffer.from("first\n") };
      const second: GitObject = { kind: "blob", body: Buffer.from("first and second\n") };
      for (const mode of ["ofs", "ref"] as const) {
        const pack = buildDeltaPack(first, second, format, mode);
        const streamed = await repo.importPackStream(fragments(pack, 1));
        expect(streamed.bytes).toBe(pack.length);
        expect(streamed.objects).toEqual(unpackGit(pack, true, undefined, format));
      }
      const large: GitObject = { kind: "blob", body: Buffer.alloc(200_000, 17) };
      const objects = new Map([large, first].map(item => [objectDigest(item, format), item]));
      const pack = gitPack(objects, format);
      const boundary = 12 + packEntryHeader(3, large.body.length).length + deflate(large.body).length;
      const streamed = await repo.importPackStream(fragments(pack, boundary));
      expect(streamed.objects).toEqual(objects);
      expect(await repo.objects.read(objectDigest(large, format))).toEqual(large);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("streamed pack rejects corrupt input, split overflows, trailing data and aborts before publishing objects", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-bad-stream-"));
  try {
    const repo = await GitRepository.init(root);
    const blob: GitObject = { kind: "blob", body: Buffer.alloc(110_000, 1) };
    const id = objectDigest(blob);
    const pack = gitPack(new Map([[id, blob]]));
    const damaged = Buffer.from(pack);
    damaged[damaged.length - 1] ^= 1;
    const oversized = Buffer.concat([pack.subarray(0, 12), packEntryHeader(3, 3), deflate(blob.body), Buffer.alloc(20)]);
    for (const invalid of [damaged, pack.subarray(0, -1), pack.subarray(0, 28), Buffer.concat([pack, Buffer.from([0])]), oversized]) {
      await expect(repo.importPackStream(fragments(invalid, 1))).rejects.toMatchObject({ code: "GIT_PACK_INVALID" });
    }
    await expect(repo.importPackStream(fragments(pack, 7), { maxBytes: pack.length - 1 })).rejects.toMatchObject({ code: "GIT_PACK_INVALID" });
    const controller = new AbortController();
    let closed = false;
    async function* aborted() {
      try {
        yield pack.subarray(0, 22);
        controller.abort(new Error("cancelled stream"));
        yield pack.subarray(22);
      } finally { closed = true; }
    }
    await expect(repo.importPackStream(aborted(), {}, controller.signal)).rejects.toThrow("cancelled stream");
    expect(closed).toBe(true);
    expect(await repo.objects.has(id)).toBe(false);
    expect((await repo.refs.list()).size).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
