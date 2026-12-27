import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { digestBytes } from "./legacy/foundation";
import { revisionPattern } from "./factory-releases";
import type { SourceReleaseRegistration } from "./factory-release-builder";
import type { ManagedDatabase } from "./sqlite";
import { GitRepository } from "./git-core/repository";

const pathPattern = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,220}$/;
const forbidden = /^(?:deploy\/|prompts\/|evals\/|tools\/|spec\/mrl\/constitution\/|\.github\/|package\.json$|bun\.lock$|frontend\/package\.json$|backend\/src\/(?:prompt-[a-z-]+|factory-(?:source-candidates|maintenance|release-builder|releases)|constitution-(?:authority|governance)|cli|management-capabilities|foreman-mailbox)\.ts$)/i;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,126}$/;
const encoder = new TextEncoder();
const digestPattern = /^sha256:[a-f0-9]{64}$/;

export type CandidateFileEdit = { path: string; expected: string | null; content: string | null };
type Workspace = { id: string; owner: string; base: string; revision: string | null; request: string | null };

export function candidatePath(path: string) {
  return pathPattern.test(path) && !path.split("/").some(part => !part || part === "." || part === ".." || part.endsWith(".")) && !forbidden.test(path);
}

type TreeNode = { files: Map<string, { mode: string; oid: string }>; dirs: Map<string, TreeNode> };

async function writeTree(repository: GitRepository, files: Map<string, { mode: string; data: Uint8Array }>): Promise<string> {
  const root: TreeNode = { files: new Map(), dirs: new Map() };
  for (const [path, file] of files) {
    const parts = path.split("/");
    let node = root;
    for (let index = 0; index < parts.length - 1; index += 1) {
      let next = node.dirs.get(parts[index]!);
      if (!next) { next = { files: new Map(), dirs: new Map() }; node.dirs.set(parts[index]!, next); }
      node = next;
    }
    const name = parts.at(-1)!;
    node.files.set(name, { mode: file.mode, oid: await repository.objects.write({ kind: "blob", body: Buffer.from(file.data) }) });
  }
  const materialize = async (node: TreeNode): Promise<string> => {
    const entries: Buffer[] = [];
    for (const [name, file] of [...node.files].sort(([a], [b]) => a.localeCompare(b))) entries.push(Buffer.concat([Buffer.from(`${file.mode} ${name}\0`), Buffer.from(file.oid, "hex")]));
    for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) entries.push(Buffer.concat([Buffer.from(`40000 ${name}\0`), Buffer.from(await materialize(child), "hex")]));
    return repository.objects.write({ kind: "tree", body: Buffer.concat(entries) });
  };
  return materialize(root);
}

export class FactorySourceCandidates {
  private readonly ready: Promise<void>;
  constructor(private readonly db: ManagedDatabase, private readonly reg: SourceReleaseRegistration, private readonly active: () => string) {
    if (!reg.candidateRepository || !reg.candidatePaths?.length) throw new Error("candidate-source-unregistered");
    this.db.exec("CREATE TABLE IF NOT EXISTS release_source_workspaces(id TEXT PRIMARY KEY, owner TEXT NOT NULL, base TEXT NOT NULL, revision TEXT, request TEXT)");
    if (!existsSync(reg.candidateRepository)) mkdirSync(reg.candidateRepository, { mode: 0o750 });
    this.ready = existsSync(join(reg.candidateRepository, "HEAD")) ? Promise.resolve() : GitRepository.init(reg.candidateRepository).then(() => undefined);
  }

  private async repository() { await this.ready; return new GitRepository(this.reg.candidateRepository!); }

  private sourceRepository() {
    const root = existsSync(join(this.reg.repository, ".git")) ? join(this.reg.repository, ".git") : this.reg.repository;
    return new GitRepository(root);
  }

  async begin(owner: string, id: string, base: string) {
    if (!identifier.test(owner) || !identifier.test(id) || !revisionPattern.test(base)) throw new Error("candidate-workspace-invalid");
    if (base !== this.active()) throw new Error("candidate-base-changed");
    const repository = await this.repository();
    if (!await repository.objects.has(base)) await repository.importPack(await this.sourceRepository().exportPack([base]));
    const ref = `refs/workspaces/${id}`;
    const pinned = await repository.refs.read(ref);
    if (pinned && pinned !== base) throw new Error("candidate-workspace-conflict");
    if (!pinned) await repository.refs.update(ref, base, null);
    return this.db.transaction(() => {
      if (base !== this.active()) throw new Error("candidate-base-changed");
      const prior = this.db.query<Workspace>("SELECT * FROM release_source_workspaces WHERE id=?").get(id);
      if (prior && (prior.owner !== owner || prior.base !== base)) throw new Error("candidate-workspace-conflict");
      if (!prior) this.db.query("INSERT INTO release_source_workspaces(id,owner,base) VALUES(?,?,?)").run(id, owner, base);
      return { id, base, revision: prior?.revision ?? null, paths: this.reg.candidatePaths };
    }).immediate();
  }

  private workspace(owner: string, id: string) {
    if (!identifier.test(owner) || !identifier.test(id)) throw new Error("candidate-workspace-invalid");
    const workspace = this.db.query<Workspace>("SELECT * FROM release_source_workspaces WHERE id=? AND owner=?").get(id, owner);
    if (!workspace) throw new Error("candidate-workspace-missing");
    return workspace;
  }

  private path(path: string) {
    if (!candidatePath(path) || !this.reg.candidatePaths!.some(prefix => path === prefix || path.startsWith(prefix + "/"))) throw new Error("candidate-path-forbidden");
    return path;
  }

  private async file(repository: GitRepository, ref: string, path: string) {
    const entry = (await repository.files(ref, [path])).get(path);
    if (!entry) return;
    if ((entry.mode !== "100644" && entry.mode !== "100755") || !entry.data || entry.data.byteLength > 128 * 1024) throw new Error("candidate-path-forbidden");
    if (entry.data.includes(0)) throw new Error("candidate-file-not-text");
    return { mode: entry.mode, digest: digestBytes(entry.data), content: new TextDecoder("utf-8", { fatal: true }).decode(entry.data) };
  }

  async read(owner: string, id: string, path: string) {
    const workspace = this.workspace(owner, id);
    const safe = this.path(path);
    const file = await this.file(await this.repository(), workspace.revision ?? workspace.base, safe);
    return { path: safe, digest: file?.digest ?? null, content: file?.content ?? null };
  }

  async commit(owner: string, id: string, base: string, message: string, edits: CandidateFileEdit[]) {
    const workspace = this.workspace(owner, id);
    if (!revisionPattern.test(base) || base !== workspace.base || !message.trim() || message.length > 300 || !Array.isArray(edits) || !edits.length || edits.length > 16) throw new Error("candidate-edit-invalid");
    const seen = new Set<string>();
    for (const edit of edits) {
      if (!edit || Object.keys(edit).length !== 3 || typeof edit.path !== "string" || edit.expected !== null && (typeof edit.expected !== "string" || !digestPattern.test(edit.expected)) || edit.content !== null && (typeof edit.content !== "string" || edit.content.includes("\0") || encoder.encode(edit.content).length > 128 * 1024)) throw new Error("candidate-edit-invalid");
      this.path(edit.path);
      if (seen.has(edit.path.toLowerCase())) throw new Error("candidate-edit-conflict");
      seen.add(edit.path.toLowerCase());
    }
    const request = digestBytes(encoder.encode(JSON.stringify({ message, edits })));
    const repository = await this.repository();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.workspace(owner, id);
      if (current.revision) {
        if (current.request !== request) throw new Error("candidate-workspace-committed");
        this.db.exec("COMMIT");
        return { id, base, revision: current.revision };
      }
      if (this.active() !== base) throw new Error("candidate-base-changed");
      const original = await repository.files(base);
      const files = new Map<string, { mode: string; data: Uint8Array }>();
      for (const [path, entry] of original) if (entry.data) files.set(path, { mode: entry.mode, data: entry.data });
      for (const edit of edits) {
        const old = await this.file(repository, base, edit.path);
        if ((old?.digest ?? null) !== edit.expected) throw new Error("candidate-file-changed");
        if (edit.content === null) files.delete(edit.path);
        else files.set(edit.path, { mode: old?.mode ?? "100644", data: encoder.encode(edit.content) });
      }
      const tree = await writeTree(repository, files);
      const revision = await repository.commit({ tree, parents: [base], author: "MAO host maintenance <maintenance@factory.invalid> 946684800 +0000", message: `${message.trim()}\n\nMAO candidate request ${request}` });
      await repository.refs.update(`refs/candidates/${id}`, revision, null);
      this.db.query("UPDATE release_source_workspaces SET revision=?,request=? WHERE id=?").run(revision, request, id);
      this.db.exec("COMMIT");
      return { id, base, revision };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve the original candidate error */ }
      throw error;
    }
  }
}
