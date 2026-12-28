import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { randomUuid } from "../legacy/foundation";
import { deflate, indexedGitPack, loose, objectDigest, readIndexedGitPack, unpackGit, type GitObject, type GitObjects } from "../machine-git-pack";
import { assertObjectId, GitCoreError, SHA1_FORMAT, type GitObjectFormat, type GitObjectKind, type ObjectId } from "./types";

const MAX_OBJECT_BYTES = 512 * 1024 * 1024;

function objectHash(raw: Uint8Array, format: GitObjectFormat): string {
  return createHash(format.hashAlgorithm).update(raw).digest("hex");
}

function parseLoose(raw: Buffer, id: ObjectId, expected: GitObjectKind | undefined, format: GitObjectFormat): GitObject {
  const nul = raw.indexOf(0);
  if (nul <= 0) throw new GitCoreError("GIT_OBJECT_INVALID", "invalid loose object header");
  const header = raw.subarray(0, nul).toString("latin1");
  const space = header.indexOf(" ");
  const kind = header.slice(0, space) as GitObjectKind;
  const size = Number(header.slice(space + 1));
  const body = raw.subarray(nul + 1);
  if (space < 1 || !["blob", "tree", "commit", "tag"].includes(kind) || header !== kind + " " + body.length || size !== body.length
    || expected && kind !== expected || objectHash(raw, format) !== id) throw new GitCoreError("GIT_OBJECT_INVALID", "loose object validation failed");
  return { kind, body: Buffer.from(body) };
}

export interface GitObjectStore {
  readonly format: GitObjectFormat;
  has(id: ObjectId): Promise<boolean>;
  read(id: ObjectId, expected?: GitObjectKind): Promise<GitObject>;
  write(object: GitObject): Promise<ObjectId>;
  reachable(roots: readonly ObjectId[]): Promise<GitObjects>;
}

async function reachableObjects(store: GitObjectStore, roots: readonly ObjectId[]): Promise<GitObjects> {
  const result: GitObjects = new Map();
  const pending: Array<{ id: ObjectId; kind?: GitObjectKind; depth: number }> = roots.map(id => ({ id, depth: 0 }));
  const treeDepths = new Map<string, number>();
  while (pending.length) {
    const { id, kind, depth } = pending.pop()!;
    const existing = result.get(id);
    if (existing && kind && existing.kind !== kind) throw new GitCoreError("GIT_OBJECT_INVALID", "object kind mismatch");
    if (existing && (existing.kind !== "tree" || (treeDepths.get(id) ?? 0) >= depth)) continue;
    const object = existing ?? await store.read(id, kind);
    result.set(id, object);
    if (object.kind === "commit") {
      const parsed = parseCommitBody(object.body, store.format);
      pending.push({ id: parsed.tree, kind: "tree", depth: 0 });
      for (const parent of parsed.parents) pending.push({ id: parent, kind: "commit", depth: 0 });
    } else if (object.kind === "tree") {
      if (depth > 64) throw new GitCoreError("GIT_TREE_LIMIT", "tree depth exceeds limit");
      treeDepths.set(id, depth);
      for (const entry of parseTreeBody(object.body, store.format)) {
        if (entry.kind === "gitlink") continue;
        pending.push({ id: entry.oid, kind: entry.kind === "tree" ? "tree" : "blob", depth: depth + 1 });
      }
    } else if (object.kind === "tag") {
      const tag = parseTagBody(object.body, store.format);
      pending.push({ id: tag.oid, kind: tag.kind, depth: 0 });
    }
  }
  return result;
}

export class LooseObjectStore implements GitObjectStore {
  private packObjects?: { files: string; objects: Promise<GitObjects> };
  constructor(readonly root: string, readonly format: GitObjectFormat = SHA1_FORMAT) {}

  private path(id: ObjectId) {
    assertObjectId(id, this.format);
    return join(this.root, "objects", id.slice(0, 2), id.slice(2));
  }

  async has(id: ObjectId) {
    if (!/^[0-9a-f]+$/.test(id) || id.length !== this.format.oidHexLength) return false;
    if (existsSync(this.path(id))) return true;
    return Boolean(await this.packed(id));
  }

  async expandPrefix(prefix: string): Promise<ObjectId | undefined> {
    if (!/^[0-9a-f]{7,}$/.test(prefix) || prefix.length >= this.format.oidHexLength) return;
    const directory = join(this.root, "objects", prefix.slice(0, 2));
    let found: string | undefined;
    const consider = (id: string) => {
      if (!id.startsWith(prefix) || id.length !== this.format.oidHexLength || !/^[0-9a-f]+$/.test(id)) return;
      if (found && found !== id) throw new GitCoreError("GIT_REF_AMBIGUOUS", "abbreviated Git object id is ambiguous");
      found = id;
    };
    if (existsSync(directory)) for (const file of await readdir(directory)) consider(prefix.slice(0, 2) + file);
    for (const id of (await this.loadPacks()).keys()) consider(id);
    return found;
  }

  async read(id: ObjectId, expected?: GitObjectKind): Promise<GitObject> {
    const path = this.path(id);
    if (existsSync(path)) {
      const compressed = await readFile(path);
      const raw = inflateSync(compressed, { maxOutputLength: MAX_OBJECT_BYTES });
      return parseLoose(raw, id, expected, this.format);
    }
    const object = await this.packed(id);
    if (!object || expected && object.kind !== expected) throw new GitCoreError("GIT_OBJECT_MISSING", "Git object is missing");
    return object;
  }

  async write(object: GitObject) {
    const raw = loose(object);
    if (raw.length > MAX_OBJECT_BYTES) throw new GitCoreError("GIT_OBJECT_LIMIT", "Git object exceeds the configured limit");
    const id = objectHash(raw, this.format);
    const path = this.path(id);
    if (!existsSync(path)) {
      await mkdir(dirname(path), { recursive: true });
      const temporary = path + ".tmp-" + randomUuid();
      try {
        await writeFile(temporary, deflate(raw), { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
    }
    return id;
  }

  reachable(roots: readonly ObjectId[]) { return reachableObjects(this, roots); }
  async writePacked(objects: GitObjects) {
    if (!objects.size) return;
    // Repack validated objects so thin network deltas never leave dangling
    // external bases in an on-disk pack.
    const { pack, index } = indexedGitPack(objects, this.format);
    const digest = pack.subarray(-this.format.packChecksumBytes).toString("hex");
    const directory = join(this.root, "objects", "pack");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "pack-" + digest), temporary = file + "." + randomUuid();
    try {
      await writeFile(temporary + ".tmp-pack", pack, { mode: 0o600, flag: "wx" });
      await writeFile(temporary + ".tmp-idx", index, { mode: 0o600, flag: "wx" });
      await rename(temporary + ".tmp-idx", file + ".idx");
      await rename(temporary + ".tmp-pack", file + ".pack");
      this.packObjects = undefined;
    } finally {
      await rm(temporary + ".tmp-pack", { force: true });
      await rm(temporary + ".tmp-idx", { force: true });
    }
  }

  private async packed(id: ObjectId) {
    const cached = (await this.packObjects?.objects)?.get(id);
    return cached ?? (await this.loadPacks()).get(id);
  }
  private async loadPacks(): Promise<GitObjects> {
    const directory = join(this.root, "objects", "pack");
    if (!existsSync(directory)) return new Map();
    const pattern = this.format.name === "sha256" ? /^pack-[0-9a-f]{64}\.pack$/ : /^pack-[0-9a-f]{40}\.pack$/;
    const files = (await readdir(directory)).filter((file: string) => pattern.test(file)).sort();
    const key = files.join("\n");
    if (this.packObjects?.files === key) return this.packObjects.objects;
    // Never expose an empty or partially populated cache to concurrent readers.
    const objects = (async () => {
      const loaded: GitObjects = new Map();
      for (const file of files) {
        const bytes = await readFile(join(directory, file));
        const indexFile = join(directory, file.slice(0, -5) + ".idx");
        const index = existsSync(indexFile) ? await readFile(indexFile) : undefined;
        try {
          const parsed = index ? readIndexedGitPack(bytes, index, this.format) : unpackGit(bytes, true, undefined, this.format);
          for (const [id, object] of parsed) loaded.set(id, object);
        } catch {
          throw new GitCoreError("GIT_PACK_INVALID", "invalid Git object pack or index");
        }
      }
      return loaded;
    })();
    this.packObjects = { files: key, objects };
    try { return await objects; }
    catch (error) {
      if (this.packObjects?.objects === objects) this.packObjects = undefined;
      throw error;
    }
  }
}

/** Request-scoped object overlay. Objects become visible in the target store only after publish(). */
export class QuarantineObjectStore implements GitObjectStore {
  private readonly staged = new Map<ObjectId, GitObject>();
  private closed = false;
  constructor(private readonly target: GitObjectStore, private readonly bases?: ReadonlyMap<ObjectId, GitObject>) {}
  get format() { return this.target.format; }
  async has(id: ObjectId) { return this.staged.has(id) || (this.bases ? this.bases.has(id) : await this.target.has(id)); }
  async read(id: ObjectId, expected?: GitObjectKind) {
    const object = this.staged.get(id) ?? (this.bases ? this.bases.get(id) : await this.target.read(id, expected));
    if (!object) throw new GitCoreError("GIT_OBJECT_MISSING", "Git object is absent from the bundle and its prerequisites");
    if (expected && object.kind !== expected) throw new GitCoreError("GIT_OBJECT_INVALID", "object kind does not match the request");
    return object;
  }
  async write(object: GitObject) {
    if (this.closed) throw new GitCoreError("GIT_QUARANTINE_CLOSED", "quarantine is closed");
    if (object.body.byteLength > MAX_OBJECT_BYTES) throw new GitCoreError("GIT_OBJECT_LIMIT", "Git object exceeds the configured limit");
    const id = objectDigest(object, this.format); this.staged.set(id, object); return id;
  }
  reachable(roots: readonly ObjectId[]) { return reachableObjects(this, roots); }
  async publish(signal?: AbortSignal) {
    if (this.closed) throw new GitCoreError("GIT_QUARANTINE_CLOSED", "quarantine is closed");
    for (const object of this.staged.values()) {
      signal?.throwIfAborted();
      await this.target.write(object);
    }
    this.closed = true;
  }
  async discard() { this.staged.clear(); this.closed = true; }
}

export function parseTagBody(body: Buffer, format: GitObjectFormat = SHA1_FORMAT) {
  const match = /^object ([0-9a-f]+)\ntype (commit|tree|blob|tag)\ntag ([^\0\r\n]+)\n/.exec(body.toString("utf8"));
  if (!match) throw new GitCoreError("GIT_OBJECT_INVALID", "annotated tag target is invalid");
  return { oid: assertObjectId(match[1], format), kind: match[2] as GitObjectKind, name: match[3] };
}

export function parseCommitBody(body: Buffer, format: GitObjectFormat = SHA1_FORMAT) {
  if (body.length > 8 * 1024 * 1024) throw new GitCoreError("GIT_OBJECT_LIMIT", "commit exceeds the configured limit");
  const boundary = body.indexOf(Buffer.from("\n\n"));
  if (boundary < 0) throw new GitCoreError("GIT_OBJECT_INVALID", "commit message boundary is missing");
  const lines = body.subarray(0, boundary).toString("utf8").split("\n");
  let tree: ObjectId | undefined;
  const parents: ObjectId[] = [];
  const headers: Array<[string, string]> = [];
  let author = "", committer = "";
  let continuation: [string, string] | undefined;
  for (const line of lines) {
    if (line.startsWith(" ") && continuation && !["tree", "parent", "author", "committer"].includes(continuation[0])) {
      continuation[1] += "\n" + line.slice(1);
      continue;
    }
    const match = /^([^\x00-\x20]+) ([^\0]*)$/.exec(line);
    if (!match) throw new GitCoreError("GIT_OBJECT_INVALID", "invalid commit header");
    if ((match[1] === "tree" && tree) || (match[1] === "author" && author) || (match[1] === "committer" && committer)) {
      throw new GitCoreError("GIT_OBJECT_INVALID", "duplicate commit header");
    }
    const header: [string, string] = [match[1], match[2]];
    headers.push(header); continuation = header;
    if (match[1] === "tree") tree = assertObjectId(match[2], format);
    else if (match[1] === "parent") parents.push(assertObjectId(match[2], format));
    else if (match[1] === "author") author = match[2];
    else if (match[1] === "committer") committer = match[2];
  }
  if (!tree || !author || !committer) throw new GitCoreError("GIT_OBJECT_INVALID", "commit headers are incomplete");
  return { tree, parents, author, committer, headers, message: Buffer.from(body.subarray(boundary + 2)) };
}

export function parseTreeBody(body: Buffer, format: GitObjectFormat = SHA1_FORMAT) {
  const entries: Array<{ name: string; mode: string; oid: ObjectId; kind: "tree" | "blob" | "symlink" | "gitlink" }> = [];
  const names = new Set<string>();
  let previous: Buffer | undefined;
  for (let offset = 0; offset < body.length;) {
    if (entries.length >= 100_000) throw new GitCoreError("GIT_TREE_LIMIT", "tree entry count exceeds limit");
    const space = body.indexOf(32, offset);
    const nul = body.indexOf(0, offset);
    if (space <= offset || nul <= space + 1 || nul + 1 + format.oidBytes > body.length) throw new GitCoreError("GIT_OBJECT_INVALID", "invalid tree entry");
    const mode = body.subarray(offset, space).toString("latin1");
    const name = body.subarray(space + 1, nul).toString("utf8");
    if (!name || /[\\/\0]/.test(name) || name === "." || name === ".." || names.has(name)
      || !Buffer.from(name).equals(body.subarray(space + 1, nul))) throw new GitCoreError("GIT_OBJECT_INVALID", "invalid tree path");
    names.add(name);
    const oid = body.subarray(nul + 1, nul + 1 + format.oidBytes).toString("hex");
    const kind = mode === "40000" || mode === "040000" ? "tree" : mode === "120000" ? "symlink" : mode === "160000" ? "gitlink" : mode === "100644" || mode === "100755" ? "blob" : undefined;
    if (!kind) throw new GitCoreError("GIT_OBJECT_INVALID", "unsupported tree mode");
    const sortKey = Buffer.from(name + (kind === "tree" ? "/" : ""));
    if (previous && previous.compare(sortKey) >= 0) throw new GitCoreError("GIT_OBJECT_INVALID", "noncanonical Git tree order");
    previous = sortKey;
    entries.push({ name, mode: mode === "040000" ? "40000" : mode, oid, kind });
    offset = nul + 1 + format.oidBytes;
  }
  return entries;
}
