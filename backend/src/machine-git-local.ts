import { existsSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SystemClock, randomUuid } from "./legacy/foundation";
import { machineFailure } from "./machine-development-types";
import { directoryPatch, StoredTreeFile, type TreeContent } from "./resource-tree";
import { writeArchiveStream } from "./business-archive-files";
import { gitBundle, invalidGit, publishedPrefix, readGitBundle, validRef, type GitObject, type GitObjects } from "./machine-git-pack";
import { GitCoreError, isObjectId, isValidRefName, SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat, type RefChange } from "./git-core/types";
import { GitRepository, GitRefStore } from "./git-core/repository";
import { parseCommitBody, parseTreeBody } from "./git-core/object-store";

type TreeEntry = { kind: "tree" | "blob"; id: string; mode: string };

/** Machine history uses ordinary Git objects. Its deployable trees and ref
 * namespaces remain narrower than the general-purpose repository API. */
export class LocalMachineGit {
  private repository: GitRepository;
  constructor(private readonly root: string, private readonly requestedFormat?: GitObjectFormat) {
    this.repository = new GitRepository(root, requestedFormat ?? (root ? undefined : SHA1_FORMAT));
  }

  format() { return this.repository.format(); }

  protected acceptsRef(ref: string) { return isValidRefName(ref) && validRef(ref, this.format()); }
  protected acceptsOid(id: unknown): id is string { return isObjectId(id, this.format()); }

  private refStore() {
    return new GitRefStore(this.root, ref => this.acceptsRef(ref), this.format());
  }

  private commitData(body: Buffer) {
    let parsed;
    try { parsed = parseCommitBody(body, this.format()); } catch { return invalidGit(); }
    const author = /^(.+) <[^>]*> (\d+) [+-]\d{4}$/.exec(parsed.author);
    if (!author) return invalidGit();
    const date = new Date(Number(author[2]) * 1000);
    if (!Number.isFinite(date.getTime())) return invalidGit();
    return { tree: parsed.tree, parents: parsed.parents, author: author[1], date: date.toISOString(),
      message: parsed.message.toString("utf8").split("\n")[0] };
  }

  private treeEntries(body: Buffer) {
    const entries = new Map<string, TreeEntry>();
    try {
      for (const { name, kind, mode, oid } of parseTreeBody(body, this.format())) {
        if ((kind !== "blob" && kind !== "tree") || name.toLowerCase() === ".git") return invalidGit();
        entries.set(name, { kind, id: oid, mode });
      }
    } catch { return invalidGit(); }
    return entries;
  }

  async init(bundle?: Uint8Array) {
    const parsed = bundle ? readGitBundle(bundle, undefined, this.requestedFormat) : undefined;
    if (parsed) this.repository = new GitRepository(this.root, parsed.format.hashAlgorithm === "sha256" ? SHA256_FORMAT : SHA1_FORMAT);
    const validated = parsed && await this.reachable(parsed.refs, parsed.objects);
    for (const dir of ["objects", "refs/heads"]) await mkdir(join(this.root, dir), { recursive: true });
    const config = this.format().name === "sha256"
      ? "[core]\n\tbare = true\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = sha256\n"
      : "[core]\n\tbare = true\n\trepositoryformatversion = 0\n";
    await writeFile(join(this.root, "config"), config, { encoding: "utf8", mode: 0o600 });
    await this.refStore().setHead({ kind: "unborn", ref: "refs/heads/main" });
    if (parsed && validated) {
      for (const obj of validated.values()) await this.write(obj);
      const changes = Array.from(parsed.refs, ([ref, next]) => ({ ref, next, expected: null }));
      if (!await this.transact(changes)) invalidGit();
    }
  }

  async refs() {
    try { return await this.refStore().list(); }
    catch (error) { if (error instanceof GitCoreError) return invalidGit(); throw error; }
  }

  async transact(changes: readonly RefChange[]): Promise<boolean> {
    for (const { ref, next, expected } of changes) {
      if (!this.acceptsRef(ref) || next !== null && !this.acceptsOid(next) || expected !== null && !this.acceptsOid(expected)) invalidGit();
    }
    try { await this.refStore().transact(changes); return true; }
    catch (error) {
      if (error instanceof GitCoreError) {
        if (error.code === "GIT_REF_MOVED" || error.code === "GIT_REF_LOCKED") return false;
        return invalidGit();
      }
      throw error;
    }
  }

  async update(ref: string, id: string, expected: string | null) {
    return this.transact([{ ref, next: id, expected }]);
  }

  async write(object: GitObject): Promise<string> {
    if (object.kind === "tag") return invalidGit();
    return this.repository.objects.write(object);
  }

  async object(id: string, kind: GitObject["kind"]): Promise<Buffer> {
    if (kind === "tag" || !this.acceptsOid(id)) return invalidGit();
    try { return (await this.repository.objects.read(id, kind)).body; }
    catch (error) { if (error instanceof GitCoreError) return invalidGit(); throw error; }
  }

  async stageLooseFile(source:string,file:StoredTreeFile) {
    if (!this.acceptsOid(file.gitOid)) invalidGit();
    const path=join(this.root,"objects",file.gitOid.slice(0,2),file.gitOid.slice(2));
    if(existsSync(path))return;
    const tmp=path+"."+randomUuid();
    try {
      const raw=Bun.file(source).stream().pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>,BufferSource>({
        start(controller){controller.enqueue(Buffer.from("blob "+file.size+"\0"));}
      }));
      await writeArchiveStream(tmp,raw.pipeThrough(new CompressionStream("deflate")));
      await chmod(tmp,0o600);
      await rename(tmp,path);
    } finally {await rm(tmp,{force:true});}
  }

  async commit(files: ReadonlyMap<string,TreeContent|null>, parent:string | readonly string[] | null, message:string, actor:string, modes?:ReadonlyMap<string,boolean>) {
    const parents = typeof parent === "string" ? [parent] : parent ?? [];
    if (new Set(parents).size !== parents.length) invalidGit();
    let baseTree: string | undefined;
    for (const id of parents) {
      const item = this.commitData(await this.object(id, "commit"));
      baseTree ??= item.tree;
    }
    const root=directoryPatch(files,modes);
    const writeTree = async (tree:typeof root, previous?:string):Promise<string|undefined> => {
      const entries = previous ? this.treeEntries(await this.object(previous,"tree")) : new Map<string,TreeEntry>();
      for (const [name,{file,children,executable}] of tree) {
        if(file===null) {
          if(entries.get(name)?.kind!=="blob")invalidGit();
          entries.delete(name);
        }
        if (children) {
          const prior=entries.get(name);
          if (prior && prior.kind !== "tree") invalidGit();
          const id = await writeTree(children,prior?.id);
          if (id) entries.set(name,{ kind:"tree",id,mode:"40000" });
          else entries.delete(name);
        }
        if(file) {
          const prior=entries.get(name);
          if (prior?.kind === "tree") invalidGit();
          const id = file instanceof StoredTreeFile ? file.gitOid : await this.write({kind:"blob",body:Buffer.from(file)});
          if (!this.acceptsOid(id)) invalidGit();
          const mode=executable===undefined ? prior?.mode??"100644" : executable?"100755":"100644";
          entries.set(name,{kind:"blob",id,mode});
        }
      }
      if (!entries.size) return;
      const sorted = [...entries].map(([name,entry])=>({name,entry,key:Buffer.from(name+(entry.kind === "tree" ? "/" : ""))}))
        .sort((a,b)=>a.key.compare(b.key));
      const chunks:Buffer[] = [];
      for (const {name,entry} of sorted) {
        chunks.push(Buffer.from(entry.mode+" "+name+"\0"),Buffer.from(entry.id,"hex"));
      }
      return this.write({kind:"tree",body:Buffer.concat(chunks)});
    };
    const tree = await writeTree(root, baseTree);
    if (!tree) invalidGit();
    const stamp = Math.floor(new SystemClock().now().getTime()/1000);
    const author = actor.replace(/[<>\r\n\0]/g,"") + " <machine@factory.invalid> " + stamp + " +0000";
    const body = ["tree "+tree,...parents.map(id => "parent " + id),"author "+author,"committer "+author,"",message,""].join("\n");
    if (Buffer.byteLength(body) > 8 * 1024 * 1024) invalidGit();
    return this.write({kind:"commit",body:Buffer.from(body)});
  }

  async files(commit:string, paths?: readonly string[], modes?:Map<string,boolean>) {
    const files = new Map<string,Uint8Array>();
    const visit = async (tree:string, prefix:string, depth:number) => {
      if (depth > 64) invalidGit();
      for (const [name,{kind,id,mode}] of this.treeEntries(await this.object(tree,"tree"))) {
        const path = prefix + name;
        if (paths && !paths.some(p => p === path || path.startsWith(p + "/") || (kind === "tree" && p.startsWith(path + "/")))) continue;
        if (kind === "tree") await visit(id,prefix+name+"/",depth+1);
        else {
          files.set(path,await this.object(id,"blob"));
          modes?.set(path,mode==="100755");
        }
      }
    };
    await visit(this.commitData(await this.object(commit,"commit")).tree,"",0);
    return files;
  }

  async hasAncestor(ancestor:string, head:string) {
    const pending=[head], seen=new Set<string>();
    while(pending.length) {
      const id=pending.pop()!;
      if(id===ancestor)return true;
      if(seen.has(id))continue;
      seen.add(id);
      pending.push(...this.commitData(await this.object(id,"commit")).parents);
    }
    return false;
  }

  protected parents(body:Buffer) {return this.commitData(body).parents;}

  async history(head:string,limit:number) {
    const queue = [head], seen = new Set<string>();
    const rows = [];
    while (queue.length && rows.length < limit) {
      const commit = queue.shift()!;
      if (seen.has(commit)) continue;
      seen.add(commit);
      const {parents,author,date,message} = this.commitData(await this.object(commit,"commit"));
      rows.push({commit,parents,author,date,message});
      queue.push(...parents);
    }
    return rows;
  }

  async changes(before:string|undefined,after:string) {
    const changed=new Map<string,{left?:TreeEntry;right?:TreeEntry}>();
    const entries=async(id?:string)=>id?this.treeEntries(await this.object(id,"tree")):new Map<string,TreeEntry>();
    const visit=async(a:string|undefined,b:string|undefined,prefix:string,depth:number)=>{
      if(a===b)return;
      if(depth>64)invalidGit();
      const prior=await entries(a),next=await entries(b);
      for(const name of new Set([...prior.keys(),...next.keys()])) {
        const l=prior.get(name),r=next.get(name);
        if(l?.id===r?.id&&l?.mode===r?.mode)continue;
        const path=prefix+name;
        const left=l?.kind==="blob"?l:undefined,right=r?.kind==="blob"?r:undefined;
        if(left||right)changed.set(path,{left,right});
        if(l?.kind==="tree"||r?.kind==="tree")await visit(l?.kind==="tree"?l.id:undefined,r?.kind==="tree"?r.id:undefined,path+"/",depth+1);
      }
    };
    const tree=async(id:string)=>this.commitData(await this.object(id,"commit")).tree;
    await visit(before?await tree(before):undefined,await tree(after),"",0);
    const paths=[...changed.keys()].sort();
    const lines=async(entry?:TreeEntry)=>entry?(await this.object(entry.id,"blob")).toString("utf8").split("\n"):[];
    return {paths,diff:async()=>{
      const patches:string[]=[];
      for(const path of paths) {
        const {left,right}=changed.get(path)!;
        const patch=left&&right&&left.mode!==right.mode?["old mode "+left.mode,"new mode "+right.mode]:[];
        if(left?.id!==right?.id) {
          const a=await lines(left),b=await lines(right);
          patch.push("--- "+(left?"a/"+path:"/dev/null"),"+++ "+(right?"b/"+path:"/dev/null"),"@@ -1,"+a.length+" +1,"+b.length+" @@");
          for(const line of a)patch.push("-"+line);
          for(const line of b)patch.push("+"+line);
        } else patch.unshift("diff --git a/"+path+" b/"+path);
        patches.push(patch.join("\n"));
      }
      return patches.join("\n");
    }};
  }

  async reachable(refs:Map<string,string>, source?:GitObjects) {
    const pending:Array<{id:string;kind:GitObject["kind"]}> = [...refs.values()].map(id=>({id,kind:"commit"}));
    const objects:GitObjects = new Map();
    while (pending.length) {
      const {id,kind} = pending.pop()!;
      if (objects.get(id)?.kind === kind) continue;
      if (source && source.get(id)?.kind !== kind) invalidGit();
      const body = source ? source.get(id)!.body : await this.object(id,kind);
      objects.set(id,{kind,body});
      if (kind === "commit") {
        const {tree,parents} = this.commitData(body);
        pending.push({id:tree,kind:"tree"});
        for (const parent of parents) pending.push({id:parent,kind:"commit"});
      } else if (kind === "tree") {
        for (const entry of this.treeEntries(body).values()) pending.push(entry);
      }
    }
    return objects;
  }

  async bundle(secrets:readonly string[],published?:readonly string[]) {
    const refs = await this.refs();
    if(published) {
      // Never seed a portable pack with all objects, or filter refs after packing.
      // Preserve release tips from earlier imports, including detached releases.
      for(const [ref,id] of refs) {
        if(ref!=="refs/heads/main"&&ref!==publishedPrefix+id)refs.delete(ref);
      }
      for(const id of published){
        if(!this.acceptsOid(id))invalidGit();
        refs.set(publishedPrefix+id,id);
      }
    }
    if (!refs.size) return;
    for (const ref of refs.keys()) {
      if (ref.startsWith("refs/heads/") && secrets.some(value=>value && ref.slice("refs/heads/".length).includes(value))) {
        machineFailure("MACHINE_GIT_SECRET","Machine Git 分支名称包含已登记的密钥，无法导出");
      }
    }
    const objects = await this.reachable(refs);
    for (const {body} of objects.values()) {
      if (secrets.some(value=>value && body.includes(value))) machineFailure("MACHINE_GIT_SECRET","Machine Git 历史包含已登记的密钥，无法导出");
    }
    return gitBundle(refs,objects,this.format());
  }
}
