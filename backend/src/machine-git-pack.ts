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
export const validRef = (ref: string) => /^refs\/(?:heads\/[A-Za-z0-9][A-Za-z0-9_/-]{0,149}|mao\/(?:drafts|releases)\/[0-9a-f]{40})$/.test(ref)
  && !ref.includes("//") && !ref.endsWith("/");

// A bundle contains a closed, SHA-1 object graph. Write ordinary objects so
// restores do not require external bases or a separate index.
export function gitBundle(refs: Map<string,string>, objects: GitObjects, format: GitPackFormat = SHA1_PACK_FORMAT) {
  const oid = new RegExp(`^[a-f0-9]{${format.oidHexLength}}$`);
  for (const [ref, id] of refs) if (!oid.test(id) || !ref || ref.includes("\n") || ref.includes("\r") || ref.includes(" ")) invalidGit();
  const header = format.hashAlgorithm === "sha256"
    ? ["# v3 git bundle", "@object-format=sha256", ...Array.from(refs, ([ref,id]) => id + " " + ref), "", ""].join("\n")
    : ["# v2 git bundle", ...Array.from(refs, ([ref,id]) => id + " " + ref), "", ""].join("\n");
  const start = Buffer.alloc(12);
  start.write("PACK");
  start.writeUInt32BE(2, 4);
  start.writeUInt32BE(objects.size, 8);
  const chunks = [start];
  for (const {kind,body} of objects.values()) {
    let size = body.length;
    let byte = (types.indexOf(kind) << 4) | (size & 15);
    const prefix = [];
    for (size = Math.floor(size / 16); size; size = Math.floor(size / 128)) {
      prefix.push(byte | 128);
      byte = size & 127;
    }
    chunks.push(Buffer.from([...prefix,byte]), deflate(body));
  }
  const pack = Buffer.concat(chunks);
  return Buffer.concat([Buffer.from(header), pack, Buffer.from(createHash(format.hashAlgorithm).update(pack).digest())]);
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

export function unpackGit(pack: Buffer, allowTags=false, externalBases?: GitObjects, format: GitPackFormat = SHA1_PACK_FORMAT) {
  const checksumBytes = format.packChecksumBytes;
  if (pack.length < 12 + checksumBytes || pack.toString("ascii",0,4) !== "PACK" || ![2,3].includes(pack.readUInt32BE(4))
    || createHash(format.hashAlgorithm).update(pack.subarray(0,-checksumBytes)).digest("hex") !== pack.toString("hex",pack.length-checksumBytes)) invalidGit();
  const objects: GitObjects = new Map();
  const offsets = new Map<number,GitObject>();
  let pending: { start: number; base: number | string; data: Buffer }[] = [];
  let at = 12, remaining = maxInflated;
  const byte = (): number => at < pack.length-checksumBytes ? pack[at++] : invalidGit();
  const store = (start: number, object: GitObject) => {
    offsets.set(start, object);
    objects.set(objectDigest(object, format), object);
  };
  const count = pack.readUInt32BE(8);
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
      const body = applyDelta(prior.body, data, remaining);
      remaining -= body.length;
      store(start, { kind: prior.kind, body });
      return false;
    });
    if (unresolved.length === pending.length) invalidGit();
    pending = unresolved;
  }
  return objects;
}

export function readGitBundle(input: Uint8Array, gatewayRef?:(ref:string)=>boolean, requestedFormat?: GitPackFormat) {
  const bytes = Buffer.from(input);
  const end = bytes.indexOf("\n\n");
  if (end < 0) invalidGit();
  const [version, ...lines] = bytes.toString("utf8",0,end).split("\n");
  if (version !== "# v2 git bundle" && version !== "# v3 git bundle") invalidGit();
  const advertisedFormat = lines.find(line => line === "@object-format=sha1" || line === "@object-format=sha256")?.slice("@object-format=".length) as "sha1" | "sha256" | undefined;
  const format = requestedFormat ?? (advertisedFormat === "sha256" ? SHA256_PACK_FORMAT : SHA1_PACK_FORMAT);
  if (advertisedFormat && advertisedFormat !== format.hashAlgorithm) invalidGit();
  if (format.hashAlgorithm === "sha256" && version !== "# v3 git bundle") invalidGit();
  const refs = new Map<string,string>();
  for (const line of lines) {
    if (version === "# v3 git bundle" && (line === "@object-format=sha1" || line === "@object-format=sha256")) continue;
    const [id,ref,...extra] = line.split(" ");
    if (!new RegExp(`^[a-f0-9]{${format.oidHexLength}}$`).test(id) || !ref || !(gatewayRef??validRef)(ref) || extra.length || refs.has(ref)) invalidGit();
    // Machine bundles use the release-id ref convention. Callers that provide
    // a broader ref validator, such as Registry backup, must retain ordinary
    // Git refs without applying Machine-specific naming rules.
    if(!gatewayRef && ref.startsWith(publishedPrefix)&&ref!==publishedPrefix+id)invalidGit();
    refs.set(ref,id);
  }
  if (!refs.size) invalidGit();
  const objects = unpackGit(bytes.subarray(end+2),!!gatewayRef, undefined, format);
  return { refs, objects };
}
