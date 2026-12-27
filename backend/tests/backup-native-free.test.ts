import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackup, restoreBackup, verifyBackup } from "../src/backup";
import { GitRefStore, GitRepository } from "../src/git-core/repository";
import { SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat } from "../src/git-core/types";
import { Context } from "../src/legacy/context";
import { FakeClock } from "../src/legacy/foundation";
import { LocalMachineGit } from "../src/machine-git-local";
import { gitBundle, readGitBundle } from "../src/machine-git-pack";

const author = "Backup <backup@example.invalid> 0 +0000";
const branch = "refs/heads/main";
const bytes = Buffer.from([0, 1, 2, 13, 10, 255]);
const entry = (part: string, oid: string) => Buffer.concat([Buffer.from(part + "\0"), Buffer.from(oid, "hex")]);

async function fixture(root: string, format: GitObjectFormat = SHA1_FORMAT) {
  const live = join(root, "live"), registry = join(root, "repo"), checkpoint = join(root, "backup"), target = join(root, "restore");
  Context.open(live).close();
  const git = join(registry, ".git");
  const repo = await GitRepository.init(git, format);
  const blob = await repo.objects.write({ kind: "blob", body: bytes });
  const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([
    entry("100755 binary", blob), entry("160000 vendor", "b".repeat(format.oidHexLength)),
  ]) });
  const commit = await repo.commit({ tree, author, message: "backup fixture\n" });
  await repo.refs.update(branch, commit, null);
  return { repo, checkpoint, target, git, blob, tree, commit, options: { root: live, registry } };
}

async function temporary(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "mao-backup-native-free-"));
  try { await run(root); }
  finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

test("Registry backup round-trips SHA-1 and SHA-256 packed objects, refs and symbolic HEAD", { timeout: 30_000 }, async () => temporary(async root => {
  for (const format of [SHA1_FORMAT, SHA256_FORMAT]) {
    const { repo, git, commit, checkpoint, target, options } = await fixture(join(root, format.name), format);
    writeFileSync(join(git, "config"), '[extensions]\nobjectFormat = "' + format.name + '" # explicit format\n');
    const tag = await repo.objects.write({ kind: "tag", body: Buffer.from("object " + commit + "\ntype commit\ntag v1\ntagger " + author + "\n\nrelease\n") });
    const pack = await repo.exportPack([tag]);
    rmSync(join(git, "objects"), { recursive: true });
    mkdirSync(join(git, "objects/pack"), { recursive: true });
    const trailer = pack.subarray(-format.packChecksumBytes).toString("hex");
    writeFileSync(join(git, "objects/pack/pack-" + trailer + ".pack"), pack);
    writeFileSync(join(git, "packed-refs"), tag + " refs/tags/v1\n^" + commit + "\n" + commit + " refs/factory/active\n");
    await repo.refs.update("refs/changesets/review", commit, null);
    await repo.refs.update("refs/remotes/origin/main", commit, null);
    writeFileSync(join(git, "refs/remotes/origin/HEAD"), "ref: refs/remotes/origin/main\n");
    writeFileSync(join(options.registry, "untracked"), "discard\n");
    const manifest = await createBackup(options, checkpoint);
    expect(manifest.registry).toMatchObject({
      object_format: format.name, head: branch, head_oid: commit,
      refs: { [branch]: commit, "refs/tags/v1": tag, "refs/factory/active": commit, "refs/changesets/review": commit },
      symbolic_refs: { "refs/remotes/origin/HEAD": "refs/remotes/origin/main" },
    });
    expect(await verifyBackup(checkpoint)).toEqual({ ok: true, problems: [] });
    const restored = await restoreBackup(checkpoint, target);
    const repoRoot = restored.registry!;
    const copy = new GitRepository(join(repoRoot, ".git"));
    expect(copy.format()).toEqual(format);
    expect(await copy.refs.head()).toEqual({ kind: "symbolic", ref: branch });
    expect(Object.fromEntries(await copy.refs.list())).toEqual(manifest.registry!.refs);
    expect(await copy.refs.readDirect("refs/remotes/origin/HEAD")).toBe("ref: refs/remotes/origin/main");
    expect((await copy.objects.read(tag)).kind).toBe("tag");
    expect(readFileSync(join(repoRoot, "binary"))).toEqual(bytes);
    if (process.platform !== "win32") expect(lstatSync(join(repoRoot, "binary")).mode & 0o111).toBe(0o111);
    expect(readdirSync(join(repoRoot, "vendor"))).toEqual([]);
    expect(existsSync(join(repoRoot, "untracked"))).toBe(false);
    expect(existsSync(join(target, "registry.bundle"))).toBe(false);
  }
}));

test("Registry backup preserves a detached HEAD with no refs and an internal relative link", { timeout: 30_000 }, async () => temporary(async root => {
  const { repo, blob, checkpoint, target, options } = await fixture(root, SHA256_FORMAT);
  const link = await repo.objects.write({ kind: "blob", body: Buffer.from("../binary") });
  const sub = await repo.objects.write({ kind: "tree", body: entry("120000 alias", link) });
  const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([entry("100644 binary", blob), entry("40000 nested", sub)]) });
  const oid = await repo.commit({ tree, author, message: "detached" });
  await repo.refs.setHead({ kind: "detached", oid });
  await repo.refs.delete(branch, (await repo.refs.read(branch))!);
  const manifest = await createBackup(options, checkpoint);
  expect(manifest.registry).toMatchObject({ head: null, head_oid: oid, refs: {} });
  const restored = await restoreBackup(checkpoint, target);
  const copy = new GitRepository(join(restored.registry!, ".git"));
  expect(await copy.refs.head()).toEqual({ kind: "detached", oid });
  expect(await copy.resolve("HEAD", "commit")).toBe(oid);
  const path = join(restored.registry!, "nested", "alias");
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readlinkSync(path, "utf8").replaceAll("\\", "/")).toBe("../binary");
  expect(readFileSync(path)).toEqual(bytes);
}));

test("Registry backup detects a moving HEAD, a late ref and outstanding ref locks before publication", { timeout: 30_000 }, async () => temporary(async root => {
  const { git, commit, checkpoint, options } = await fixture(root);
  for (const change of [
    () => writeFileSync(join(git, "HEAD"), commit + "\n"),
    () => writeFileSync(join(git, "refs/heads/late"), commit + "\n"),
    () => writeFileSync(join(git, branch + ".lock"), ""),
  ]) {
    let calls = 0;
    const clock = new class extends FakeClock {
      override now() {
        if (++calls === 2) change(); // A writer wins between bundle creation and manifest publication.
        return super.now();
      }
    }();
    await expect(createBackup({ ...options, clock }, checkpoint)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    expect(existsSync(checkpoint)).toBe(false);
    expect(readdirSync(root).filter(name => name.startsWith(".backup-"))).toEqual([]);
  }
}));

test("Registry verification rejects unsafe refs, missing blobs and extra objects even with matching checksums", { timeout: 30_000 }, async () => temporary(async root => {
  const { repo, checkpoint, target, blob, commit, options } = await fixture(root);
  const manifest = await createBackup(options, checkpoint);
  const manifestPath = join(checkpoint, "manifest.json");
  const bundlePath = join(checkpoint, "registry.bundle");
  const registry = manifest.registry!;
  const original = readFileSync(bundlePath);
  const file = manifest.files.find(item => item.path === "registry.bundle")!;
  mkdirSync(target);
  const rejected = async () => {
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect((await verifyBackup(checkpoint)).ok).toBe(false);
    await expect(restoreBackup(checkpoint, target)).rejects.toMatchObject({ code: "BACKUP_CORRUPT" });
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(root).filter(name => name.startsWith(".restore-"))).toEqual([]);
  };
  for (const ref of ["refs/../../../outside", "refs/heads/Main", "refs/heads/main/child", "refs/heads/nul", "refs/x.lock"]) {
    registry.refs[ref] = commit;
    await rejected();
    delete registry.refs[ref];
  }
  registry.symbolic_refs = { [branch]: branch };
  await rejected();
  delete registry.symbolic_refs;
  registry.object_format = "sha256";
  await rejected();
  registry.object_format = "sha1";
  for (const problem of ["missing", "unreachable", "wrong tree type", "wrong head", "wrong format"]) {
    const { refs, objects } = readGitBundle(original, () => true);
    if (problem === "missing") objects.delete(blob);
    if (problem === "unreachable") objects.set("b".repeat(40), { kind: "blob", body: Buffer.from("not referenced") });
    if (problem === "wrong tree type") {
      const bad = await repo.commit({ tree: blob, author, message: "blob parent\n" });
      objects.clear();
      objects.set(bad, await repo.objects.read(bad));
      objects.set(blob, await repo.objects.read(blob));
      refs.set(branch, bad).set("HEAD", bad);
      registry.refs[branch] = registry.head_oid = bad;
    }
    if (problem === "wrong head") refs.set("HEAD", blob);
    let data = gitBundle(refs, objects);
    if (problem === "wrong format") data = Buffer.concat([Buffer.from("# v3 git bundle\n@object-format=sha256\n"), data.subarray(data.indexOf(10) + 1)]);
    file.size = data.byteLength;
    file.sha256 = "sha256:" + createHash("sha256").update(data).digest("hex");
    writeFileSync(bundlePath, data);
    await rejected();
    registry.refs[branch] = registry.head_oid = commit;
  }
  expect(existsSync(join(root, "outside"))).toBe(false);
}));

test("Registry restore rejects indirect links and backup rejects unsafe paths and secret material", { timeout: 30_000 }, async () => temporary(async root => {
  const { repo, blob, target, checkpoint, options } = await fixture(root);
  const link = await repo.objects.write({ kind: "blob", body: Buffer.from("binary") });
  const indirect = await repo.objects.write({ kind: "blob", body: Buffer.from("alias") });
  const tree = await repo.objects.write({ kind: "tree", body: Buffer.concat([
    entry("120000 alias", link), entry("100644 binary", blob), entry("120000 chain", indirect),
  ]) });
  await repo.refs.setHead({ kind: "detached", oid: await repo.commit({ tree, author, message: "links\n" }) });
  await createBackup(options, checkpoint);
  expect(await verifyBackup(checkpoint)).toEqual({ ok: false, problems: [{ kind: "bundle", path: "registry.bundle" }] });
  await expect(restoreBackup(checkpoint, target)).rejects.toMatchObject({ code: "BACKUP_CORRUPT" });
  expect(existsSync(target)).toBe(false);
  const secret = await repo.objects.write({ kind: "blob", body: Buffer.from("-----BEGIN PRIVATE KEY-----") });
  for (const body of [entry("100644 .git", blob), entry("100644 .env", blob), entry("100644 settings", secret),
    Buffer.concat([entry("100644 A", blob), entry("100644 a", blob)])]) {
    const tree = await repo.objects.write({ kind: "tree", body });
    await repo.refs.setHead({ kind: "detached", oid: await repo.commit({ tree, author, message: "blocked\n" }) });
    await expect(createBackup(options, target)).rejects.toMatchObject({ code: "BACKUP_SOURCE_CORRUPT" });
    expect(existsSync(target)).toBe(false);
  }
}));

test("Registry restore discards a failed checkout before publishing the target", { timeout: 30_000 }, async () => temporary(async root => {
  const { checkpoint, target, options } = await fixture(root);
  await createBackup(options, checkpoint);
  const original = GitRefStore.prototype.setHead;
  let reached = false;
  try {
    GitRefStore.prototype.setHead = async function (head) {
      await original.call(this, head);
      if (this.root.startsWith(join(root, ".restore-"))) {
        reached = true;
        writeFileSync(join(this.root, "..", "binary"), "a concurrent file");
      }
    };
    await expect(restoreBackup(checkpoint, target)).rejects.toMatchObject({ code: "BACKUP_CORRUPT" });
  } finally { GitRefStore.prototype.setHead = original; }
  expect(reached).toBe(true);
  expect(existsSync(target)).toBe(false);
  expect(readdirSync(root).filter(name => name.startsWith(".restore-"))).toEqual([]);
  expect(await verifyBackup(checkpoint)).toEqual({ ok: true, problems: [] });
  expect((await restoreBackup(checkpoint, target)).root).toBe(target);
}));

test("Machine backup checks late ref changes and restores committed and unborn repositories with CAS", { timeout: 30_000 }, async () => temporary(async root => {
  const { checkpoint, target, options } = await fixture(root);
  const machine = "1".repeat(64), empty = "2".repeat(64);
  const source = join(options.root, "machine-git", machine);
  const repository = new LocalMachineGit(source);
  await repository.init();
  await new LocalMachineGit(join(options.root, "machine-git", empty)).init();
  const oid = await repository.commit(new Map([["main.ts", bytes]]), null, "initial", "author");
  expect(await repository.update(branch, oid, null)).toBe(true);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const cas = join("cas", "sha256", digest.slice(0, 2), digest.slice(2));
  await Bun.write(join(options.root, cas), bytes);
  let calls = 0;
  const clock = new class extends FakeClock {
    override now() {
      if (++calls === 2) writeFileSync(join(source, "refs/heads/develop"), oid + "\n");
      return super.now();
    }
  }();
  await expect(createBackup({ ...options, clock }, checkpoint)).rejects.toMatchObject({ code: "BACKUP_BUSY" });
  expect(existsSync(checkpoint)).toBe(false);
  const manifest = await createBackup(options, checkpoint);
  expect(manifest.files.map(file => file.path)).toContain("machine-bundles/" + empty + ".empty");
  expect(manifest.files.map(file => file.path)).toContain("machine-bundles/" + machine + ".bundle");
  await restoreBackup(checkpoint, target);
  const restored = new LocalMachineGit(join(target, "machine-git", machine));
  expect(Object.fromEntries(await restored.refs())).toEqual({ [branch]: oid, "refs/heads/develop": oid });
  expect((await restored.files(oid)).get("main.ts")).toEqual(bytes);
  expect((await new LocalMachineGit(join(target, "machine-git", empty)).refs()).size).toBe(0);
  expect(readFileSync(join(target, cas))).toEqual(bytes);
}));

test("Machine backup preserves SHA-256 and SHA-1 formats for packed and unborn repositories", { timeout: 30_000 }, async () => temporary(async root => {
  const { checkpoint, target, options } = await fixture(root);
  const cases = [];
  for (const format of [SHA1_FORMAT, SHA256_FORMAT]) {
    const key = (format.name === "sha1" ? "1" : "2").repeat(64);
    const unborn = (format.name === "sha1" ? "3" : "4").repeat(64);
    const source = join(options.root, "machine-git", key);
    const repo = new LocalMachineGit(source, format);
    await repo.init();
    await new LocalMachineGit(join(options.root, "machine-git", unborn), format).init();
    const commit = await repo.commit(new Map([["machine.txt", bytes]]), null, "Machine snapshot", "Developer");
    expect(commit.length).toBe(format.oidHexLength);
    expect(await repo.update(branch, commit, null)).toBe(true);
    const pack = await new GitRepository(source).exportPack([commit]);
    rmSync(join(source, "objects"), { recursive: true });
    mkdirSync(join(source, "objects", "pack"), { recursive: true });
    const trailer = pack.subarray(-format.packChecksumBytes).toString("hex");
    writeFileSync(join(source, "objects", "pack", "pack-" + trailer + ".pack"), pack);
    cases.push({ key, unborn, commit, format });
  }
  const manifest = await createBackup(options, checkpoint);
  const path = join(checkpoint, "manifest.json");
  for (const { key, unborn, format } of cases) {
    const file = manifest.files.find(file => file.path === "machine-bundles/" + key + ".bundle")!;
    const marker = manifest.files.find(file => file.path === "machine-bundles/" + unborn + ".empty")!;
    expect(file.object_format).toBe(format.name);
    expect(marker).toMatchObject({ object_format: format.name, size: 0 });
    expect(readGitBundle(readFileSync(join(checkpoint, file.path))).format.hashAlgorithm).toBe(format.name);
    if (format.name === "sha1") {
      // Checkpoints written before object_format was recorded were always SHA-1.
      delete file.object_format;
      delete marker.object_format;
    } else {
      file.object_format = "sha1";
      writeFileSync(path, JSON.stringify(manifest));
      expect(await verifyBackup(checkpoint)).toEqual({ ok: false, problems: [{ kind: "bundle", path: file.path }] });
      await expect(restoreBackup(checkpoint, target)).rejects.toMatchObject({ code: "BACKUP_CORRUPT" });
      expect(existsSync(target)).toBe(false);
      file.object_format = "sha256";
    }
  }
  writeFileSync(path, JSON.stringify(manifest));
  expect(await verifyBackup(checkpoint)).toEqual({ ok: true, problems: [] });
  await restoreBackup(checkpoint, target);
  for (const { key, unborn, commit, format } of cases) {
    const copy = new LocalMachineGit(join(target, "machine-git", key));
    const empty = new LocalMachineGit(join(target, "machine-git", unborn));
    expect(copy.format()).toEqual(format);
    expect(empty.format()).toEqual(format);
    expect((await empty.refs()).size).toBe(0);
    expect((await copy.refs()).get(branch)).toBe(commit);
    expect((await copy.files(commit)).get("machine.txt")).toEqual(bytes);
  }
}));

test("Backup rejects an unknown object format instead of defaulting to SHA-1", async () => temporary(async root => {
  const { checkpoint, options, git } = await fixture(root);
  const unsupported = "[extensions]\nobjectFormat = unknown\n";
  writeFileSync(join(git, "config"), unsupported);
  await expect(createBackup(options, checkpoint)).rejects.toMatchObject({ code: "BACKUP_UNSUPPORTED" });
  writeFileSync(join(git, "config"), "[core]\nbare = false\n");
  const machine = join(options.root, "machine-git", "3".repeat(64));
  await new LocalMachineGit(machine).init();
  writeFileSync(join(machine, "config"), unsupported);
  await expect(createBackup(options, checkpoint)).rejects.toMatchObject({ code: "BACKUP_UNSUPPORTED" });
  expect(existsSync(checkpoint)).toBe(false);
}));
