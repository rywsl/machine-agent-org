import { createHash } from "node:crypto";
import * as compression from "node:zlib";
import { machineFailure } from "./machine-development-types";

type Kind = "blob" | "tree" | "commit" | "tag";
export type GitObject = { kind: Kind; body: Buffer };
export type GitObjects = Map<string, GitObject>;
export type GitPackFormat = { hashAlgorithm: "sha1" | "sha256"; oidBytes: 20 | 32; oidHexLength: 40 | 64; packChecksumBytes: 20 | 32 };
export const SHA1_PACK_FORMAT: GitPackFormat = { hashAlgorithm: "sha1", oidBytes: 20, oidHexLength: 40, packChecksumBytes: 20 };
export const SHA256_PACK_FORMAT: GitPackFormat = { hashAlgorithm: "sha256", oidBytes: 32, oidHexLength: 64, packChecksumBytes: 32 };
const types = ["", "commit", "tree", "blob", "tag"];
const maxInflated = 512 * 1024 * 1024;
export const maxGitPackBytes = 128 * 1024 * 1024;
const maxPackObjects = 1_000_000;
const maxBundleHeaderBytes = 8 * 1024 * 1024;
const zlib = compression as unknown as {
  deflateSync(bytes: Uint8Array): Buffer;
  inflateSync(bytes: Uint8Array, options: { info: true; maxOutputLength: number }): { buffer: Buffer; engine: { bytesWritten: number } };
};
export const deflate = (bytes: Uint8Array) => zlib.deflateSync(bytes);
export const sha1 = (bytes: Uint8Array): string => createHash("sha1").update(bytes).digest("hex");
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export const loose = ({ kind, body }: GitObject): Buffer => Buffer.concat([Buffer.from(kind + " " + body.length + "\0"), body]);
export const objectDigest = (object: GitObject, format: GitPackFormat = SHA1_PACK_FORMAT): string => createHash(format.hashAlgorithm).update(loose(object)).digest("hex");
export function invalidGit(): never { machineFailure("MACHINE_GIT_TREE", "Machine Git 归档不完整或格式无效"); }
export const publishedPrefix="refs/mao/releases/";
export const validRef = (ref: string, format: GitPackFormat = SHA1_PACK_FORMAT) =>
  /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9_/-]{0,149}$/.test(ref) && !ref.includes("//") && !ref.endsWith("/")
  || /^refs\/mao\/(?:drafts|releases)\/[0-9a-f]+$/.test(ref) && ref.slice(ref.lastIndexOf("/") + 1).length === format.oidHexLength;

type PackEntry = { id: string; offset: number };

export function gitPack(objects: GitObjects, format: GitPackFormat = SHA1_PACK_FORMAT, entries?: PackEntry[]) {
  if (objects.size > maxPackObjects) invalidGit();
  let remaining = maxInflated, bytes = 12 + format.packChecksumBytes;
  // Write ordinary entries so restores do not require a separate index.
  const start = Buffer.alloc(12);
  start.write("PACK");
  start.writeUInt32BE(2, 4);
  start.writeUInt32BE(objects.size, 8);
  const chunks: Buffer[] = [start];
  for (const [id, {kind,body}] of objects) {
    remaining -= body.byteLength;
    if (remaining < 0) invalidGit();
    let size = body.length;
    let byte = (types.indexOf(kind) << 4) | (size & 15);
    const prefix = [];
    for (size = Math.floor(size / 16); size; size = Math.floor(size / 128)) {
      prefix.push(byte | 128);
      byte = size & 127;
    }
    const entry = Buffer.from([...prefix,byte]), compressed = deflate(body);
    if (entries) {
      if (objectDigest({ kind, body }, format) !== id) invalidGit();
      entries.push({ id, offset: bytes - format.packChecksumBytes });
    }
    bytes += entry.length + compressed.length;
    if (bytes > maxGitPackBytes) invalidGit();
    chunks.push(entry, compressed);
  }
  const pack = Buffer.concat(chunks);
  return Buffer.concat([pack, createHash(format.hashAlgorithm).update(pack).digest()]);
}

export function gitBundle(refs: Map<string, string>, objects: GitObjects, format: GitPackFormat = SHA1_PACK_FORMAT,
  options: { version?: 2 | 3; prerequisites?: ReadonlyMap<string, string> } = {}) {
  const version = options.version ?? (format.hashAlgorithm === "sha256" ? 3 : 2);
  if (version === 2 && format.hashAlgorithm !== "sha1") invalidGit();
  const oid = new RegExp(`^[a-f0-9]{${format.oidHexLength}}$`);
  const lines = ["# v" + version + " git bundle"];
  if (version === 3) lines.push("@object-format=" + format.hashAlgorithm);
  for (const [id, subject] of options.prerequisites ?? []) {
    if (!oid.test(id) || /[\0\r\n]/.test(subject)) invalidGit();
    lines.push("-" + id + " " + subject);
  }
  for (const [ref, id] of refs) {
    if (!oid.test(id) || !ref || /[\0\r\n ]/.test(ref)) invalidGit();
    lines.push(id + " " + ref);
  }
  const header = Buffer.from(lines.join("\n") + "\n\n");
  if (header.byteLength > maxBundleHeaderBytes) invalidGit();
  return Buffer.concat([header, gitPack(objects, format)]);
}

// Git's two delta encodings differ only in how the base object is addressed.
function applyDelta(base: Buffer, data: Buffer, limit: number) {
  let pos = 0;
  const next = () => pos < data.length ? data[pos++] : invalidGit();
  const length = () => {
    let n = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = next();
      n += (b & 127) * 2 ** shift;
      if (!(b & 128)) return n;
    }
    return invalidGit();
  };
  if (length() !== base.length) invalidGit();
  const size = length();
  if (size > limit) invalidGit();
  const result = Buffer.alloc(size);
  let at = 0;
  while (pos < data.length) {
    const op = next();
    let count = op, offset = pos, source = data;
    if (op & 128) {
      const number = (first: number, bytes: number) => {
        let n = 0;
        for (let i = 0; i < bytes; i++) if (op & (first << i)) n += next() * 256 ** i;
        return n;
      };
      offset = number(1, 4);
      count = number(16, 3) || 65536;
      source = base;
    } else pos += count;
    if (!count || offset + count > source.length || at + count > size) invalidGit();
    source.copy(result, at, offset, offset + count);
    at += count;
  }
  if (at !== size) invalidGit();
  return result;
}

export function unpackGit(pack: Buffer, allowTags=false, externalBases?: GitObjects, format: GitPackFormat = SHA1_PACK_FORMAT, entries?: PackEntry[]) {
  const checksumBytes = format.packChecksumBytes;
  if (pack.length > maxGitPackBytes || pack.length < 12 + checksumBytes || pack.toString("latin1",0,4) !== "PACK" || ![2,3].includes(pack.readUInt32BE(4))
    || createHash(format.hashAlgorithm).update(pack.subarray(0,-checksumBytes)).digest("hex") !== pack.toString("hex",pack.length-checksumBytes)) invalidGit();
  const objects: GitObjects = new Map();
  const offsets = new Map<number,GitObject>();
  const depth = new Map<GitObject, number>();
  let pending: { start: number; base: number | string; data: Buffer }[] = [];
  let at = 12, remaining = maxInflated;
  const byte = (): number => at < pack.length-checksumBytes ? pack[at++] : invalidGit();
  const store = (start: number, object: GitObject, deltaDepth = 0) => {
    const id = objectDigest(object, format);
    if (objects.has(id) || deltaDepth > 50 || (!allowTags && object.kind === "tag")) invalidGit();
    entries?.push({ id, offset: start });
    offsets.set(start, object);
    depth.set(object, deltaDepth);
    objects.set(id, object);
  };
  const count = pack.readUInt32BE(8);
  if (count > maxPackObjects) invalidGit();
  for (let i = 0; i < count; i++) {
    const start = at;
    let b = byte();
    const type = (b >> 4) & 7;
    let size = b & 15;
    for (let shift = 4; b & 128; shift += 7) {
      if (shift > 32) invalidGit();
      b = byte();
      size += (b & 127) * 2 ** shift;
    }
    if (size > remaining) invalidGit();
    remaining -= size;
    let base: string | number | undefined;
    if (type === 6) {
      b = byte();
      let distance = b & 127;
      while (b & 128) {
        b = byte();
        distance = (distance + 1) * 128 + (b & 127);
        if (distance > start) invalidGit();
      }
      base = start - distance;
    } else if (type === 7) {
      if (at + format.oidBytes > pack.length - checksumBytes) invalidGit();
      base = pack.toString("hex",at,at+format.oidBytes);
      at += format.oidBytes;
    } else if (!types[type] || type===4&&!allowTags) invalidGit();
    const {buffer,engine} = zlib.inflateSync(pack.subarray(at,-checksumBytes), { info: true, maxOutputLength: Math.max(size,1) });
    if (buffer.length !== size || !engine.bytesWritten) invalidGit();
    at += engine.bytesWritten;
    if (base !== undefined) pending.push({ start, base, data: buffer });
    else store(start, { kind: types[type] as Kind, body: buffer });
  }
  if (at !== pack.length - checksumBytes) invalidGit();
  while (pending.length) {
    const unresolved = pending.filter(({ start, base, data }) => {
      const prior = typeof base === "number" ? offsets.get(base) : objects.get(base) ?? externalBases?.get(base);
      if (!prior) return true;
      const nextDepth = (depth.get(prior) ?? 0) + 1;
      if (nextDepth > 50) invalidGit();
      const body = applyDelta(prior.body, data, remaining);
      remaining -= body.length;
      store(start, { kind: prior.kind, body }, nextDepth);
      return false;
    });
    if (unresolved.length === pending.length) invalidGit();
    pending = unresolved;
  }
  return objects;
}

/** Index entries are sorted by object name, while CRC spans are defined by
 * physical pack order, including each entry's header and delta base. */
function packIndex(pack: Buffer, entries: PackEntry[], format: GitPackFormat, version: 1 | 2) {
  const width = format.oidBytes;
  const v2 = version === 2;
  const header = v2 ? 8 : 0;
  const start = header + 256 * 4;
  const tableSize = entries.length * (width + (v2 ? 8 : 4));
  const body = Buffer.alloc(start + tableSize + format.packChecksumBytes);
  if (v2) {
    body.writeUInt32BE(0xff744f63, 0);
    body.writeUInt32BE(2, 4);
  }
  const fanout = new Uint32Array(256);
  const ordered = entries.sort((a, b) => a.offset - b.offset).map(({ id, offset }, i) => {
    fanout[parseInt(id.slice(0, 2), 16)]++;
    const end = entries[i + 1]?.offset ?? pack.length - format.packChecksumBytes;
    return { id, offset, crc: v2 ? compression.crc32(pack.subarray(offset, end)) >>> 0 : 0 };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (let byte = 0, total = 0; byte < 256; byte++) {
    total += fanout[byte];
    body.writeUInt32BE(total, header + 4 * byte);
  }
  ordered.forEach(({ id, offset, crc }, i) => {
    if (v2) {
      body.write(id, start + i * width, width, "hex");
      body.writeUInt32BE(crc, start + entries.length * width + 4 * i);
      body.writeUInt32BE(offset, start + entries.length * (width + 4) + 4 * i);
    } else {
      body.writeUInt32BE(offset, start + i * (width + 4));
      body.write(id, start + i * (width + 4) + 4, width, "hex");
    }
  });
  pack.copy(body, start + tableSize, pack.length - format.packChecksumBytes);
  return Buffer.concat([body, createHash(format.hashAlgorithm).update(body).digest()]);
}

export function indexedGitPack(objects: GitObjects, format: GitPackFormat) {
  const entries: PackEntry[] = [];
  const pack = gitPack(objects, format, entries);
  return { pack, index: packIndex(pack, entries, format, 2) };
}

export function readIndexedGitPack(pack: Buffer, index: Buffer, format: GitPackFormat) {
  if (index.length < 1024 + 2 * format.packChecksumBytes) invalidGit();
  const version = index.readUInt32BE(0) === 0xff744f63 ? 2 : 1;
  const entries: PackEntry[] = [];
  const objects = unpackGit(pack, true, undefined, format, entries);
  if (!index.equals(packIndex(pack, entries, format, version))) invalidGit();
  return objects;
}

export function readGitBundleHeader(input: Uint8Array, gatewayRef?: (ref: string) => boolean, requestedFormat?: GitPackFormat) {
  if (input.byteLength > maxBundleHeaderBytes + maxGitPackBytes) invalidGit();
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const end = bytes.indexOf("\n\n");
  if (end < 0 || end + 2 > maxBundleHeaderBytes) invalidGit();
  const [version, ...lines]: string[] = bytes.toString("utf8", 0, end).split("\n");
  if (version !== "# v2 git bundle" && version !== "# v3 git bundle") invalidGit();
  const advertised = lines[0]?.startsWith("@") ? lines.shift() : undefined;
  if (advertised && (version !== "# v3 git bundle" || !/^@object-format=(sha1|sha256)$/.test(advertised))) invalidGit();
  const format = advertised === "@object-format=sha256" ? SHA256_PACK_FORMAT : SHA1_PACK_FORMAT;
  if (requestedFormat && format.hashAlgorithm !== requestedFormat.hashAlgorithm) invalidGit();
  const refs = new Map<string, string>(), prerequisites = new Set<string>();
  const oid = new RegExp("^[a-f0-9]{" + format.oidHexLength + "}$");
  for (const line of lines) {
    const split = line.indexOf(" ");
    if (split < 0) invalidGit();
    if (line.startsWith("-")) {
      const id = line.slice(1, split);
      if (refs.size || !oid.test(id) || prerequisites.has(id)) invalidGit();
      prerequisites.add(id);
      continue;
    }
    const id = line.slice(0, split), ref = line.slice(split + 1);
    if (!oid.test(id) || !ref || /[\0\r\n ]/.test(ref) || !(gatewayRef ? gatewayRef(ref) : validRef(ref, format)) || refs.has(ref)) invalidGit();
    // Only Machine bundles encode a release OID in the ref name.
    if (!gatewayRef && ref.startsWith(publishedPrefix) && ref !== publishedPrefix + id) invalidGit();
    refs.set(ref, id);
  }
  if (!refs.size) invalidGit();
  return { refs, prerequisites, format, pack: bytes.subarray(end + 2) };
}

export function readGitBundle(input: Uint8Array, gatewayRef?: (ref: string) => boolean, requestedFormat?: GitPackFormat) {
  const { refs, prerequisites, pack, format } = readGitBundleHeader(input, gatewayRef, requestedFormat);
  // Machine and backup callers require self-contained bundles. Incremental
  // imports are handled by GitRepository against a validated set of bases.
  if (prerequisites.size) invalidGit();
  const objects = unpackGit(pack, !!gatewayRef, undefined, format);
  return { refs, objects, format };
}
