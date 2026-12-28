import { existsSync, readFileSync } from "node:fs";
import { randomUuid } from "../legacy/foundation";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { restrictedPath } from "../git-content-policy";
import { gitBundle, gitPack, maxGitPackBytes, readGitBundleHeader, unpackGit, unpackGitStream, type GitObject, type GitObjects } from "../machine-git-pack";
import { LooseObjectStore, parseCommitBody, parseTagBody, parseTreeBody, QuarantineObjectStore } from "./object-store";
import { assertObjectId, assertRefName, GitCoreError, isObjectId, isReservedGitPathPart, isValidRefName, SHA1_FORMAT, SHA256_FORMAT, type ArchiveOptions, type BundleImportOptions, type BundleOptions, type BundleReceipt, type CommitInput, type CommitNode, type FileEntry, type GitObjectFormat, type HeadState, type ObjectId, type PackOptions, type RefChange, type RefName, type TreeChange } from "./types";

const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8 = new TextEncoder();
const maxArchiveFiles = 100_000;

export function detectGitObjectFormat(root: string): GitObjectFormat {
  let config: string;
  try {
    config = readFileSync(join(root, "config"), "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return SHA1_FORMAT;
    throw error;
  }
  let extensions = false, name: string | undefined;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) extensions = /^\[extensions\]\s*(?:[#;].*)?$/i.test(line);
    if (!extensions || !/^objectFormat\b/i.test(line)) continue;
    const value = /^objectFormat\s*=\s*(sha1|sha256|"sha1"|"sha256")\s*(?:[#;].*)?$/i.exec(line)?.[1]?.replaceAll('"', "").toLowerCase();
    if (!value || (name && name !== value)) throw new GitCoreError("GIT_OBJECT_FORMAT_UNSUPPORTED", "unsupported repository object format");
    name = value;
  }
  return name === "sha256" ? SHA256_FORMAT : SHA1_FORMAT;
}

function commitHeader(input: CommitInput) {
  if (!input.author || /[\r\n\0]/.test(input.author) || /[\r\n\0]/.test(input.committer ?? "")) {
    throw new GitCoreError("GIT_OBJECT_INVALID", "invalid Git commit identity");
  }
  for (const [key, value] of input.headers ?? []) {
    if (!/^[^\x00-\x20]+$/.test(key) || ["tree", "parent", "author", "committer"].includes(key) || value.includes("\0")) {
      throw new GitCoreError("GIT_OBJECT_INVALID", "invalid Git commit extension header");
    }
  }
  const message = typeof input.message === "string" ? utf8.encode(input.message) : input.message;
  const headers = [["tree", input.tree], ...(input.parents ?? []).map(parent => ["parent", parent] as [string, string]),
    ["author", input.author], ["committer", input.committer ?? input.author], ...(input.headers ?? [])] as [string, string][];
  return { headers, message };
}

function tarHeader(name: string, size: number, mode: string, type = "0", link = "") {
  const header = Buffer.alloc(512);
  let leaf = name;
  if (Buffer.byteLength(name) > 100) {
    let slash = name.indexOf("/");
    while (slash >= 0 && Buffer.byteLength(name.slice(slash + 1)) > 100) slash = name.indexOf("/", slash + 1);
    if (slash <= 0 || slash >= name.length || Buffer.byteLength(name.slice(0, slash)) > 155) {
      throw new GitCoreError("GIT_ARCHIVE_PATH_INVALID", "archive path is too long for ustar");
    }
    leaf = name.slice(slash + 1);
    Buffer.from(name.slice(0, slash)).copy(header, 345);
  }
  if (Buffer.byteLength(link) > 100) throw new GitCoreError("GIT_ARCHIVE_PATH_INVALID", "archive link is too long for ustar");
  Buffer.from(leaf).copy(header, 0);
  const permissions = type === "2" ? "0000777" : mode === "100755" || type === "5" ? "0000755" : "0000644";
  Buffer.from(permissions + "\0").copy(header, 100);
  Buffer.from("0000000\0").copy(header, 108);
  Buffer.from("0000000\0").copy(header, 116);
  Buffer.from(size.toString(8).padStart(11, "0") + "\0").copy(header, 124);
  // A fixed timestamp keeps release and backup archives byte-stable.
  Buffer.from("00000000000\0").copy(header, 136);
  header.fill(32, 148, 156);
  header[156] = type.charCodeAt(0);
  Buffer.from(link).copy(header, 157);
  Buffer.from("ustar\0").copy(header, 257);
  Buffer.from("00").copy(header, 263);
  const checksum = header.reduce((sum: number, value: number) => sum + value, 0);
  Buffer.from(checksum.toString(8).padStart(6, "0") + "\0 ").copy(header, 148);
  return header;
}

function unsafePath(): never {
  throw new GitCoreError("GIT_ARCHIVE_PATH_INVALID", "archive path or link target is unsafe");
}

function validatePath(path: string) {
  for (const part of path.split("/")) {
    if (!part || /[. ]$|[\\\x00-\x1f<>:"|?*]/.test(part) || isReservedGitPathPart(part)
      || /^git~1$/i.test(part) || restrictedPath.test(part)) {
      unsafePath();
    }
  }
}

function validateLink(path: string, bytes: Uint8Array, files?: Map<string, FileEntry>) {
  if (!bytes.byteLength || bytes.byteLength > 4096) unsafePath();
  let target: string;
  try { target = text.decode(bytes); } catch { return unsafePath(); }
  if (target.startsWith("/") || target.includes("\\")) unsafePath();
  const segments = path.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") {
      if (!segments.pop()) unsafePath();
    } else if (part && part !== ".") {
      validatePath(part);
      segments.push(part);
      if (files?.get(segments.join("/"))?.kind === "symlink") unsafePath();
    }
  }
  if (!segments.length) unsafePath();
  return { target, destination: segments.join("/") };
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
    if (namespace && namespace !== "refs") assertRefName(namespace);
    const result = await this.packedRefs();
    const inNamespace = (ref: string) => !namespace || ref === namespace || ref.startsWith(namespace + "/");
    for (const ref of [...result.keys()]) if (!inNamespace(ref)) result.delete(ref);
    const visit = async (directory: string) => {
      if (!existsSync(directory)) return;
      for (const item of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, item.name);
        if (item.isDirectory()) await visit(path);
        else {
          const ref = path.slice(this.root.length + 1).replaceAll("\\", "/");
          if (this.validator(ref) && inNamespace(ref)) {
            const oid = await this.read(ref);
            if (oid) result.set(ref, oid);
            else result.delete(ref);
          }
        }
      }
    };
    await visit(join(this.root, "refs"));
    return result;
  }

  /** A symbolic ref is an independent slot. CAS must compare its raw target,
   * not the object the target happens to resolve to at the time of a read. */
  async readDirect(ref: RefName): Promise<string | null> {
    const path = this.refPath(ref);
    const loose = await readFile(path, "utf8").catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    });
    if (loose === null) return (await this.packedRefs()).get(ref) ?? null;
    const value = loose.trim();
    if (value.startsWith("ref: ")) {
      this.refPath(value.slice(5));
      return value;
    }
    if (!isObjectId(value, this.format)) throw new GitCoreError("GIT_REF_INVALID", "ref object id is invalid");
    return value;
  }

  async read(ref: RefName): Promise<ObjectId | null> {
    const seen = new Set<string>();
    for (;;) {
      if (seen.size >= 16 || seen.has(ref)) throw new GitCoreError("GIT_REF_INVALID", "invalid symbolic ref chain");
      seen.add(ref);
      const value = await this.readDirect(ref);
      if (!value?.startsWith("ref: ")) return value;
      ref = value.slice(5);
    }
  }
  async update(ref: RefName, next: ObjectId, expected: ObjectId | null) {
    await this.transact([{ ref, next, expected }]);
  }
  async delete(ref: RefName, expected: ObjectId | null) {
    await this.transact([{ ref, next: null, expected }]);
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
    const temporary = path + ".restore-" + randomUuid();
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

      for (const change of changes) {
        if ((await this.readDirect(change.ref)) !== change.expected) {
          throw new GitCoreError("GIT_REF_MOVED", "ref transaction precondition failed");
        }
      }
      const packed = await this.packedRefs();
      const removeFromPacked = new Set(changes.filter(change => change.next === null && packed.has(change.ref)).map(change => change.ref));
      let stagedPacked: string | null = null;
      if (removeFromPacked.size) {
        stagedPacked = packedPath + ".transaction-" + randomUuid();
        let dropped = false;
        const lines = packedBefore!.toString("utf8").split(/\r?\n/).filter((line: string) => {
          if (line.startsWith("^")) return !dropped;
          dropped = removeFromPacked.has(line.trim().split(" ")[1]);
          return !dropped;
        });
        await writeFile(stagedPacked, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
        staged.push(stagedPacked);
      }

      const stagedByPath = new Map<string, string>();
      for (const change of changes) {
        const path = this.refPath(change.ref);
        if (change.next === null) continue;
        await mkdir(dirname(path), { recursive: true });
        const temporary = path + ".transaction-" + randomUuid() + ".lock";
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
    const path = join(this.root, "HEAD");
    const lock = path + ".lock";
    await this.acquireLock(lock);
    try {
      await writeFile(lock, value, { encoding: "utf8", mode: 0o600 });
      await rename(lock, path);
    } catch (error) {
      await rm(lock, { force: true });
      throw error;
    }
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
    if (format.name === "sha256") await writeFile(join(root, "config"), "[core]\n\trepositoryFormatVersion = 1\n[extensions]\n\tobjectFormat = sha256\n", { encoding: "utf8", mode: 0o600 });
    const repo = new GitRepository(root, format); await repo.refs.setHead({ kind: "unborn", ref: "refs/heads/main" }); return repo;
  }
  format(): GitObjectFormat { return this.objectFormat; }
  async resolve(spec: string, expected?: GitObject["kind"]): Promise<ObjectId> {
    const peel = /^(.*)\^\{(commit|tree|blob|tag)\}$/.exec(spec);
    if (peel) {
      if (expected && expected !== peel[2]) throw new GitCoreError("GIT_OBJECT_INVALID", "conflicting revision types");
      expected = peel[2] as GitObject["kind"];
      spec = peel[1];
    }
    let oid: string | null | undefined;
    if (spec === "HEAD") {
      const head = await this.refs.head();
      if (head.kind === "unborn") throw new GitCoreError("GIT_REF_UNSET", "HEAD is unborn");
      oid = head.kind === "detached" ? head.oid : await this.refs.read(head.ref);
    } else if (isObjectId(spec, this.objectFormat)) {
      oid = spec;
    } else if (String(spec).startsWith("refs/")) {
      oid = await this.refs.read(spec);
    } else {
      for (const ref of ["refs/heads/" + spec, "refs/tags/" + spec]) {
        if (isValidRefName(ref)) oid = await this.refs.read(ref);
        if (oid) break;
      }
      if (!oid && String(spec).length !== 40) oid = await this.objects.expandPrefix(spec);
    }
    if (!oid) throw new GitCoreError("GIT_REF_UNKNOWN", "revision is unknown");
    if (!expected) return oid;
    let object = await this.objects.read(oid);
    for (let depth = 0; object.kind === "tag" && expected !== "tag"; depth++) {
      if (depth >= 32) throw new GitCoreError("GIT_OBJECT_LIMIT", "annotated tag chain exceeds the configured limit");
      const tag = parseTagBody(object.body, this.objectFormat);
      oid = tag.oid;
      object = await this.objects.read(oid, tag.kind);
    }
    if (object.kind === "commit" && expected === "tree") {
      oid = parseCommitBody(object.body, this.objectFormat).tree;
      object = await this.objects.read(oid, "tree");
    }
    if (object.kind !== expected) throw new GitCoreError("GIT_OBJECT_INVALID", "revision has an unexpected object kind");
    return oid;
  }
  async readCommit(id: ObjectId) { const resolved = await this.resolve(id, "commit"); const body = await this.objects.read(resolved, "commit"); const parsed = parseCommitBody(body.body, this.objectFormat); return { id: resolved, ...parsed, body: body.body };
  }
  async readTree(id: ObjectId) { const body = await this.objects.read(await this.resolve(id, "tree"), "tree"); return parseTreeBody(body.body, this.objectFormat).map(entry => ({ ...entry, name: entry.name })); }
  async files(commit: ObjectId, paths?: readonly string[]) {
    const result = new Map<string, FileEntry>();
    let entries = 0, bytes = 0;
    const visit = async (tree: ObjectId, prefix: string, depth: number) => {
      if (depth > 64) throw new GitCoreError("GIT_TREE_LIMIT", "tree depth exceeds limit");
      for (const entry of await this.readTree(tree)) {
        if (++entries > 100_000) throw new GitCoreError("GIT_TREE_LIMIT", "tree entry count exceeds limit");
        const path = prefix + entry.name;
        if (paths && !paths.some(item => item === path || item.startsWith(path + "/") || path.startsWith(item + "/"))) continue;
        if (entry.kind === "tree") await visit(entry.oid, path + "/", depth + 1);
        else {
          const data = entry.kind === "gitlink" ? undefined : (await this.objects.read(entry.oid, "blob")).body;
          bytes += data?.byteLength ?? 0;
          if (bytes > 512 * 1024 * 1024) throw new GitCoreError("GIT_TREE_LIMIT", "tree contents exceed limit");
          result.set(path, { ...entry, path, data });
        }
      }
    };
    const commitObject = await this.readCommit(commit); await visit(commitObject.tree, "", 0); return result;
  }
  /** Both HTTP and SSH validate the entire tree before opening a checkout path.
   * Symlinks are materialized as their target text by the transport writers. */
  async checkoutFiles(commit: ObjectId) {
    const files = await this.files(commit);
    const paths = new Map<string, string>();
    for (const [path, entry] of files) {
      validatePath(path);
      if (/^\.mao-source\.json(?:\/|$)/i.test(path)) unsafePath();
      const parts = path.split("/");
      let prefix = "";
      for (const part of parts) {
        prefix = prefix ? prefix + "/" + part : part;
        const key = prefix.normalize("NFC").toLowerCase();
        const existing = paths.get(key);
        if (existing && existing !== prefix) unsafePath();
        paths.set(key, prefix);
      }
      if (entry.kind === "symlink") validateLink(path, entry.data!);
    }
    return files;
  }
  async ancestry(commit: ObjectId, options: { limit?: number; firstParent?: boolean } = {}) {
    const result: CommitNode[] = []; const seen = new Set<string>(); const visiting = new Set<string>();
    const visit = async (id: ObjectId): Promise<void> => {
      if (seen.has(id)) return;
      if (seen.size + visiting.size >= 100_000) throw new GitCoreError("GIT_HISTORY_LIMIT", "history exceeds the configured limit");
      if (visiting.has(id)) throw new GitCoreError("GIT_HISTORY_INVALID", "commit history contains a cycle");
      visiting.add(id);
      const item = await this.readCommit(id);
      for (const parent of options.firstParent ? item.parents.slice(0, 1) : item.parents) await visit(parent);
      visiting.delete(id); seen.add(id);
      result.push({ id, tree: item.tree, parents: item.parents, author: item.author, message: item.message });
    };
    await visit(await this.resolve(commit, "commit"));
    return options.limit === undefined ? result : result.slice(Math.max(0, result.length - options.limit));
  }
  async mergeBase(left: ObjectId, right: ObjectId): Promise<ObjectId | null> {
    const [a, b] = await Promise.all([this.ancestry(left), this.ancestry(right)]);
    const reachable = new Set(b.map(commit => commit.id));
    // Traversal is parents first. In a criss-cross merge the first common
    // commit in reverse order is one of the best common ancestors.
    for (let i = a.length - 1; i >= 0; i--) if (reachable.has(a[i].id)) return a[i].id;
    return null;
  }
  async isAncestor(ancestor: ObjectId, descendant: ObjectId) { return (await this.ancestry(descendant)).some(item => item.id === ancestor); }
  async diffTree(before: ObjectId | null, after: ObjectId) {
    const left = before ? await this.files(before) : new Map<string, FileEntry>(); const right = await this.files(after); const paths = new Set([...left.keys(), ...right.keys()]); const result: TreeChange[] = [];
    for (const path of [...paths].sort()) { const a = left.get(path), b = right.get(path); if (!a && b) result.push({ path, after: b, status: "added" }); else if (a && !b) result.push({ path, before: a, status: "deleted" }); else if (a && b && (a.oid !== b.oid || a.mode !== b.mode)) result.push({ path, before: a, after: b, status: a.oid === b.oid ? "mode-changed" : "modified" }); }
    return result;
  }
  async commit(input: CommitInput) {
    assertObjectId(input.tree, this.objectFormat);
    for (const parent of input.parents ?? []) assertObjectId(parent, this.objectFormat);
    const { headers, message } = commitHeader(input);
    const lines = headers.map(([key, value]) => key + " " + value.replaceAll("\n", "\n ") + "\n").join("");
    const body = Buffer.concat([Buffer.from(lines + "\n"), message]);
    parseCommitBody(body, this.objectFormat);
    return this.objects.write({ kind: "commit", body });
  }
  async createBundle(options: BundleOptions = {}) {
    const refs = new Map(options.refs ?? await this.refs.list());
    for (const [ref, id] of refs) {
      if (ref !== "HEAD") assertRefName(ref);
      assertObjectId(id, this.objectFormat);
    }
    if (options.includeHead) {
      const head = await this.refs.head();
      const oid = head.kind === "detached" ? head.oid : head.kind === "symbolic" ? refs.get(head.ref) : undefined;
      if (oid) refs.set("HEAD", oid);
    }
    if (!refs.size) throw new GitCoreError("GIT_REF_UNSET", "bundle requires at least one ref");
    if (options.version === 2 && this.objectFormat.name !== "sha1") {
      throw new GitCoreError("GIT_OBJECT_FORMAT_UNSUPPORTED", "bundle v2 requires SHA-1");
    }
    const objects = await this.objects.reachable([...refs.values()]);
    const prerequisites = new Map<string, string>();
    for (const id of options.prerequisites ?? []) {
      await this.objects.read(id, "commit");
      prerequisites.set(id, "prerequisite");
    }
    for (const id of (await this.objects.reachable([...prerequisites.keys()])).keys()) objects.delete(id);
    return gitBundle(refs, objects, this.objectFormat, { version: options.version, prerequisites });
  }

  async importBundle(bundle: Uint8Array, options: BundleImportOptions = {}): Promise<BundleReceipt> {
    let header: ReturnType<typeof readGitBundleHeader>;
    try { header = readGitBundleHeader(bundle, ref => ref === "HEAD" || isValidRefName(ref)); }
    catch { throw new GitCoreError("GIT_PACK_INVALID", "invalid Git bundle header"); }
    const { refs, prerequisites, pack, format } = header;
    if (format.hashAlgorithm !== this.objectFormat.hashAlgorithm) {
      throw new GitCoreError("GIT_OBJECT_FORMAT_UNSUPPORTED", "bundle and repository object formats differ");
    }
    for (const id of prerequisites) {
      if (!await this.objects.has(id)) throw new GitCoreError("GIT_BUNDLE_PREREQUISITE_MISSING", "required commit is absent");
      await this.objects.read(id, "commit");
    }
    const bases = await this.objects.reachable([...prerequisites]);
    const objects = this.unpack(pack, bases);
    // A bundle cannot borrow unrelated local objects to complete an invalid
    // closure. Only the declared prerequisite graphs are visible here.
    await this.publishChecked(objects, refs, bases);
    if (options.publishRefs) {
      const changes: RefChange[] = [];
      for (const [ref, next] of refs) {
        if (ref !== "HEAD") changes.push({ ref, next, expected: options.expectedRefs?.get(ref) ?? null });
      }
      await this.refs.transact(changes);
    }
    return { refs, objects, prerequisites };
  }

  private unpack(pack: Buffer, bases?: GitObjects) {
    try { return unpackGit(pack, true, bases, this.objectFormat); }
    catch { throw new GitCoreError("GIT_PACK_INVALID", "invalid Git pack"); }
  }

  private async publishChecked(objects: GitObjects, refs?: Map<string, string>, bases?: GitObjects, storage?: PackOptions["storage"], signal?: AbortSignal) {
    const quarantine = new QuarantineObjectStore(this.objects, bases);
    try {
      for (const [id, object] of objects) {
        signal?.throwIfAborted();
        if (await quarantine.write(object) !== id) throw new GitCoreError("GIT_PACK_INVALID", "pack object digest mismatch");
      }
      if (refs) {
        for (const [ref, id] of refs) {
          await quarantine.read(id, ref === "HEAD" || ref.startsWith("refs/heads/") ? "commit" : undefined);
        }
      }
      await quarantine.reachable([...objects.keys()]);
      signal?.throwIfAborted();
      if (storage === "packed") await this.objects.writePacked(objects);
      else await quarantine.publish(signal);
    } finally { await quarantine.discard(); }
  }

  async exportPack(roots: readonly ObjectId[]) {
    return gitPack(await this.objects.reachable(roots), this.objectFormat);
  }

  async importPackStream(source: AsyncIterable<Uint8Array>, options: PackOptions = {}, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const refs = await this.refs.list();
    const bases = refs.size ? await this.objects.reachable([...refs.values()]) : undefined;
    let receipt;
    try {
      receipt = await unpackGitStream(source, bases, this.objectFormat, options.maxBytes, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitCoreError) throw error;
      throw new GitCoreError("GIT_PACK_INVALID", "invalid streamed Git pack");
    }
    signal?.throwIfAborted();
    await this.publishChecked(receipt.objects, undefined, undefined, options.storage, signal);
    return receipt;
  }

  async importPack(pack: Uint8Array, options: PackOptions = {}) {
    if (pack.byteLength > Math.min(maxGitPackBytes, options.maxBytes ?? maxGitPackBytes)) {
      throw new GitCoreError("GIT_PACK_INVALID", "pack exceeds input limit");
    }
    const refs = await this.refs.list();
    const externalBases = refs.size ? await this.objects.reachable([...refs.values()]) : undefined;
    const objects = this.unpack(Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength), externalBases);
    await this.publishChecked(objects, undefined, undefined, options.storage);
    return { objects, bytes: pack.byteLength };
  }
  async fsck() { const refs = await this.refs.list(); const objects = await this.objects.reachable([...refs.values()]); return { refs: refs.size, objects: objects.size }; }
  async archive(commit: ObjectId, options: ArchiveOptions = {}) {
    const prefix = options.prefix ?? "";
    if (prefix) validatePath(prefix.replace(/\/$/, ""));
    const files = await this.checkoutFiles(commit);
    const chunks: Uint8Array[] = [];
    const maxBytes = options.maxBytes ?? 512 * 1024 * 1024;
    const maxFileBytes = options.maxFileBytes ?? maxBytes;
    let total = 1024;
    if (files.size > (options.maxFiles ?? maxArchiveFiles) || total > maxBytes) {
      throw new GitCoreError("GIT_ARCHIVE_LIMIT", "archive exceeds limit");
    }
    for (const [path, entry] of files) {
      const name = prefix + path;
      validatePath(name);
      let data = entry.data ?? Buffer.alloc(0);
      if (data.byteLength > maxFileBytes) throw new GitCoreError("GIT_ARCHIVE_LIMIT", "archive file exceeds limit");
      let type = "0", link = "";
      if (entry.kind === "gitlink") {
        if (options.gitlink === "reject") unsafePath();
        // An empty directory is the checkout placeholder for a submodule.
        type = "5";
      } else if (entry.kind === "symlink") {
        if (options.symlink === "reject") unsafePath();
        if (options.symlink === "preserve") {
          const { target, destination } = validateLink(path, data, files);
          // Never follow a link chain or a dangling target during extraction.
          if (files.get(destination)?.kind !== "blob" || (prefix && !prefix.endsWith("/"))) unsafePath();
          type = "2";
          link = target;
          data = Buffer.alloc(0);
        }
      }
      const padding = (512 - data.byteLength % 512) % 512;
      total += 512 + data.byteLength + padding;
      if (total > maxBytes) throw new GitCoreError("GIT_ARCHIVE_LIMIT", "archive exceeds limit");
      chunks.push(tarHeader(name, data.byteLength, entry.mode, type, link), data, Buffer.alloc(padding));
    }
    chunks.push(Buffer.alloc(1024));
    return Buffer.concat(chunks);
  }
}
