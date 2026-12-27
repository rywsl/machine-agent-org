import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BlobProvider } from "../providers";
import { insertIgnore } from "../sql";
import type { AsyncStateDatabase } from "../state-database";
import type { readConfiguredConstitutionAuthority } from "../constitution-authority";
import { FactoryError } from "./errors";
import { canonicalBytes, canonicalJson, digestBytes } from "./foundation";
import { applyConstitutionAuthority, freezeRegistrySnapshot, loadRegistryTree, readRegistryTree, restoreRegistrySnapshot, Snapshot, type FrozenRegistryRow } from "./snapshot";
import { GitRepository } from "../git-core/repository";
import { isObjectId } from "../git-core/types";
import { extractRegistryCommit, registryTarget } from "./registry-files";

function readManifest(epoch: string, manifest: string, treeDigest: string): Record<string, string> {
  try {
    const files = JSON.parse(manifest);
    if (files && typeof files === "object" && !Array.isArray(files)
      && Object.values(files).every(digest => typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest))
      && digestBytes(canonicalBytes(files)) === treeDigest) return files;
  } catch { /* Report malformed entries and integrity failures uniformly. */ }
  throw new FactoryError("EPOCH_CORRUPT", "Registry 文件清单摘要不匹配", { epoch });
}

export class AsyncRegistrySnapshots {
  constructor(private readonly db: AsyncStateDatabase, private readonly blob: BlobProvider) {}

  async init(): Promise<void> {
    // A protected constitution can give the same source commit several
    // effective epochs. Never substitute a live pointer for this mapping.
    await this.db.exec("CREATE TABLE IF NOT EXISTS async_registry_sources (source_oid VARCHAR(64) NOT NULL,epoch VARCHAR(64) NOT NULL,tree_digest VARCHAR(71) NOT NULL,payload_digest VARCHAR(71) NOT NULL,PRIMARY KEY(source_oid,epoch))");
    if (this.db.dialect === "mysql") {
      await this.db.exec("CREATE TABLE IF NOT EXISTS registry_snapshots (epoch VARCHAR(255) PRIMARY KEY, tree_digest VARCHAR(255) NOT NULL, payload LONGTEXT NOT NULL, payload_digest VARCHAR(255) NOT NULL)");
      await this.db.exec("CREATE TABLE IF NOT EXISTS async_registry_files (epoch VARCHAR(255) PRIMARY KEY, files LONGTEXT NOT NULL)");
    } else {
      await this.db.exec("CREATE TABLE IF NOT EXISTS registry_snapshots (epoch VARCHAR(255) PRIMARY KEY, tree_digest VARCHAR(255) NOT NULL, payload TEXT NOT NULL, payload_digest VARCHAR(255) NOT NULL)");
      await this.db.exec("CREATE TABLE IF NOT EXISTS async_registry_files (epoch VARCHAR(255) PRIMARY KEY, files TEXT NOT NULL)");
    }
  }

  async has(epoch: string): Promise<boolean> {
    return Boolean(await this.find(epoch));
  }

  async readFrozen(epoch: string): Promise<Snapshot | undefined> {
    const row = await this.find(epoch);
    if (!row) return undefined;
    const manifest = await this.db.query<{ files: string }>("SELECT files FROM async_registry_files WHERE epoch=?").get(epoch);
    if (!manifest) return undefined;
    readManifest(epoch, manifest.files, row.tree_digest);
    return restoreRegistrySnapshot(epoch, row);
  }

  async capture(registry: string, commit?: string, authority?: ReturnType<typeof readConfiguredConstitutionAuthority>): Promise<Snapshot> {
    if (commit === undefined) return this.captureTree(registry, undefined, authority);
    const repository = new GitRepository(existsSync(join(registry, ".git")) ? join(registry, ".git") : registry);
    if (!isObjectId(commit, repository.format())) throw new FactoryError("EPOCH_CORRUPT", "Registry commit 无效", { commit });
    const resolved = await repository.resolve(commit, "commit").catch(() => null);
    if (resolved !== commit) throw new FactoryError("EPOCH_NOT_FOUND", "无法读取已激活的 Registry commit", { commit });
    const stage = mkdtempSync(join(tmpdir(), "mao-registry-"));
    try {
      await extractRegistryCommit(repository, resolved, stage);
      return await this.captureTree(stage, commit, authority);
    } finally { await rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }); }
  }

  private async captureTree(registry: string, commit?: string, authority?: ReturnType<typeof readConfiguredConstitutionAuthority>): Promise<Snapshot> {
    const original = await readRegistryTree(registry);
    const tree = applyConstitutionAuthority(original, authority);
    const parsed = loadRegistryTree(tree);
    const snapshot = commit && !authority ? new Snapshot(parsed.root, commit, parsed.docs, parsed.result) : parsed;
    const frozen = freezeRegistrySnapshot(snapshot, tree.digest);
    const files = Object.entries(tree.entries);
    if (!(await this.find(snapshot.epoch)) || !await this.db.query("SELECT epoch FROM async_registry_files WHERE epoch=?").get(snapshot.epoch)) {
      for (const [path, expected] of files) {
        const actual = original.entries[path] === expected ? await this.blob.putFile(join(registry, ...path.split("/")))
          : await this.blob.put(new TextEncoder().encode(tree.sources[path]), expected);
        if (actual !== expected) throw new FactoryError("EPOCH_MISMATCH", "Registry 文件在冻结期间发生变化", { path });
      }
    }
    await this.db.transaction(async (db) => {
      await db.query(insertIgnore(db.dialect ?? "sqlite", "registry_snapshots", ["epoch", "tree_digest", "payload", "payload_digest"], ["epoch"]))
        .run(snapshot.epoch, frozen.tree_digest, frozen.payload, frozen.payload_digest);
      const stored = await db.query<FrozenRegistryRow>("SELECT tree_digest,payload,payload_digest FROM registry_snapshots WHERE epoch=?").get(snapshot.epoch);
      if (!stored) throw new FactoryError("EPOCH_NOT_FOUND", "无法登记 Registry 快照", { epoch: snapshot.epoch });
      restoreRegistrySnapshot(snapshot.epoch, stored, tree.digest);
      if (commit && authority) {
        await db.query(insertIgnore(db.dialect ?? "sqlite", "async_registry_sources",
          ["source_oid", "epoch", "tree_digest", "payload_digest"], ["source_oid", "epoch"]))
          .run(commit, snapshot.epoch, stored.tree_digest, stored.payload_digest);
        const mapping = await db.query("SELECT epoch FROM async_registry_sources WHERE source_oid=? AND epoch=? AND tree_digest=? AND payload_digest=?")
          .get(commit, snapshot.epoch, stored.tree_digest, stored.payload_digest);
        if (!mapping) throw new FactoryError("EPOCH_MISMATCH", "Registry 来源映射与快照不符", { epoch: snapshot.epoch, commit });
      }
      await db.query(insertIgnore(db.dialect ?? "sqlite", "async_registry_files", ["epoch", "files"], ["epoch"]))
        .run(snapshot.epoch, canonicalJson(tree.entries));
      const manifest = await db.query<{ files: string }>("SELECT files FROM async_registry_files WHERE epoch=?").get(snapshot.epoch);
      if (!manifest) throw new FactoryError("EPOCH_NOT_FOUND", "无法登记 Registry 文件清单", { epoch: snapshot.epoch });
      readManifest(snapshot.epoch, manifest.files, stored.tree_digest);
    });
    return snapshot;
  }

  async withSnapshot<T>(epoch: string, work: (snapshot: Snapshot) => Promise<T>): Promise<T> {
    const row = await this.find(epoch);
    if (!row) throw new FactoryError("EPOCH_NOT_FOUND", "找不到已冻结的 Registry 快照", { epoch });
    const manifest = await this.db.query<{ files: string }>("SELECT files FROM async_registry_files WHERE epoch=?").get(epoch);
    if (!manifest) return work(restoreRegistrySnapshot(epoch, row));
    const files = readManifest(epoch, manifest.files, row.tree_digest);
    const seen = new Set<string>();
    const stage = mkdtempSync(join(tmpdir(), "mao-registry-"));
    try {
      for (const [path, digest] of Object.entries(files)) {
        const destination = registryTarget(stage, path, seen);
        await mkdir(dirname(destination), { recursive: true });
        await this.blob.getFile(digest, destination);
      }
      return await work(restoreRegistrySnapshot(epoch, row, undefined, stage));
    } finally { await rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }); }
  }

  private find(epoch: string): Promise<FrozenRegistryRow | null> {
    return this.db.query<FrozenRegistryRow>("SELECT tree_digest,payload,payload_digest FROM registry_snapshots WHERE epoch=?").get(epoch);
  }
}
