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
import { GitCoreError, isObjectId, SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat } from "./git-core/types";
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

export type GitEnv = Record<string,string>;
type Run = {signal?:AbortSignal;input?:Uint8Array; env?:GitEnv; allowedFailure?:boolean};
const restrictedPath=/(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.git|\.npmrc|credentials(?:\.json)?|cookies?(?:\.json)?|[^/]+\.(?:pem|key|pfx))$/i;
const secretContent=/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|access_token|api_key|authorization)["']?\s*[:=]\s*["']?[^\s$\x7b]{6}|https?:\/\/[^/\s]+:[^/\s]+@/i;
const forbidden=()=>rejectManagement("GIT_SECRET_FORBIDDEN");
const optionsIdentity=(_args:string[],_name:string)=>"MAO";

/** A fresh bare repository for one authorized SQL snapshot. Never shared across repositories or requests. */
export class GitProjection {
  private constructor(readonly dir:string, private readonly blob:BlobProvider, readonly base:Projection, readonly repository:GitRepository) {}

  static async with<T>(blob:BlobProvider, base:Projection, use:(git:GitProjection)=>Promise<T>) {
    const dir=await mkdtemp(join(tmpdir(),"mao-gateway-"));
    try {
      let bundle: Buffer | undefined;
      let format = repositoryFormatFromIds(Object.values(base.refs));
      if (base.bundleRef) {
        bundle = await blob.get(base.bundleRef.slice(6));
        if (Buffer.from(bundle).subarray(0, bundle.indexOf(Buffer.from("\n\n"))).includes(Buffer.from("@object-format=sha256"))) format = SHA256_FORMAT;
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

  async run(args:string[],options:Run={}):Promise<Buffer> {
    options.signal?.throwIfAborted();
    try { return await this.dispatch(args, options.input); }
    catch (error) { if (options.allowedFailure) return undefined; if (error instanceof GitCoreError) rejectManagement(error.code); throw error; }
  }

  private async dispatch(args:string[], input?:Uint8Array):Promise<Buffer> {
    const commands = new Set(["init","update-ref","rev-parse","hash-object","mktree","commit-tree","cat-file","ls-tree","show","merge-base","for-each-ref","rev-list","fsck","bundle","read-tree","update-index","write-tree","index-pack","pack-objects","push","ls-remote","fetch"]);
    const commandIndex = args.findIndex(value => commands.has(value));
    const command = commandIndex < 0 ? "" : args[commandIndex]!;
    const commandArgs = commandIndex < 0 ? [] : args.slice(commandIndex + 1);
    const gitDir = args.find(value => value.startsWith("--git-dir="))?.slice("--git-dir=".length);
    const repository = gitDir ? new GitRepository(gitDir) : this.repository;
    if (command === "init") {
      const target = commandArgs.find(value => !value.startsWith("-"));
      if (target) await GitRepository.init(target);
      return Buffer.alloc(0);
    }
    if (command === "update-ref") {
      const positional=args.filter(value => !value.startsWith("-") && value !== "update-ref");
      if (args.includes("--stdin")) {
        for (const line of Buffer.from(input ?? []).toString("utf8").trim().split("\n").filter(Boolean)) {
          const [op,ref,id,old] = line.split(" "); if (op !== "create" || !ref || !id) rejectManagement("GIT_REF_INVALID");
          await repository.refs.update(ref,id,old && !/^0+$/.test(old) ? old : null);
        }
      } else if (positional.length >= 2) {
        const expected=positional[2];
        await repository.refs.update(positional[0]!, positional[1]!, expected && /^0+$/.test(expected) ? null : expected ?? null);
      }
      return Buffer.alloc(0);
    }
    if (command === "rev-parse") {
      const spec=args.at(-1)!; return Buffer.from(await repository.resolve(spec) + "\n");
    }
    if (command === "hash-object") return Buffer.from(await repository.objects.write({ kind:"blob", body:Buffer.from(input ?? []) }) + "\n");
    if (command === "mktree") {
      const rows=Buffer.from(input ?? []).toString("utf8").split("\n").filter(Boolean);
      const body=Buffer.concat(rows.map(row=>{const m=/^(\d+) (?:blob|tree) ([0-9a-f]+)\t(.+)$/.exec(row); if(!m || !repositoryOid(repository,m[2]!))rejectManagement("GIT_OBJECT_INVALID"); return Buffer.concat([Buffer.from(m[1]+" "+m[3]+"\0"),Buffer.from(m[2],"hex")]);}));
      return Buffer.from(await repository.objects.write({kind:"tree",body})+"\n");
    }
    if (command === "commit-tree") {
      const tree=commandArgs[0]!; const parents:string[]=[]; const messages:string[]=[];
      for(let i=1;i<commandArgs.length;i++) { if(commandArgs[i]==="-p") parents.push(commandArgs[++i]!); else if(commandArgs[i]==="-m") messages.push(commandArgs[++i]!); }
      const oid=await repository.commit({tree,parents,author:optionsIdentity(args,"GIT_AUTHOR_NAME")+" <mao@factory.invalid> 946684800 +0000",message:messages.join("\n")||""});
      return Buffer.from(oid+"\n");
    }
    if (command === "cat-file") {
      const id=args.at(-1)!; const object=await repository.objects.read(id);
      if (args.includes("-e")) return Buffer.alloc(0);
      if (args.includes("-t")) return Buffer.from(object.kind+"\n");
      return Buffer.from(object.body);
    }
    if (command === "ls-tree") {
      const positional=commandArgs.filter(value => !value.startsWith("-"));
      const spec=positional[0] ?? ""; const commit=await repository.resolve(spec.split(":")[0]!); const files=await repository.files(commit);
      const path=positional[1] ?? (spec.includes(":")?spec.slice(spec.indexOf(":")+1):undefined);
      const rows=[...files].filter(([name])=>!path||name===path||name.startsWith(path+"/")).map(([name,item])=>args.includes("--name-only")?name+"\n":`${item.mode} ${item.kind === "gitlink" ? "commit" : "blob"} ${item.oid}\t${name}\n`); return Buffer.from(rows.join(""));
    }
    if (command === "show") { const spec=args.at(-1)!; const [revision,path]=spec.split(":"); const files=await repository.files(await repository.resolve(revision!)); return Buffer.from(files.get(path!)?.data ?? []); }
    if (command === "merge-base") {
      const values=commandArgs.filter(value => !value.startsWith("-"));
      const ancestor=values.at(-2)!, descendant=values.at(-1)!;
      const ok=await repository.isAncestor(ancestor,descendant);
      if (commandArgs.includes("--is-ancestor")) return ok ? Buffer.alloc(0) : rejectManagement("GIT_REF_MOVED");
      return ok ? Buffer.from(ancestor+"\n") : rejectManagement("GIT_REF_MOVED");
    }
    if (command === "for-each-ref") { const refs=await repository.refs.list(); return Buffer.from([...refs].map(([ref,id])=>`${ref} ${id}\n`).join("")); }
    if (command === "rev-list") {
      const refs=await repository.refs.list();
      const objects=await repository.objects.reachable([...refs.values()]);
      return Buffer.from([...objects.keys()].map(id=>id+"\n").join(""));
    }
    if (command === "fsck") { await repository.fsck(); return Buffer.alloc(0); }
    if (command === "bundle") { const path=args.at(-1)!; if(args.includes("create")) { const bytes=await repository.createBundle(); await Bun.write(path,bytes); return Buffer.alloc(0); } if(args.includes("unbundle")) { await repository.importBundle(await Bun.file(path).arrayBuffer().then(bytes=>new Uint8Array(bytes))); return Buffer.alloc(0); } }
    if (command === "index-pack") { await repository.importPack(input ?? Buffer.alloc(0)); return Buffer.alloc(0); }
    if (command === "pack-objects") { const roots=Buffer.from(input ?? []).toString("utf8").split(/\r?\n/).filter(Boolean).map(line=>line.trim().split(" ")[0]!).filter(Boolean); return repository.exportPack(roots); }
    if (command === "ls-remote") {
      const values=commandArgs.filter(value=>!value.startsWith("-"));
      const targetPath=values[0], ref=values.at(-1)!;
      if (!targetPath || !ref?.startsWith("refs/")) throw new GitCoreError("GIT_REF_INVALID","remote ref is invalid");
      const target=new GitRepository(targetPath), oid=await target.refs.read(ref);
      return oid ? Buffer.from(`${oid}\t${ref}\n`) : Buffer.alloc(0);
    }
    if (command === "fetch") {
      const values=commandArgs.filter(value=>!value.startsWith("-"));
      const targetPath=values[0], spec=values.at(-1)!;
      const [sourceRef,localRef]=spec.split(":");
      if (!targetPath || !sourceRef?.startsWith("refs/") || !localRef?.startsWith("refs/")) throw new GitCoreError("GIT_REF_INVALID","fetch ref is invalid");
      const target=new GitRepository(targetPath), oid=await target.refs.read(sourceRef);
      if (!oid) throw new GitCoreError("GIT_REF_UNKNOWN","remote ref is unknown");
      await repository.importPack(await target.exportPack([oid]));
      await repository.refs.update(localRef,oid,await repository.refs.read(localRef));
      return Buffer.alloc(0);
    }
    if (command === "push") {
      const targetPath=commandArgs.find(value=>!value.startsWith("-"));
      if (!targetPath) throw new GitCoreError("GIT_REF_INVALID","push target is missing");
      const target= new GitRepository(targetPath);
      const updates=commandArgs.filter(value=>{const [oid,ref]=value.split(":",2);return Boolean(oid&&ref?.startsWith("refs/")&&repositoryOid(repository,oid));});
      for (const update of updates) {
        const [oid,ref]=update.split(":");
        if (!oid || !ref) continue;
        await target.importPack(await repository.exportPack([oid]));
        await target.refs.update(ref,oid,null).catch(async error=>{ if (!(error instanceof GitCoreError && error.code === "GIT_REF_MOVED")) throw error; await target.refs.update(ref,oid,await target.refs.read(ref)); });
      }
      return Buffer.alloc(0);
    }
    if (command === "read-tree" || command === "update-index" || command === "write-tree") return Buffer.alloc(0);
    throw new GitCoreError("GIT_OPERATION_UNSUPPORTED", "Git operation is not supported by the TypeScript engine");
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
        if (before && !await this.run(["merge-base","--is-ancestor",before,id],{allowedFailure:true})) rejectManagement("GIT_REF_MOVED");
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

  /** Git supplies topological ordering, including the original order of every merge's parents. */
  async ancestry(id:string) {
    if(!repositoryOid(this.repository,id))rejectManagement("GIT_REF_INVALID");
    return (await this.repository.ancestry(id)).map(item=>({oid:item.id,tree:item.tree,parents:item.parents}));
  }

  /** Merge content is a diff against parent zero. All parents are independently retained as history. */
  async importTree(id:string,parent?:{oid:string;treeDigest:string}) {
    if(!repositoryOid(this.repository,id)||parent&&!repositoryOid(this.repository,parent.oid))rejectManagement("GIT_REF_INVALID");
    const modes=new Map<string,boolean>(),changes=new Map<string,Uint8Array|null>(),gitlinks=new Map<string,string>();
    const beforeFiles = parent
      ? (await this.repository.objects.read(parent.oid)).kind === "tree" ? new Map() : await this.repository.files(parent.oid)
      : new Map();
    const afterFiles=await this.repository.files(id);
    const paths=new Set([...beforeFiles.keys(),...afterFiles.keys()]);
    const changeset=[...paths].sort().flatMap(path=>{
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
      const entry=change.after ?? afterFiles.get(path);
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

  /** Import a verified pack from a structured remote repository without exposing argv translation. */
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
