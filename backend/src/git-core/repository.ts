import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitBundle, readGitBundle, SHA256_PACK_FORMAT, SHA1_PACK_FORMAT, type GitObject, type GitObjects } from "../machine-git-pack";
import { LooseObjectStore, parseCommitBody, parseTreeBody } from "./object-store";
import { assertObjectId, assertRefName, GitCoreError, isObjectId, isValidRefName, SHA1_FORMAT, type ArchiveOptions, type BundleOptions, type BundleReceipt, type CommitInput, type CommitNode, type FileEntry, type GitObjectFormat, type HeadState, type ObjectId, type RefChange, type RefName, type TreeChange } from "./types";

const text = new TextDecoder();
const utf8 = new TextEncoder();
const maxArchiveFiles = 100_000;

export function detectGitObjectFormat(root: string): GitObjectFormat {
  try {
    const config = readFileSync(join(root, "config"), "utf8");
    if (/^\s*objectFormat\s*=\s*sha256\s*$/im.test(config)) return { name: "sha256", oidBytes: 32, oidHexLength: 64, hashAlgorithm: "sha256", packChecksumBytes: 32 };
  } catch { /* a repository without config is the historical SHA-1 format */ }
  return SHA1_FORMAT;
}

function commitHeader(input: CommitInput) {
  const message = typeof input.message === "string" ? utf8.encode(input.message) : input.message;
  const headers = [["tree", input.tree], ...(input.parents ?? []).map(parent => ["parent", parent] as [string, string]),
    ["author", input.author], ["committer", input.committer ?? input.author], ...(input.headers ?? [])] as [string, string][];
  return { headers, message };
}

function modeKind(mode: string) {
  return mode === "40000" || mode === "040000" ? "tree" : mode === "120000" ? "symlink" : mode === "160000" ? "gitlink" : "blob";
}

function tarHeader(name: string, size: number, mode: string, type = "0") {
  const header = Buffer.alloc(512);
  header.fill(0);
  const bytes = Buffer.from(name);
  if (bytes.length > 100) throw new GitCoreError("GIT_ARCHIVE_PATH_INVALID", "archive path is too long");
  bytes.copy(header, 0);
  Buffer.from((mode === "100755" ? "0000755" : "0000644") + "\0").copy(header, 100);
  Buffer.from("0000000\0").copy(header, 108);
  Buffer.from("0000000\0").copy(header, 116);
  Buffer.from(size.toString(8).padStart(11, "0") + "\0").copy(header, 124);
  // A fixed timestamp keeps release and backup archives byte-stable.
  Buffer.from("00000000000\0").copy(header, 136);
  header.fill(32, 148, 156);
  header[156] = type.charCodeAt(0);
  Buffer.from("ustar\0").copy(header, 257);
  Buffer.from("00").copy(header, 263);
  const checksum = header.reduce((sum: number, value: number) => sum + value, 0);
  Buffer.from(checksum.toString(8).padStart(6, "0") + "\0 ").copy(header, 148);
  return header;
}

function validatePath(path: string) {
  if (!path || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === ".." || part === ".git" || /[\\\0]/.test(part))) {
    throw new GitCoreError("GIT_ARCHIVE_PATH_INVALID", "archive path is unsafe");
  }
}

export class GitRefStore {
  constructor(readonly root: string, private readonly validator: (ref: string) => boolean = isValidRefName, private readonly format: GitObjectFormat = SHA1_FORMAT) {}
  private refPath(ref: string) {
    assertRefName(ref);
    if (!this.validator(ref)) throw new GitCoreError("GIT_REF_INVALID", "ref is outside the repository policy");
    return join(this.root, ref);
  }
  private async packedRefs(): Promise<Map<RefName, ObjectId>> {
    const result = new Map<RefName, ObjectId>();
    const packed = await readFile(join(this.root, "packed-refs"), "utf8").catch(() => null);
    if (packed === null) return result;
    let previous: RefName | undefined;
    for (const raw of packed.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("^")) {
        const peeled = line.slice(1);
        if (!previous || !isObjectId(peeled, this.format)) throw new GitCoreError("GIT_REF_INVALID", "packed-refs peeled object id is invalid");
        continue;
      }
      const match = /^([0-9a-f]+) (refs\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,249})$/.exec(line);
      if (!match || !isObjectId(match[1], this.format) || !this.validator(match[2])) {
        throw new GitCoreError("GIT_REF_INVALID", "packed-refs entry is invalid");
      }
      previous = match[2];
      result.set(match[2], match[1]);
    }
    return result;
  }
  async list(namespace?: string) {
    const result = await this.packedRefs();
    const inNamespace = (ref: string) => !namespace || ref === namespace || ref.startsWith(namespace + "/");
    for (const ref of [...result.keys()]) if (!inNamespace(ref)) result.delete(ref);
    const base = join(this.root, "refs");
    const visit = async (directory: string) => {
      if (!existsSync(directory)) return;
      for (const item of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, item.name);
        if (item.isDirectory()) await visit(path);
        else {
          const ref = path.slice(this.root.length + 1).replaceAll("\\", "/");
          if (this.validator(ref) && inNamespace(ref)) {
            const oid = (await readFile(path, "utf8")).trim();
            if (!isObjectId(oid, this.format)) throw new GitCoreError("GIT_REF_INVALID", "ref object id is invalid");
            result.set(ref, oid);
          }
        }
      }
    };
    await visit(namespace ? join(this.root, namespace) : base);
    return result;
  }
  async read(ref: RefName) {
    const path = this.refPath(ref);
    const loose = await readFile(path, "utf8").catch(() => null);
    if (loose !== null) {
      const oid = loose.trim();
      if (!oid) return null;
      if (!isObjectId(oid, this.format)) throw new GitCoreError("GIT_REF_INVALID", "ref object id is invalid");
      return oid;
    }
    return (await this.packedRefs()).get(ref) ?? null;
  }
  async update(ref: RefName, next: ObjectId, expected: ObjectId | null) {
    assertRefName(ref); assertObjectId(next, this.format);
    await mkdir(dirname(this.refPath(ref)), { recursive: true });
    const lock = this.refPath(ref) + ".lock";
    await this.acquireLock(lock);
    try {
      const current = await this.read(ref);
      if (current !== expected) throw new GitCoreError("GIT_REF_MOVED", "ref changed while updating");
      await writeFile(lock, next + "\n", { encoding: "utf8", mode: 0o600 });
      await rename(lock, this.refPath(ref));
    }
    finally { await rm(lock, { force: true }); }
  }
  async delete(ref: RefName, expected: ObjectId | null) {
    const path = this.refPath(ref);
    const packedPath = join(this.root, "packed-refs");
    const locks = [path + ".lock", packedPath + ".lock"].sort();
    const acquired: string[] = [];
    try {
      await mkdir(dirname(path), { recursive: true });
      for (const lock of locks) { await this.acquireLock(lock); acquired.push(lock); }
      const current = await this.read(ref);
      if (current !== expected) throw new GitCoreError("GIT_REF_MOVED", "ref changed while deleting");
      await rm(path, { force: true });
      const packed = await readFile(packedPath, "utf8").catch(() => null);
      if (packed !== null && (await this.packedRefs()).has(ref)) {
        const lines = packed.split(/\r?\n/);
        const output: string[] = [];
        let skipPeeled = false;
        for (const line of lines) {
          if (skipPeeled && line.startsWith("^")) { skipPeeled = false; continue; }
          skipPeeled = false;
          const match = /^([0-9a-f]+) (refs\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,249})$/.exec(line);
          if (match?.[2] === ref) { skipPeeled = true; continue; }
          output.push(line);
        }
        const temporary = packedPath + ".delete-" + randomUUID();
        await writeFile(temporary, output.join("\n"), { encoding: "utf8", mode: 0o600 });
        try { await rename(temporary, packedPath); }
        finally { await rm(temporary, { force: true }); }
      }
    } finally {
      for (const lock of acquired.reverse()) await rm(lock, { force: true });
    }
  }
  private async acquireLock(path: string): Promise<void> {
    await writeFile(path, "", { encoding: "utf8", flag: "wx", mode: 0o600 }).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
        throw new GitCoreError("GIT_REF_LOCKED", "ref transaction is already locked");
      }
      throw error;
    });
  }

  private async restoreFile(path: string, bytes: Buffer | null): Promise<void> {
    if (bytes === null) {
      await rm(path, { force: true }).catch((error: unknown) => {
        // A pre-existing directory at a ref path is invalid repository state.
        // Preserve it while restoring the transaction's other refs.
        if (!(error && typeof error === "object" && "code" in error && (error.code === "EISDIR" || error.code === "ERR_FS_EISDIR" || error.code === "EPERM"))) throw error;
      });
      return;
    }
    const temporary = path + ".restore-" + randomUUID();
    await writeFile(temporary, bytes, { mode: 0o600 });
    try { await rename(temporary, path); }
    catch {
      await writeFile(path, bytes, { mode: 0o600 });
      await rm(temporary, { force: true });
    }
  }

  private async installRefFile(path: string, next: string | null, staged: string | null): Promise<void> {
    if (next === null) {
      await rm(path, { force: true });
      return;
    }
    const existing = await lstat(path).catch(() => null);
    if (existing && !existing.isFile()) throw new GitCoreError("GIT_REF_INVALID", "ref path is not a regular file");
    if (staged) await rename(staged, path);
    else await writeFile(path, next + "\n", { encoding: "utf8", mode: 0o600 });
  }

  async transact(changes: readonly RefChange[]) {
    if (!changes.length) return;
    const seen = new Set<string>();
    for (const change of changes) {
      assertRefName(change.ref);
      if (seen.has(change.ref)) throw new GitCoreError("GIT_REF_INVALID", "duplicate ref in transaction");
      seen.add(change.ref);
      if (change.next !== null) assertObjectId(change.next, this.format);
    }

    const refPaths = [...seen].sort().map(ref => this.refPath(ref));
    const packedPath = join(this.root, "packed-refs");
    const locks = [packedPath + ".lock", ...refPaths.map(path => path + ".lock")].sort();
    const acquired: string[] = [];
    const staged: string[] = [];
    const before = new Map<string, Buffer | null>();
    let packedBefore: Buffer | null = null;
    try {
      // Acquire every touched ref lock before re-checking the CAS values. The
      // ordinary single-ref writer uses the same lock, preventing interleaving.
      for (const path of refPaths) await mkdir(dirname(path), { recursive: true });
      for (const lock of locks) { await this.acquireLock(lock); acquired.push(lock); }
      packedBefore = await readFile(packedPath).catch(() => null);
      for (const path of refPaths) before.set(path, await readFile(path).catch(() => null));

      const current = await this.list();
      for (const change of changes) {
        if ((current.get(change.ref) ?? null) !== change.expected) {
          throw new GitCoreError("GIT_REF_MOVED", "ref transaction precondition failed");
        }
      }
      const packed = await this.packedRefs();
      const removeFromPacked = new Set(changes.filter(change => change.next === null && packed.has(change.ref)).map(change => change.ref));
      let stagedPacked: string | null = null;
      if (removeFromPacked.size) {
        stagedPacked = packedPath + ".transaction-" + randomUUID();
        const lines = ["# pack-refs with: peeled fully-peeled", ...[...packed]
          .filter(([ref]) => !removeFromPacked.has(ref))
          .map(([ref, oid]) => `${oid} ${ref}`), ""];
        await writeFile(stagedPacked, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
        staged.push(stagedPacked);
      }

      const stagedByPath = new Map<string, string>();
      for (const change of changes) {
        const path = this.refPath(change.ref);
        if (change.next === null) continue;
        await mkdir(dirname(path), { recursive: true });
        const temporary = path + ".transaction-" + randomUUID();
        await writeFile(temporary, change.next + "\n", { encoding: "utf8", mode: 0o600 });
        staged.push(temporary);
        stagedByPath.set(path, temporary);
      }

      let appliedPacked = false;
      try {
        if (stagedPacked) {
          await rename(stagedPacked, packedPath);
          appliedPacked = true;
          staged.splice(staged.indexOf(stagedPacked), 1);
        }
        for (const change of changes) {
          const path = this.refPath(change.ref);
          await this.installRefFile(path, change.next, stagedByPath.get(path) ?? null);
          const temporary = stagedByPath.get(path);
          if (temporary) staged.splice(staged.indexOf(temporary), 1);
        }
      } catch (error) {
        for (const [path, bytes] of before) {
          try { await this.restoreFile(path, bytes); } catch { /* preserve original transaction failure */ }
        }
        if (appliedPacked || packedBefore !== null) {
          try { await this.restoreFile(packedPath, packedBefore); } catch { /* preserve original transaction failure */ }
        }
        throw error;
      }
    } finally {
      for (const path of staged) await rm(path, { force: true });
      for (const lock of acquired.reverse()) await rm(lock, { force: true });
    }
  }
  async head(): Promise<HeadState> {
    const raw = await readFile(join(this.root, "HEAD"), "utf8").catch(() => "ref: refs/heads/main\n");
    const value = raw.trim();
    if (value.startsWith("ref: ")) {
      const ref = assertRefName(value.slice(5));
      return { kind: (await this.read(ref)) ? "symbolic" : "unborn", ref };
    }
    return { kind: "detached", oid: assertObjectId(value, this.format) };
  }
  async setHead(next: HeadState) {
    const value = next.kind === "detached" ? assertObjectId(next.oid, this.format) + "\n" : "ref: " + assertRefName(next.ref) + "\n";
    await writeFile(join(this.root, "HEAD"), value, { encoding: "utf8", mode: 0o600 });
  }
}

export class GitRepository {
  readonly objects: LooseObjectStore;
  readonly refs: GitRefStore;
  readonly objectFormat: GitObjectFormat;
  constructor(readonly root: string, format?: GitObjectFormat) {
    this.objectFormat = format ?? detectGitObjectFormat(root);
    this.objects = new LooseObjectStore(root, this.objectFormat);
    this.refs = new GitRefStore(root, isValidRefName, this.objectFormat);
  }
  static async init(root: string, format: GitObjectFormat = SHA1_FORMAT) {
    await mkdir(join(root, "objects"), { recursive: true }); await mkdir(join(root, "refs"), { recursive: true });
    if (format.name === "sha256") await writeFile(join(root, "config"), "[extensions]\n\tobjectFormat = sha256\n", { encoding: "utf8", mode: 0o600 });
    const repo = new GitRepository(root, format); await repo.refs.setHead({ kind: "unborn", ref: "refs/heads/main" }); return repo;
  }
  format(): GitObjectFormat { return this.objectFormat; }
  async resolve(spec: string, expected?: "commit" | "tree" | "blob" | "tag"): Promise<ObjectId> {
    if (isObjectId(spec, this.objectFormat)) { if (expected) await this.objects.read(spec, expected); return spec; }
    const direct = await this.refs.read(spec).catch(() => null);
    if (direct) { if (expected) await this.objects.read(direct, expected); return direct; }
    if (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(spec) && !String(spec).startsWith("refs/")) {
      const branch = await this.refs.read("refs/heads/" + spec).catch(() => null);
      if (branch) { if (expected) await this.objects.read(branch, expected); return branch; }
    }
    if (spec === "HEAD") {
      const head = await this.refs.head();
      if (head.kind === "unborn") throw new GitCoreError("GIT_REF_UNSET", "HEAD is unborn");
      return head.kind === "detached" ? head.oid : this.resolve(head.ref, expected);
    }
    const peel = /^(.*)\^\{(commit|tree|blob|tag)\}$/.exec(spec);
    if (peel) return this.resolve(peel[1], peel[2] as typeof expected);
    throw new GitCoreError("GIT_REF_UNKNOWN", "revision is unknown");
  }
  async readCommit(id: ObjectId) { const resolved = await this.resolve(id, "commit"); const body = await this.objects.read(resolved, "commit"); const parsed = parseCommitBody(body.body, this.objectFormat); return { id: resolved, ...parsed, body: body.body };
  }
  async readTree(id: ObjectId) { const body = await this.objects.read(await this.resolve(id, "tree"), "tree"); return parseTreeBody(body.body, this.objectFormat).map(entry => ({ ...entry, name: entry.name })); }
  async files(commit: ObjectId, paths?: readonly string[]) {
    const result = new Map<string, FileEntry>();
    const visit = async (tree: ObjectId, prefix: string, depth: number) => {
      if (depth > 64) throw new GitCoreError("GIT_TREE_LIMIT", "tree depth exceeds limit");
      for (const entry of await this.readTree(tree)) {
        const path = prefix + entry.name;
        if (paths && !paths.some(item => item === path || item.startsWith(path + "/") || path.startsWith(item + "/"))) continue;
        if (entry.kind === "tree") await visit(entry.oid, path + "/", depth + 1);
        else result.set(path, { ...entry, path, data: entry.kind === "gitlink" ? undefined : (await this.objects.read(entry.oid, "blob")).body });
      }
    };
    const commitObject = await this.readCommit(commit); await visit(commitObject.tree, "", 0); return result;
  }
  async ancestry(commit: ObjectId, options: { limit?: number; firstParent?: boolean } = {}) {
    const result: CommitNode[] = []; const seen = new Set<string>(); const visiting = new Set<string>();
    const visit = async (id: ObjectId): Promise<void> => {
      if (seen.has(id) || result.length >= (options.limit ?? 100_000)) return;
      if (visiting.has(id)) throw new GitCoreError("GIT_HISTORY_INVALID", "commit history contains a cycle");
      visiting.add(id);
      const item = await this.readCommit(id);
      for (const parent of options.firstParent ? item.parents.slice(0, 1) : item.parents) await visit(parent);
      visiting.delete(id); seen.add(id);
      result.push({ id, tree: item.tree, parents: item.parents, author: item.author, message: item.message });
    };
    await visit(await this.resolve(commit, "commit"));
    return result;
  }
  async isAncestor(ancestor: ObjectId, descendant: ObjectId) { return (await this.ancestry(descendant)).some(item => item.id === ancestor); }
  async diffTree(before: ObjectId | null, after: ObjectId) {
    const left = before ? await this.files(before) : new Map<string, FileEntry>(); const right = await this.files(after); const paths = new Set([...left.keys(), ...right.keys()]); const result: TreeChange[] = [];
    for (const path of [...paths].sort()) { const a = left.get(path), b = right.get(path); if (!a && b) result.push({ path, after: b, status: "added" }); else if (a && !b) result.push({ path, before: a, status: "deleted" }); else if (a && b && (a.oid !== b.oid || a.mode !== b.mode)) result.push({ path, before: a, after: b, status: a.oid === b.oid ? "mode-changed" : "modified" }); }
    return result;
  }
  async commit(input: CommitInput) { const header = commitHeader(input); const body = Buffer.concat([Buffer.from(header.headers.map(([key, value]) => key + " " + value + "\n").join("")), Buffer.from("\n"), Buffer.from(header.message)]); return this.objects.write({ kind: "commit", body }); }
  async createBundle(options: BundleOptions = {}) {
    const refs = new Map(options.refs ?? await this.refs.list());
    if (options.includeHead) {
      const head = await this.refs.head();
      const oid = head.kind === "detached" ? head.oid : head.kind === "symbolic" ? refs.get(head.ref) : undefined;
      if (oid) refs.set("HEAD", oid);
    }
    const objects = await this.objects.reachable([...refs.values()]);
    return gitBundle(refs, objects, this.objectFormat.name === "sha256" ? SHA256_PACK_FORMAT : SHA1_PACK_FORMAT);
  }
  async importBundle(bundle: Uint8Array) { const parsed = readGitBundle(bundle, ref => ref === "HEAD" || isValidRefName(ref), this.objectFormat.name === "sha256" ? SHA256_PACK_FORMAT : SHA1_PACK_FORMAT); for (const [id, object] of parsed.objects) await this.objects.write(object); return { refs: parsed.refs, objects: parsed.objects } satisfies BundleReceipt; }
  async exportPack(roots: readonly ObjectId[]) { const objects = await this.objects.reachable(roots); const refs = new Map<RefName, ObjectId>(roots.map((id, index) => ["refs/heads/root-" + index, id])); const bundle = gitBundle(refs, objects, this.objectFormat.name === "sha256" ? SHA256_PACK_FORMAT : SHA1_PACK_FORMAT); const start = bundle.indexOf(Buffer.from("PACK")); if (start < 0) throw new GitCoreError("GIT_PACK_INVALID", "generated bundle has no pack"); return bundle.subarray(start); }
  async importPack(pack: Uint8Array) {
    const { unpackGit } = await import("../machine-git-pack");
    const refs = await this.refs.list();
    const externalBases = refs.size ? await this.objects.reachable([...refs.values()]) : undefined;
    const objects = unpackGit(Buffer.from(pack), true, externalBases, this.objectFormat.name === "sha256" ? SHA256_PACK_FORMAT : SHA1_PACK_FORMAT);
    for (const object of objects.values()) await this.objects.write(object);
    return { objects, bytes: pack.byteLength };
  }
  async fsck() { const refs = await this.refs.list(); const objects = await this.objects.reachable([...refs.values()]); return { refs: refs.size, objects: objects.size }; }
  async archive(commit: ObjectId, options: ArchiveOptions = {}) {
    const files = await this.files(commit); const chunks: Buffer[] = []; let count = 0; let total = 0;
    for (const [path, entry] of files) { validatePath(path); if (++count > (options.maxFiles ?? maxArchiveFiles)) throw new GitCoreError("GIT_ARCHIVE_LIMIT", "archive file count exceeds limit"); const data = Buffer.from(entry.data ?? []); total += 512 + data.length + ((512 - data.length % 512) % 512); if (total > (options.maxBytes ?? 512 * 1024 * 1024)) throw new GitCoreError("GIT_ARCHIVE_LIMIT", "archive exceeds limit"); chunks.push(tarHeader((options.prefix ?? "") + path, data.length, entry.mode, entry.kind === "symlink" ? "2" : "0"), data, Buffer.alloc((512 - data.length % 512) % 512)); }
    chunks.push(Buffer.alloc(1024)); return Buffer.concat(chunks);
  }
}
