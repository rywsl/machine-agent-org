import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateFileNames } from "./authored-project-source";
import { gitlinkBytes, patchResourceTree, writeResourceTree } from "./resource-tree";
import { canonicalJson, digestBytes } from "./legacy/foundation";
import { rejectManagement } from "./management-command";
import type { BlobProvider } from "./providers";
import { GitRepository } from "./git-core/repository";
import { parseTreeBody } from "./git-core/object-store";
import { restrictedPath, secretContent } from "./git-content-policy";
import { isObjectId, SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat, type GitObjectFormatName } from "./git-core/types";
import { GitSmartServer } from "./git-smart-server";

const maxBytes = 128 * 1024 * 1024;
export const gitOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const repositoryOid = (repository: GitRepository, value: string) => isObjectId(value, repository.format());
export function projectionFormat(ids: Iterable<string>, declared?: GitObjectFormatName): GitObjectFormat | undefined {
  if (declared !== undefined && declared !== "sha1" && declared !== "sha256") rejectManagement("GIT_OBJECT_FORMAT_UNSUPPORTED");
  let format = declared === "sha256" ? SHA256_FORMAT : declared === "sha1" ? SHA1_FORMAT : undefined;
  for (const id of ids) {
    if (typeof id !== "string" || !gitOid.test(id) || /^0+$/.test(id)) rejectManagement("GIT_REF_INVALID");
    const next = id.length === 64 ? SHA256_FORMAT : SHA1_FORMAT;
    if (format && format.name !== next.name) rejectManagement("GIT_OBJECT_FORMAT_UNSUPPORTED");
    format = next;
  }
  return format;
}
export const branchName = (value:unknown) => {
  if (typeof value !== "string" || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(value)
    || value.split("/").some(part=>!part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock") || part.includes(".."))) {
    rejectManagement("GIT_REF_INVALID");
  }
  return "refs/heads/" + value;
};

export type Projection = {bundleRef:string|null; refs:Record<string,string>; objectFormat?:GitObjectFormatName};
const headRef=(refs:Record<string,string>)=>refs["refs/heads/main"]?"refs/heads/main":
  Object.keys(refs).filter(ref=>ref.startsWith("refs/heads/")).sort()[0];

export async function limitedBytes(stream:ReadableStream<Uint8Array>|null, limit=maxBytes):Promise<Buffer> {
  if (!stream) return Buffer.alloc(0);
  const reader=stream.getReader();
  const chunks:Uint8Array[]=[];
  let total=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) break;
      total+=value.byteLength;
      if (total>limit) { await reader.cancel(); rejectManagement("GIT_SIZE_LIMIT"); }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { reader.releaseLock(); }
}

const forbidden=()=>rejectManagement("GIT_SECRET_FORBIDDEN");

/** A fresh bare repository for one authorized SQL snapshot. Never shared across repositories or requests. */
export class GitProjection {
  private constructor(private readonly dir:string, private readonly blob:BlobProvider, readonly base:Projection,
    private current:GitRepository, private formatLocked:boolean) {}

  get repository():GitRepository { return this.current; }

  static async with<T>(blob:BlobProvider, base:Projection, use:(git:GitProjection)=>Promise<T>) {
    const dir=await mkdtemp(join(tmpdir(),"mao-gateway-"));
    try {
      const format=projectionFormat(Object.values(base.refs),base.objectFormat);
      const repository=await GitRepository.init(dir, format ?? SHA1_FORMAT);
      const git=new GitProjection(dir,blob,{refs:base.refs,bundleRef:base.bundleRef,objectFormat:format?.name},
        repository,!!format || !!base.bundleRef);
      if (base.bundleRef) {
        const bundle=await blob.get(base.bundleRef.slice(6));
        if ("cas://"+digestBytes(bundle)!==base.bundleRef) rejectManagement("GIT_OBJECT_MISSING");
        const imported=await repository.importBundle(bundle);
        imported.refs.delete("HEAD");
        if(imported.refs.size!==Object.keys(base.refs).length)rejectManagement("GIT_REF_INVALID");
        const changes=Object.entries(base.refs).map(([key,id])=>{
          if (!/^(?:refs\/heads|refs\/tags|refs\/remotes\/origin)\/[a-zA-Z0-9_./-]+$/.test(key) || !repositoryOid(repository,id)) rejectManagement("GIT_REF_INVALID");
          if(imported.refs.get(key)!==id)rejectManagement("GIT_REF_INVALID");
          return {ref:key,next:id,expected:null};
        });
        await repository.refs.transact(changes);
        const head=headRef(base.refs);
        if (head) await repository.refs.setHead({ kind: "symbolic", ref: head });
      } else if (Object.keys(base.refs).length) rejectManagement("GIT_OBJECT_MISSING");
      return await use(git);
    } finally { await rm(dir,{recursive:true,force:true,maxRetries:4}); }
  }

  async service(service:"git-receive-pack"|"git-upload-pack", advertise:boolean, input?:Uint8Array, protocol:0|1|2=0) {
    return new GitSmartServer(this.repository).service(service,advertise,input,protocol);
  }

  async snapshot(mode:"push"|"fetch"|"export"):Promise<Projection> {
    const refs:Record<string,string>={};
    for (const [ref,id] of await this.repository.refs.list()) {
      const name=/^refs\/(heads|tags|remotes\/origin)\/(.+)$/.exec(ref);
      if(!name || !repositoryOid(this.repository,id))rejectManagement("GIT_REF_INVALID");
      branchName(name[2]);
      const before=this.base.refs[ref];
      if (before!==id) {
        if ((mode==="fetch")!==(name[1]==="remotes/origin") || before && name[1]==="tags") rejectManagement("GIT_REF_PROTECTED");
        if (before && !await this.repository.isAncestor(before,id)) rejectManagement("GIT_REF_MOVED");
      }
      refs[ref]=id;
    }
    for (const ref of Object.keys(this.base.refs)) {
      if (refs[ref]) continue;
      if (!ref.startsWith("refs/heads/") || ref === "refs/heads/main") rejectManagement("GIT_REF_PROTECTED");
    }
    if(canonicalJson(refs)===canonicalJson(this.base.refs))return this.base;
    if(!Object.keys(refs).length)return {bundleRef:null,refs,objectFormat:this.repository.format().name};
    await this.validateHistory();
    const bundled=new Map(Object.entries(refs));
    const head=headRef(refs);
    if(head)bundled.set("HEAD",refs[head]);
    const bytes=await this.repository.createBundle({refs:bundled});
    if (bytes.byteLength>maxBytes)rejectManagement("GIT_SIZE_LIMIT");
    const digest=digestBytes(bytes);
    if(await this.blob.put(bytes,digest)!==digest)rejectManagement("GIT_OBJECT_MISSING");
    return {bundleRef:"cas://"+digest,refs,objectFormat:this.repository.format().name};
  }

  async validateHistory() {
    const objects=await this.repository.objects.reachable([...((await this.repository.refs.list()).values())]);
    for (const object of objects.values()) {
      if (object.kind === "tree") {
        for (const entry of parseTreeBody(object.body, this.repository.format())) if (restrictedPath.test(entry.name)) forbidden();
      } else if (object.kind === "blob" && secretContent.test(object.body.toString("utf8"))) forbidden();
    }
  }

  /** Retain the original order of every merge parent. */
  async ancestry(id:string) {
    if(!repositoryOid(this.repository,id))rejectManagement("GIT_REF_INVALID");
    return (await this.repository.ancestry(id)).map(item=>({oid:item.id,tree:item.tree,parents:item.parents}));
  }

  /** Merge content is a diff against parent zero. All parents are independently retained as history. */
  async importTree(id:string,parent?:{oid:string;treeDigest:string}) {
    if(!repositoryOid(this.repository,id)||parent&&!repositoryOid(this.repository,parent.oid))rejectManagement("GIT_REF_INVALID");
    const modes=new Map<string,boolean>(),changes=new Map<string,Uint8Array|null>(),gitlinks=new Map<string,string>();
    const changeset=await this.repository.diffTree(parent?.oid??null,id);
    for (const change of changeset) {
      const path=change.path;
      validateFileNames([path]);
      if(path.split("/").some(part=>restrictedPath.test(part)))forbidden();
      if(change.status === "deleted") {
        changes.set(path,null);
        continue;
      }
      const entry=change.after;
      if (!entry || !repositoryOid(this.repository,entry.oid)) rejectManagement("GIT_OBJECT_INVALID");
      if (entry.kind === "gitlink") {
        gitlinks.set(path,entry.oid);
        changes.set(path,gitlinkBytes(entry.oid));
        continue;
      }
      if (entry.kind !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) rejectManagement("GIT_RESOURCE_MODE_UNSUPPORTED");
      const data=entry.data;
      if (!data) rejectManagement("GIT_OBJECT_INVALID");
      if(secretContent.test(Buffer.from(data).toString("utf8")))forbidden();
      modes.set(path,entry.mode === "100755");
      changes.set(path,Buffer.from(data));
    }
    if(parent)return patchResourceTree(this.blob,parent.treeDigest,changes,modes,gitlinks);
    return writeResourceTree(this.blob,new Map([...changes].flatMap(([key,value])=>value?[[key,value] as const]:[])),modes,gitlinks);
  }

  /** Transfer only the ancestry explicitly selected for this resource. No source refs are copied. */
  async copyHistory(source:GitProjection,oids:string[]) {
    await this.importRepository(source.repository,oids);
  }

  /** The first fetch can select the object format of an uninitialized gateway.
   * A published repository, explicit format or earlier import fixes it. */
  private async selectFormat(format:GitObjectFormat) {
    if (this.repository.format().name!==format.name) {
      if(this.formatLocked || (await this.repository.refs.list()).size) rejectManagement("GIT_OBJECT_FORMAT_UNSUPPORTED");
      this.current=await GitRepository.init(join(this.dir,"incoming"),format);
    }
    this.formatLocked=true;
  }

  async importPack(bytes:Uint8Array,oid:string) {
    await this.selectFormat(projectionFormat([oid])!);
    await this.repository.importPack(bytes);
    await this.repository.objects.read(oid,"commit");
    await this.repository.objects.reachable([oid]);
  }

  async importRepository(source:GitRepository,oids:readonly string[]) {
    if(!oids.length||oids.some(id=>!repositoryOid(source,id)))rejectManagement("GIT_HISTORY_INVALID");
    await this.selectFormat(source.format());
    for(const oid of new Set(oids))await source.objects.read(oid,"commit");
    await this.repository.importPack(await source.exportPack(oids));
  }

  async exportRevision(files:Map<string,Uint8Array>, revisionId:string, parents:string[], modes:ReadonlyMap<string,boolean>,
    gitlinks:ReadonlyMap<string,string>=new Map()) {
    this.formatLocked=true;
    if(parents.some(id=>!repositoryOid(this.repository,id)))rejectManagement("GIT_HISTORY_INVALID");
    type TreeNode={files:Map<string,{mode:string;oid:string}>; dirs:Map<string,TreeNode>};
    const root:TreeNode={files:new Map(),dirs:new Map()};
    const add=(path:string, mode:string, oid:string) => {
      const parts=path.split("/");
      let node=root;
      for (let i=0;i<parts.length;i++) {
        const name=parts[i]!;
        if (i===parts.length-1) {
          if (node.files.has(name) || node.dirs.has(name)) rejectManagement("GIT_HISTORY_INVALID");
          node.files.set(name,{mode,oid});
        } else {
          if (node.files.has(name)) rejectManagement("GIT_HISTORY_INVALID");
          node=node.dirs.get(name) ?? (()=>{const next:TreeNode={files:new Map(),dirs:new Map()};node.dirs.set(name,next);return next;})();
        }
      }
    };
    for(const [path,oid] of gitlinks) {
      validateFileNames([path]);
      if(files.has(path)||!repositoryOid(this.repository,oid))rejectManagement("GIT_HISTORY_INVALID");
      add(path,"160000",oid);
    }
    for(const [path,bytes] of files) {
      validateFileNames([path]);
      const oid=await this.repository.objects.write({kind:"blob",body:Buffer.from(bytes)});
      add(path,modes.get(path)?"100755":"100644",oid);
    }
    const writeTree=async (node:TreeNode):Promise<string> => {
      const names=[...node.files.keys(),...node.dirs.keys()];
      names.sort((a,b)=>Buffer.compare(Buffer.from(a+(node.dirs.has(a)?"/":"")),Buffer.from(b+(node.dirs.has(b)?"/":""))));
      const entries:Buffer[]=[];
      for (const name of names) {
        const directory=node.dirs.get(name);
        const item=directory ? {mode:"40000",oid:await writeTree(directory)} : node.files.get(name)!;
        entries.push(Buffer.concat([Buffer.from(item.mode+" "+name+"\0"),Buffer.from(item.oid,"hex")]));
      }
      return this.repository.objects.write({kind:"tree",body:Buffer.concat(entries)});
    };
    const tree=await writeTree(root);
    const oid=await this.repository.commit({tree,parents,author:"MAO <mao@factory.invalid> 946684800 +0000",message:"MAO revision "+revisionId});
    if(!repositoryOid(this.repository,oid))rejectManagement("GIT_HISTORY_INVALID");
    return oid as string;
  }
}
