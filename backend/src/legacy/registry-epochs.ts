import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Context } from "./context";
import { FactoryError } from "./errors";
import { seedLegacyEventSequence, writeGovernanceEvent } from "./event-sequence";
import { canonicalJson, utcIso } from "./foundation";
import { readGovernedRegistry, readRegistrySignaturePolicy } from "./registry-config";
import { extractRegistryCommit } from "./registry-files";
import { readConfiguredConstitutionAuthority } from "../constitution-authority";
import { loadSnapshot, RegistrySnapshotStore, Snapshot } from "./snapshot";
import { hasTable } from "./schema";
import { GitRepository } from "../git-core/repository";
import { createGitSignatureVerifier, type GitSignatureResult } from "../git-core/signature";
import { GitCoreError, isObjectId } from "../git-core/types";

const pointerNames = ["active", "candidate", "previous"] as const;
type Pointer = typeof pointerNames[number];
type Pointers = Record<Pointer, string | null>;
type EpochRow = { commit: string; tree: string; built_at: string };

function publishDirectory(source: string, target: string): void {
  try {
    renameSync(source, target);
  } catch (error) {
    if (process.platform !== "win32" || (error as { code?: string }).code !== "EPERM") throw error;
    // Windows may retain a directory handle briefly after the files were verified.
    try {
      cpSync(source, target, { recursive: true, errorOnExist: true, force: false });
    } catch (copyError) {
      rmSync(target, { recursive: true, force: true });
      throw copyError;
    }
  }
}

export type Epoch = EpochRow & { retain: boolean };

interface EpochOptions {
  registry?: string;
  gitTimeoutSeconds?: number;
}

export class EpochStore {
  private readonly cache = new Map<string, Snapshot>();

  private constructor(readonly context: Context, readonly registry: string, private readonly timeoutMs: number) {
    context.db.exec(`
      CREATE TABLE IF NOT EXISTS epochs ("commit" TEXT PRIMARY KEY, tree TEXT NOT NULL, built_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS epoch_pointers (name TEXT PRIMARY KEY, "commit" TEXT NOT NULL REFERENCES epochs("commit"));
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at TEXT NOT NULL,
        kind TEXT NOT NULL, job_id TEXT, data TEXT NOT NULL, run_id TEXT
      );
      CREATE TABLE IF NOT EXISTS legacy_sequences (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
    `);
    context.db.query(seedLegacyEventSequence(context.db.dialect)).run();
  }

  static async open(context: Context, options: EpochOptions = {}): Promise<EpochStore> {
    const config = options.registry ? undefined : readGovernedRegistry(context.root);
    const registry = options.registry ?? config?.registry;
    if (!registry) throw new FactoryError("REGISTRY_NOT_CONFIGURED", "没有配置 Registry Git 仓库");
    const absolute = resolve(registry);
    if (!existsSync(join(absolute, ".git"))) {
      throw new FactoryError("REGISTRY_NOT_CONFIGURED", "Registry 必须是 Git 工作树", { path: absolute });
    }
    const seconds = options.gitTimeoutSeconds ?? config?.gitTimeoutSeconds ?? 60;
    const timeout = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 60_000;
    const store = new EpochStore(context, absolute, timeout);
    await store.repository().refs.head();
    return store;
  }

  repository(): GitRepository { return new GitRepository(join(this.registry, ".git")); }

  private async verify(commit: string): Promise<string> {
    try {
      return await this.repository().resolve(commit, "commit");
    } catch { /* Give all unresolved commit references the same public error. */ }
    throw new FactoryError("COMMIT_NOT_FOUND", "找不到提交", { commit });
  }

  private find(commit: string): EpochRow | null {
    return this.context.db.query<EpochRow>('SELECT "commit", tree, built_at FROM epochs WHERE "commit" = ?').get(commit);
  }

  private hasCache(directory: string): boolean {
    return existsSync(join(directory, "registry")) && existsSync(join(directory, "resolutions.json"));
  }

  private async expand(commit: string, stage: string): Promise<Snapshot> {
    const registry = join(stage, "registry");
    mkdirSync(registry);
    await extractRegistryCommit(this.repository(), commit, registry);
    const checked = await loadSnapshot(registry);
    writeFileSync(join(stage, "resolutions.json"), canonicalJson(checked.result.resolutions.map((item) => ({ ...item, origin: "precomputed" }))), "utf8");
    const root = join(this.context.root, "epochs", commit, "registry");
    return new Snapshot(root, commit, checked.docs, { ...checked.result, root, registry: { ...checked.result.registry, root } });
  }

  async build(reference: string): Promise<Epoch> {
    const commit = await this.verify(reference);
    return this.buildVerified(commit);
  }

  private async buildVerified(commit: string): Promise<Epoch> {
    const epochs = join(this.context.root, "epochs");
    const destination = join(epochs, commit);
    const existing = this.find(commit);
    if (existing && this.hasCache(destination)) return { ...existing, retain: this.isRetained(commit) };
    const tree = (await this.repository().readCommit(commit)).tree;
    mkdirSync(epochs, { recursive: true });
    const stage = mkdtempSync(join(epochs, `${commit}.part-`));
    const { db, clock } = this.context;
    try {
      const snapshot = await this.expand(commit, stage);
      let published = false;
      try {
        const built = db.transaction(() => {
          const concurrent = this.find(commit);
          if (concurrent && concurrent.tree !== tree) {
            throw new FactoryError("EPOCH_CORRUPT", "Git 提交的目录树与已登记的 epoch 不符", { commit });
          }
          if (concurrent) {
            const registry = join(destination, "registry");
            const resolutions = join(destination, "resolutions.json");
            mkdirSync(destination, { recursive: true });
            if (!existsSync(registry)) {
              publishDirectory(join(stage, "registry"), registry);
              published = true;
            }
            if (!existsSync(resolutions)) renameSync(join(stage, "resolutions.json"), resolutions);
            return concurrent;
          }
          // A previous interrupted build can leave an unregistered directory.
          rmSync(destination, { recursive: true, force: true });
          publishDirectory(stage, destination);
          published = true;
          const builtAt = utcIso(clock.now());
          db.query('INSERT INTO epochs ("commit", tree, built_at) VALUES (?, ?, ?)').run(commit, tree, builtAt);
          this.event("epoch.built", { commit, tree });
          return { commit, tree, built_at: builtAt };
        }).immediate();
        if (published) this.cache.set(commit, snapshot);
        return { ...built, retain: this.isRetained(commit) };
      } catch (error) {
        if (published && !this.find(commit)) rmSync(destination, { recursive: true, force: true });
        throw error;
      }
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }

  async materialize(reference: string): Promise<Snapshot> {
    const commit = await this.verify(reference);
    const cached = this.cache.get(commit);
    if (cached && this.hasCache(join(this.context.root, "epochs", commit))) return cached;
    await this.buildVerified(commit);
    const built = this.cache.get(commit);
    if (built) return built;
    const registry = join(this.context.root, "epochs", commit, "registry");
    const source = await loadSnapshot(registry);
    const snapshot = new Snapshot(registry, commit, source.docs, source.result);
    this.cache.set(commit, snapshot);
    return snapshot;
  }

  async materializeCurrent(reference: string): Promise<Snapshot> {
    const original = await this.materialize(reference);
    const authority = readConfiguredConstitutionAuthority();
    if (!authority) return original;
    const current = await new RegistrySnapshotStore(this.context.db).capture(original.root, authority);
    return new Snapshot(current.root, current.epoch, current.docs, current.result, original.epoch);
  }

  current(): string {
    const active = this.pointers().active;
    if (!active) throw new FactoryError("EPOCH_UNSET", "没有 active epoch");
    return active;
  }

  pointers(): Pointers {
    const pointers: Pointers = { active: null, candidate: null, previous: null };
    const rows = this.context.db.query<{ name: Pointer; commit: string }>('SELECT name, "commit" FROM epoch_pointers').all();
    for (const row of rows) if (pointerNames.includes(row.name)) pointers[row.name] = row.commit;
    return pointers;
  }

  async init(reference: string, by: string): Promise<string> {
    if (this.pointers().active) throw new FactoryError("EPOCH_STATE_INVALID", "active 指针已经存在", { op: "init" });
    const { commit } = await this.build(reference);
    if (readConfiguredConstitutionAuthority()) await this.materializeCurrent(commit);
    this.context.db.transaction(() => {
      if (this.pointers().active) throw new FactoryError("EPOCH_STATE_INVALID", "active 指针已经存在", { op: "init" });
      this.writePointer("active", commit, { by, reason: "init" });
    }).immediate();
    await this.syncRefs();
    return commit;
  }

  async setPointer(name: Pointer, reference: string | null, change: { by: string; reason: string }): Promise<void> {
    const commit = reference === null ? null : await this.verify(reference);
    if (commit && name !== "previous" && readConfiguredConstitutionAuthority()) await this.materializeCurrent(commit);
    this.context.db.transaction(() => this.writePointer(name, commit, change)).immediate();
    await this.syncRefs();
  }

  updateRolloutPointers(base: string, commit: string, outcome: "stage" | "promote" | "discard" | "rollback"): boolean {
    return this.context.db.transaction(() => {
      const pointers = this.pointers();
      const change = { by: "governance", reason: outcome };
      if (outcome === "stage") {
        if (pointers.active !== base || (pointers.candidate && pointers.candidate !== commit)) return false;
        if (!pointers.candidate) this.writePointer("candidate", commit, change);
        return true;
      }
      if (outcome === "discard") {
        if (pointers.candidate === commit) this.writePointer("candidate", null, change);
        return true;
      }
      if (outcome === "promote") {
        if (pointers.active !== base || pointers.candidate !== commit) return false;
        this.writePointer("previous", base, change);
        this.writePointer("active", commit, change);
        this.writePointer("candidate", null, change);
        return true;
      }
      if (pointers.active !== commit || pointers.previous !== base) return false;
      this.writePointer("previous", commit, change);
      this.writePointer("active", base, change);
      return true;
    }).immediate();
  }

  private writePointer(name: Pointer, commit: string | null, change: { by: string; reason: string }): void {
    if (!pointerNames.includes(name)) throw new Error("Invalid epoch pointer");
    const { db } = this.context;
    const from = this.pointers()[name];
    if (commit === null) db.query("DELETE FROM epoch_pointers WHERE name = ?").run(name);
    else {
      if (!this.find(commit)) throw new FactoryError("EPOCH_NOT_FOUND", "epoch 还没有构建", { commit });
      if (db.query('SELECT 1 FROM epoch_pointers WHERE name=?').get(name)) {
        db.query('UPDATE epoch_pointers SET "commit"=? WHERE name=?').run(commit, name);
      } else {
        db.query('INSERT INTO epoch_pointers (name, "commit") VALUES (?, ?)').run(name, commit);
      }
    }
    this.event("epoch.pointer", { name, from, to: commit, ...change });
  }

  async syncRefs(): Promise<void> {
    // The database is authoritative. Replace symbolic refs themselves, never their targets.
    const repository = this.repository();
    const deadline = this.context.clock.monotonic() + this.timeoutMs / 1_000;
    for (let attempt = 0; attempt < 5; attempt++) {
      const pointers = this.pointers();
      if (pointerNames.some((name) => pointers[name] !== null && !isObjectId(pointers[name], repository.format()))) {
        throw new FactoryError("EPOCH_CORRUPT", "数据库的 epoch 指针格式异常");
      }
      const changes = await Promise.all(pointerNames.map(async name => {
        const ref = `refs/factory/${name}`;
        return { ref, expected: await repository.refs.readDirect(ref), next: pointers[name] };
      }));
      if (this.context.clock.monotonic() > deadline) throw new FactoryError("GIT_FAILED", "同步 Git 引用超时");
      try {
        await repository.refs.transact(changes.filter(change => change.expected !== change.next));
      } catch (error) {
        if (!(error instanceof GitCoreError) || !["GIT_REF_MOVED", "GIT_REF_LOCKED"].includes(error.code)) throw error;
        if (attempt === 4) throw error;
        if (error.code === "GIT_REF_LOCKED") await this.context.clock.sleep(0.01 * (attempt + 1));
        continue;
      }
      const published = await Promise.all(changes.map(change => repository.refs.readDirect(change.ref)));
      const current = this.pointers();
      if (pointerNames.every((name, index) => current[name] === pointers[name] && published[index] === pointers[name])) return;
    }
    throw new FactoryError("GIT_FAILED", "同步 Git 引用期间 epoch 指针持续变化");
  }

  async rollback(reference: string | undefined, by: string): Promise<string> {
    const verified = reference === undefined ? undefined : await this.verify(reference);
    const authorityTarget = readConfiguredConstitutionAuthority() ? verified ?? this.pointers().previous : undefined;
    if (authorityTarget) await this.materializeCurrent(authorityTarget);
    const target = this.context.db.transaction(() => {
      const pointers = this.pointers();
      const commit = verified ?? pointers.previous;
      if (!commit) throw new FactoryError("EPOCH_UNSET", "没有可回滚的 previous");
      if (authorityTarget && commit !== authorityTarget) throw new FactoryError("REGISTRY_ROUTE_CHANGED", "Registry 回滚版本已变化");
      if (!this.find(commit)) throw new FactoryError("EPOCH_NOT_FOUND", "回滚目标还没有构建", { commit });
      if (pointers.active === commit) throw new FactoryError("EPOCH_STATE_INVALID", "不能回滚到当前 active", { commit });
      const change = { by, reason: "rollback" };
      this.writePointer("previous", pointers.active, change);
      this.writePointer("active", commit, change);
      if (pointers.candidate) this.writePointer("candidate", null, change);
      return commit;
    }).immediate();
    await this.syncRefs();
    return target;
  }

  async adopt(reference: string, by: string): Promise<string> {
    if (readConfiguredConstitutionAuthority()) throw new FactoryError("CONSTITUTION_HOST_SIGNATURE_REQUIRED", "由宿主宪法账本签批生效");
    const commit = await this.verify(reference);
    const active = this.current();
    const reject = (reason: string, detail: object = {}) => new FactoryError("EPOCH_ADOPT_INVALID", "不满足宪法采纳条件", { reason, ...detail });
    const repository = this.repository();
    const commitObject = await repository.readCommit(commit);
    if (commitObject.parents.length !== 1 || commitObject.parents[0] !== active) throw reject("parent");
    const paths = (await repository.diffTree(active, commit)).map(item => item.path);
    if (!paths.length || paths.some((path) => !path.startsWith("constitution/"))) throw reject("paths", { paths });
    const policy = readRegistrySignaturePolicy(this.context.root, this.registry);
    const result = await createGitSignatureVerifier().verify(commitObject, policy)
      .catch((): GitSignatureResult => ({ status: "invalid" }));
    const algorithm = result.algorithm && policy.allowedAlgorithms?.includes(result.algorithm) ? result.algorithm : undefined;
    let status = result.reason === "GIT_SIGNATURE_REQUIRED" ? "unsigned" : result.status;
    if (status === "valid" && (!algorithm || !result.format || !result.keyFingerprint)) status = "invalid";
    const signature = {
      status,
      ...(result.format && { format: result.format }),
      ...(algorithm && { algorithm }),
      ...(status === "valid" && { keyFingerprint: result.keyFingerprint }),
    };
    const record = () => this.event("epoch.signature", { commit, by, signature });
    if (signature.status !== "valid") {
      this.context.db.transaction(record).immediate();
      throw reject(signature.status, { signature, ...(signature.status === "unsupported" && { code: "GIT_SIGNATURE_UNSUPPORTED" }) });
    }
    await this.buildVerified(commit);
    this.context.db.transaction(() => {
      if (this.current() !== active) throw reject("parent");
      if (readConfiguredConstitutionAuthority()) throw new FactoryError("CONSTITUTION_HOST_SIGNATURE_REQUIRED", "由宿主宪法账本签批生效");
      if (canonicalJson(readRegistrySignaturePolicy(this.context.root, this.registry)) !== canonicalJson(policy)) throw reject("policy_changed");
      record();
      const change = { by, reason: "adopt" };
      this.writePointer("previous", active, change);
      this.writePointer("active", commit, change);
    }).immediate();
    await this.syncRefs();
    return commit;
  }

  async retain(reference: string): Promise<boolean> {
    return this.isRetained(await this.verify(reference));
  }

  list(): Epoch[] {
    return this.context.db.query<EpochRow>('SELECT "commit", tree, built_at FROM epochs ORDER BY built_at, "commit"').all()
      .map((row) => ({ ...row, retain: this.isRetained(row.commit) }));
  }

  async show(reference?: string): Promise<Epoch & { pointers: Pointer[] }> {
    const commit = reference === undefined ? this.current() : await this.verify(reference);
    const epoch = this.find(commit);
    if (!epoch) throw new FactoryError("COMMIT_NOT_FOUND", "找不到已构建的提交", { commit: reference ?? commit });
    const pointers = this.pointers();
    return { ...epoch, retain: this.isRetained(commit), pointers: pointerNames.filter((name) => pointers[name] === commit) };
  }

  private isRetained(commit: string): boolean {
    if (Object.values(this.pointers()).includes(commit)) return true;
    const { db } = this.context;
    return Boolean(
      hasTable(db, "runs") && db.query("SELECT 1 FROM runs WHERE epoch = ? AND state NOT IN ('SUCCEEDED','FAILED','CANCELLED') LIMIT 1").get(commit) ||
      hasTable(db, "jobs") && db.query("SELECT 1 FROM jobs WHERE epoch = ? AND state NOT IN ('SEALED','DEAD') LIMIT 1").get(commit) ||
      hasTable(db, "changesets") && db.query(`SELECT 1 FROM changesets WHERE (base_epoch = ? OR "commit" = ?) AND state NOT IN ('rejected','rolled-back','withdrawn') LIMIT 1`).get(commit, commit),
    );
  }

  private event(kind: string, data: object): void {
    const { db, clock, ids } = this.context;
    writeGovernanceEvent(db, ids.new("ev"), utcIso(clock.now()), kind, data);
  }
}
