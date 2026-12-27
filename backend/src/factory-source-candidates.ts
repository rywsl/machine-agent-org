import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { digestBytes } from "./legacy/foundation";
import { revisionPattern } from "./factory-releases";
import type { SourceReleaseRegistration } from "./factory-release-builder";
import type { ManagedDatabase } from "./sqlite";
import { GitRepository } from "./git-core/repository";
import { isObjectId, isReservedGitPathPart, isValidRefName } from "./git-core/types";
import { restrictedPath, secretContent } from "./git-content-policy";

const pathPattern = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,220}$/;
const forbidden = /^(?:deploy\/|prompts\/|evals\/|tools\/|spec\/mrl\/constitution\/|\.github\/|package\.json$|bun\.lock$|frontend\/package\.json$|backend\/src\/(?:prompt-[a-z-]+|factory-(?:source-candidates|maintenance|release-builder|releases)|constitution-(?:authority|governance)|cli|management-capabilities|foreman-mailbox)\.ts$)/i;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,126}$/;
const encoder = new TextEncoder();
const digestPattern = /^sha256:[a-f0-9]{64}$/;

export type CandidateFileEdit = { path: string; expected: string | null; content: string | null };
type Workspace = { id: string; owner: string; base: string; revision: string | null; request: string | null };

export function candidatePath(path: string) {
  const parts = path.split("/");
  return pathPattern.test(path) && parts.length <= 64 && !forbidden.test(path)
    && !parts.some(part => !part || part.endsWith(".") || restrictedPath.test(part) || isReservedGitPathPart(part));
}

type TreePatch = { edit?: CandidateFileEdit; children: Map<string, TreePatch> };

/** Only rebuild edited ancestors. Unrelated modes, submodules and subtrees retain their object IDs. */
async function writeTree(repository: GitRepository, base: string, edits: CandidateFileEdit[]): Promise<string> {
  const root: TreePatch = { children: new Map() };
  for (const edit of edits) {
    let node = root;
    for (const name of edit.path.split("/")) {
      if (node.edit) throw new Error("candidate-edit-conflict");
      let next = node.children.get(name);
      if (!next) { next = { children: new Map() }; node.children.set(name, next); }
      node = next;
    }
    if (node.children.size || node.edit) throw new Error("candidate-edit-conflict");
    node.edit = edit;
  }
  const materialize = async (node: TreePatch, prior?: string): Promise<string | undefined> => {
    const entries = new Map<string, { mode: string; oid: string }>();
    for (const entry of prior ? await repository.readTree(prior) : []) entries.set(entry.name, entry);
    for (const [name, child] of node.children) {
      if ([...entries.keys()].some(key => key !== name && key.toLowerCase() === name.toLowerCase())) throw new Error("candidate-edit-conflict");
      const old = entries.get(name);
      if (child.edit) {
        if (old && old.mode !== "100644" && old.mode !== "100755") throw new Error("candidate-path-forbidden");
        if (child.edit.content === null) entries.delete(name);
        else {
          const oid = await repository.objects.write({ kind: "blob", body: Buffer.from(child.edit.content) });
          entries.set(name, { mode: old?.mode ?? "100644", oid });
        }
      } else {
        if (old && old.mode !== "40000") throw new Error("candidate-edit-conflict");
        const oid = await materialize(child, old?.oid);
        if (oid) entries.set(name, { mode: "40000", oid });
        else entries.delete(name);
      }
    }
    if (node !== root && !entries.size) return;
    const sorted = [...entries].map(([name, entry]) => ({ name, entry, key: Buffer.from(name + (entry.mode === "40000" ? "/" : "")) }))
      .sort((a, b) => a.key.compare(b.key));
    const body = Buffer.concat(sorted.flatMap(({ name, entry }) => [Buffer.from(`${entry.mode} ${name}\0`), Buffer.from(entry.oid, "hex")]));
    return repository.objects.write({ kind: "tree", body });
  };
  return (await materialize(root, (await repository.readCommit(base)).tree))!;
}

export class FactorySourceCandidates {
  private readonly ready: Promise<void>;
  constructor(private readonly db: ManagedDatabase, private readonly reg: SourceReleaseRegistration, private readonly active: () => string) {
    if (!reg.candidateRepository || !reg.candidatePaths?.length) throw new Error("candidate-source-unregistered");
    this.db.exec("CREATE TABLE IF NOT EXISTS release_source_workspaces(id TEXT PRIMARY KEY, owner TEXT NOT NULL, base TEXT NOT NULL, revision TEXT, request TEXT)");
    if (!existsSync(reg.candidateRepository)) mkdirSync(reg.candidateRepository, { mode: 0o750 });
    this.ready = existsSync(join(reg.candidateRepository, "HEAD")) ? Promise.resolve()
      : GitRepository.init(reg.candidateRepository, this.sourceRepository().format()).then(() => undefined);
  }

  private async repository() { await this.ready; return new GitRepository(this.reg.candidateRepository!); }

  private sourceRepository() {
    const root = existsSync(join(this.reg.repository, ".git")) ? join(this.reg.repository, ".git") : this.reg.repository;
    return new GitRepository(root);
  }

  async begin(owner: string, id: string, base: string) {
    if (!identifier.test(owner) || !identifier.test(id) || !isValidRefName(`refs/workspaces/${id}`) || !revisionPattern.test(base)) throw new Error("candidate-workspace-invalid");
    if (base !== this.active()) throw new Error("candidate-base-changed");
    const repository = await this.repository();
    const source = this.sourceRepository();
    if (repository.format().name !== source.format().name || !isObjectId(base, repository.format())) throw new Error("candidate-object-format-mismatch");
    if (!await repository.objects.has(base)) await repository.importPack(await source.exportPack([base]));
    await repository.objects.read(base, "commit");
    await repository.objects.reachable([base]);
    const ref = `refs/workspaces/${id}`;
    const pinned = await repository.refs.readDirect(ref);
    if (pinned && pinned !== base) throw new Error("candidate-workspace-conflict");
    if (!pinned) await repository.refs.update(ref, base, null);
    try {
      return this.db.transaction(() => {
        if (base !== this.active()) throw new Error("candidate-base-changed");
        const prior = this.db.query<Workspace>("SELECT * FROM release_source_workspaces WHERE id=?").get(id);
        if (prior && (prior.owner !== owner || prior.base !== base)) throw new Error("candidate-workspace-conflict");
        if (!prior) this.db.query("INSERT INTO release_source_workspaces(id,owner,base) VALUES(?,?,?)").run(id, owner, base);
        return { id, base, revision: prior?.revision ?? null, paths: this.reg.candidatePaths };
      }).immediate();
    } catch (error) {
      if (!pinned && !this.db.query("SELECT 1 FROM release_source_workspaces WHERE id=?").get(id)) await repository.refs.delete(ref, base);
      throw error;
    }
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
    const content = new TextDecoder("utf-8", { fatal: true }).decode(entry.data);
    if (secretContent.test(content)) throw new Error("candidate-content-forbidden");
    return { digest: digestBytes(entry.data), content };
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
    if (secretContent.test(message)) throw new Error("candidate-content-forbidden");
    const seen = new Set<string>();
    for (const edit of edits) {
      if (!edit || Object.keys(edit).length !== 3 || typeof edit.path !== "string" || edit.expected !== null && (typeof edit.expected !== "string" || !digestPattern.test(edit.expected)) || edit.content !== null && (typeof edit.content !== "string" || edit.content.includes("\0") || encoder.encode(edit.content).length > 128 * 1024)) throw new Error("candidate-edit-invalid");
      this.path(edit.path);
      if (edit.content !== null && secretContent.test(edit.content)) throw new Error("candidate-content-forbidden");
      if (seen.has(edit.path.toLowerCase())) throw new Error("candidate-edit-conflict");
      seen.add(edit.path.toLowerCase());
    }
    const request = digestBytes(encoder.encode(JSON.stringify({ message, edits })));
    const repository = await this.repository();
    const ref = `refs/candidates/${id}`;
    if (workspace.revision) {
      if (workspace.request !== request) throw new Error("candidate-workspace-committed");
      if (await repository.refs.readDirect(ref) !== workspace.revision) throw new Error("candidate-workspace-conflict");
      return { id, base, revision: workspace.revision };
    }
    if (this.active() !== base) throw new Error("candidate-base-changed");
    for (const edit of edits) {
      const old = await this.file(repository, base, edit.path);
      if ((old?.digest ?? null) !== edit.expected || !old && edit.content === null) throw new Error("candidate-file-changed");
    }
    const tree = await writeTree(repository, base, edits);
    const revision = await repository.commit({ tree, parents: [base], author: "MAO host maintenance <maintenance@factory.invalid> 946684800 +0000", message: `${message.trim()}\n\nMAO candidate request ${request}` });
    // A crash can leave the exact deterministic commit pinned before its SQL receipt.
    // Never overwrite a different writer's ref or hold the shared database across an await.
    const pinned = await repository.refs.readDirect(ref);
    if (pinned && pinned !== revision) throw new Error("candidate-workspace-conflict");
    if (!pinned) await repository.refs.update(ref, revision, null);
    try {
      return this.db.transaction(() => {
        const current = this.workspace(owner, id);
        if (current.revision === revision && current.request === request) return { id, base, revision };
        if (current.revision || current.base !== base) throw new Error("candidate-workspace-conflict");
        if (this.active() !== base) throw new Error("candidate-base-changed");
        const result = this.db.query("UPDATE release_source_workspaces SET revision=?,request=? WHERE id=? AND owner=? AND base=? AND revision IS NULL")
          .run(revision, request, id, owner, base);
        if (result.changes !== 1) throw new Error("candidate-workspace-conflict");
        return { id, base, revision };
      }).immediate();
    } catch (error) {
      if (!pinned) await repository.refs.delete(ref, revision);
      throw error;
    }
  }
}
