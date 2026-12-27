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
import { GitCoreError, isObjectId, SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat, type TreeChange } from "./git-core/types";
import { encodeAdvertisement, encodePktLine, encodeSideBand, parseReceivePackCommands, parseUploadPackRequest, pktFlush, type GitAdvertisement } from "./git-core/protocol";

const maxBytes = 128 * 1024 * 1024;
export const gitOid = /^[0-9a-f]{40}$/;
const repositoryOid = (repository: GitRepository, value: string) => isObjectId(value, repository.format());
const repositoryFormatFromIds = (ids: Iterable<string>): GitObjectFormat => {
  let format: GitObjectFormat | undefined;
  for (const id of ids) {
    if (!/^[0-9a-f]+$/.test(id) || id.length !== 40 && id.length !== 64) rejectManagement("GIT_REF_INVALID");
    const next = id.length === 64 ? SHA256_FORMAT : SHA1_FORMAT;
    if (format && format.name !== next.name) rejectManagement("GIT_OBJECT_FORMAT_UNSUPPORTED");
    format = next;
  }
  return format ?? SHA1_FORMAT;
};
export const branchName = (value:unknown) => {
  if (typeof value !== "string" || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(value)
    || value.split("/").some(part=>!part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock") || part.includes(".."))) {
    rejectManagement("GIT_REF_INVALID");
  }
  return "refs/heads/" + value;
};

export type Projection = {bundleRef:string|null; refs:Record<string,string>};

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
  private constructor(readonly dir:string, private readonly blob:BlobProvider, readonly base:Projection, readonly repository:GitRepository) {}

  static async with<T>(blob:BlobProvider, base:Projection, use:(git:GitProjection)=>Promise<T>) {
    const dir=await mkdtemp(join(tmpdir(),"mao-gateway-"));
    try {
      let bundle: Buffer | undefined;
      let format = repositoryFormatFromIds(Object.values(base.refs));
      if (base.bundleRef) {
        bundle = Buffer.from(await blob.get(base.bundleRef.slice(6)));
        if (bundle.subarray(0, bundle.indexOf(Buffer.from("\n\n"))).includes(Buffer.from("@object-format=sha256"))) format = SHA256_FORMAT;
      }
      const repository=await GitRepository.init(dir, format);
      const git=new GitProjection(dir,blob,base,repository);
      if (bundle) {
        if ("cas://"+digestBytes(bundle)!==base.bundleRef) rejectManagement("GIT_OBJECT_MISSING");
        await repository.importBundle(bundle);
        for (const [key,id] of Object.entries(base.refs)) {
          if (!/^(?:refs\/heads|refs\/tags|refs\/remotes\/origin)\/[a-zA-Z0-9_./-]+$/.test(key) || !repositoryOid(repository,id)) rejectManagement("GIT_REF_INVALID");
          await repository.refs.update(key,id,null).catch(error => { if (error instanceof GitCoreError && error.code === "GIT_REF_MOVED") return; throw error; });
        }
        const headRef = base.refs["refs/heads/main"]
          ? "refs/heads/main"
          : Object.keys(base.refs).find(ref => ref.startsWith("refs/heads/"));
        if (headRef) await repository.refs.setHead({ kind: "symbolic", ref: headRef });
      } else if (Object.keys(base.refs).length) rejectManagement("GIT_OBJECT_MISSING");
      return await use(git);
    } finally { await rm(dir,{recursive:true,force:true,maxRetries:4}); }
  }

  async service(service:"git-receive-pack"|"git-upload-pack", advertise:boolean, input?:Uint8Array) {
    const refs=await this.repository.refs.list();
    const advertisedRefs=[...refs].map(([name,oid])=>({name,oid}));
    const head=await this.repository.refs.head();
    const symrefs=new Map<string,string>();
    if (head.kind === "symbolic") {
      const oid=refs.get(head.ref);
      if (oid) {
        advertisedRefs.unshift({name:"HEAD",oid});
        symrefs.set("HEAD",head.ref);
      }
    } else if (head.kind === "detached") advertisedRefs.unshift({name:"HEAD",oid:head.oid});
    const capabilities=service === "git-upload-pack"
      ? new Set(["report-status","side-band-64k","ofs-delta","atomic"])
      : new Set(["report-status","report-status-v2","ofs-delta","atomic"]);
    if (symrefs.size) capabilities.add("symref=HEAD:"+symrefs.get("HEAD"));
    const advertisement:GitAdvertisement={service,protocol:0,refs:advertisedRefs,capabilities,symrefs,shallow:new Set(),objectFormat:this.repository.format().name};
    if (advertise) return encodeAdvertisement(advertisement);
    if (service === "git-upload-pack") {
      const request=parseUploadPackRequest(input ?? Buffer.alloc(0), this.repository.format().name);
      const pack=await this.repository.exportPack(request.wants);
      const frames:Buffer[]=[encodePktLine(Buffer.from("NAK\n"))];
      for (let offset=0;offset<pack.length;) {
        const end=Math.min(pack.length,offset+65_500);
        frames.push(encodeSideBand(1,pack.subarray(offset,end)));
        offset=end;
      }
      frames.push(pktFlush());
      return Buffer.concat(frames);
    }
    const parsed=parseReceivePackCommands(input ?? Buffer.alloc(0), this.repository.format().name);
    await this.repository.importPack(parsed.pack);
    const statuses:Buffer[]=[];
    const atomic=parsed.commands.some(command=>command.options?.includes("atomic"));
    const accepted:{command:typeof parsed.commands[number]; current:string|null}[]=[];
    let rejected=false;
    for (const command of parsed.commands) {
      const current=await this.repository.refs.read(command.ref);
      if (current !== command.oldOid && !(current===null && /^0+$/.test(command.oldOid))) {
        statuses.push(Buffer.from(`ng ${command.ref} stale info\n`));
        rejected=true;
        continue;
      }
      if (current && !/^0+$/.test(command.newOid) && !await this.repository.isAncestor(current, command.newOid)) {
        statuses.push(Buffer.from(`ng ${command.ref} non-fast-forward\n`));
        rejected=true;
        continue;
      }
      accepted.push({command,current});
    }
    if (!rejected || !atomic) {
      for (const {command,current} of accepted) {
        try {
          if (/^0+$/.test(command.newOid)) {
            if (current !== null) await this.repository.refs.delete(command.ref,current);
          } else {
            await this.repository.refs.update(command.ref,command.newOid,current);
          }
          statuses.push(Buffer.from(`ok ${command.ref}\n`));
        } catch {
          statuses.push(Buffer.from(`ng ${command.ref} update failed\n`));
          rejected=true;
        }
      }
    } else {
      for (const {command} of accepted) statuses.push(Buffer.from(`ng ${command.ref} atomic push failed\n`));
    }
    return Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")), ...statuses.map(value=>encodePktLine(value)), pktFlush()]);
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
    await this.validateHistory();
    const bytes=await this.repository.createBundle({refs:new Map(Object.entries(refs)),includeHead:true});
    if (bytes.byteLength>maxBytes)rejectManagement("GIT_SIZE_LIMIT");
    const digest=digestBytes(bytes);
    if(await this.blob.put(bytes,digest)!==digest)rejectManagement("GIT_OBJECT_MISSING");
    return {bundleRef:"cas://"+digest,refs};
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
    const beforeFiles = parent ? await this.repository.files(parent.oid) : new Map();
    const afterFiles=await this.repository.files(id);
    const paths=new Set([...beforeFiles.keys(),...afterFiles.keys()]);
    const changeset=[...paths].sort().flatMap<TreeChange>(path=>{
      const before=beforeFiles.get(path), after=afterFiles.get(path);
      if(!before&&after)return [{path,after,status:"added" as const}];
      if(before&&!after)return [{path,before,status:"deleted" as const}];
      if(before&&after&&(before.oid!==after.oid||before.mode!==after.mode))return [{path,before,after,status:before.oid===after.oid?"mode-changed" as const:"modified" as const}];
      return [];
    });
    for (const change of changeset) {
      const path=change.path;
      validateFileNames([path]);
      if(path.split("/").some(part=>restrictedPath.test(part)))forbidden();
      if(change.status === "deleted") {
        changes.set(path,null);
        continue;
      }
      const entry=afterFiles.get(path);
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
    if(!oids.length||oids.some(id=>!repositoryOid(this.repository,id)))rejectManagement("GIT_HISTORY_INVALID");
    await this.repository.importPack(await source.repository.exportPack(oids));
  }

  /** Import a verified pack from a structured remote repository without invoking external tools. */
  async importRepository(source:GitRepository,oids:readonly string[]) {
    if(!oids.length||oids.some(id=>!repositoryOid(this.repository,id)))rejectManagement("GIT_HISTORY_INVALID");
    await this.repository.importPack(await source.exportPack(oids));
  }

  async exportRevision(files:Map<string,Uint8Array>, revisionId:string, parents:string[], modes:ReadonlyMap<string,boolean>,
    gitlinks:ReadonlyMap<string,string>=new Map()) {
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
