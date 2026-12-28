import type { Database } from "bun:sqlite";
import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { invalidGit, readGitBundle, type GitObject } from "./machine-git-pack";
import { parseCommitBody, parseTagBody, parseTreeBody } from "./git-core/object-store";
import { SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormat } from "./git-core/types";
import type { BlobProvider } from "./providers";

type Edge={id:string;kind?:GitObject["kind"]};
function gatewayRef(ref:string) {
  if(ref==="HEAD")return true;
  const name=/^refs\/(?:heads|tags|remotes\/origin)\/([a-zA-Z0-9][a-zA-Z0-9_./-]{0,159})$/.exec(ref)?.[1];
  return !!name&&name.split("/").every(part=>part&&!part.startsWith(".")&&!part.endsWith(".")&&!part.endsWith(".lock")&&!part.includes(".."));
}

function links({kind,body}:GitObject,pending:Edge[],format:GitObjectFormat) {
  try {
    if(kind==="tree") {
      for(const entry of parseTreeBody(body,format)) {
        if(entry.kind!=="gitlink")pending.push({id:entry.oid,kind:entry.kind==="tree"?"tree":"blob"});
      }
    } else if(kind==="tag") {
      const tag=parseTagBody(body,format);
      pending.push({id:tag.oid,kind:tag.kind});
    } else if(kind==="commit") {
      const commit=parseCommitBody(body,format);
      pending.push({id:commit.tree,kind:"tree"});
      for(const id of commit.parents)pending.push({id,kind:"commit"});
    }
  } catch { invalidGit(); }
}

/** Restore only objects reachable from the exact published ref set. A pack
 * checksum alone does not prove that a mapped commit belongs to this repository. */
export function verifyGatewayBundle(bytes:Uint8Array,expected:Record<string,string>,mapped:Iterable<string>,declared?:string) {
  const format=Object.values(expected)[0]?.length===64?SHA256_FORMAT:SHA1_FORMAT;
  if(declared!==undefined&&declared!==format.name)invalidGit();
  const {refs,objects}=readGitBundle(bytes,gatewayRef,format);
  const pending:Edge[]=[];
  if(refs.has("HEAD")) {
    const head=refs.get("HEAD");
    if(expected["refs/heads/main"] ? head!==expected["refs/heads/main"]
      : !Object.entries(expected).some(([ref,id])=>ref.startsWith("refs/heads/")&&id===head))invalidGit();
  }
  refs.delete("HEAD");
  if(!refs.size||refs.size!==Object.keys(expected).length)invalidGit();
  for(const [ref,id] of refs) {
    if(expected[ref]!==id)invalidGit();
    pending.push({id,kind:ref.startsWith("refs/tags/")?undefined:"commit"});
  }
  const seen=new Set<string>();
  while(pending.length) {
    const {id,kind}=pending.pop()!;
    const item=objects.get(id);
    if(!item||kind&&item.kind!==kind)invalidGit();
    if(seen.has(id))continue;
    seen.add(id);
    links(item,pending,format);
  }
  for(const id of mapped)if(!seen.has(id)||objects.get(id)?.kind!=="commit")invalidGit();
}

export async function verifyGatewayHistory(db:Database,reader:Pick<BlobProvider,"get">,known:Set<string>) {
  const mappings=new Map<string,Set<string>>();
  if(known.has("management_git_mappings")) {
    const rows=db.query(`SELECT g.mapping_id,g.git_oid,g.repo_id,g.revision_id,g.tree_digest,r.tree_digest AS actual
      FROM management_git_mappings g LEFT JOIN management_revisions r ON g.revision_id=r.revision_id`).all();
    for(const row of rows) {
      const key=digestBytes(canonicalBytes([row.repo_id,row.git_oid,row.revision_id]));
      if(row.mapping_id!==key||row.tree_digest!==row.actual)invalidGit();
      const group=mappings.get(row.repo_id)??new Set<string>();
      group.add(row.git_oid);
      mappings.set(row.repo_id,group);
    }
  }
  if(known.has("management_git_history")&&db.query(`SELECT 1 FROM management_git_history h LEFT JOIN management_git_mappings g
    ON g.mapping_id=h.mapping_id WHERE g.mapping_id IS NULL LIMIT 1`).get())invalidGit();
  if(known.has("management_git_repositories")) {
    // Old backups predate the optional object_format column.
    const hasFormat=db.query("PRAGMA table_info(management_git_repositories)").all().some(row=>row.name==="object_format");
    const rows=hasFormat
      ? db.query("SELECT repo_id,refs_json,bundle_ref,object_format FROM management_git_repositories").all()
      : db.query("SELECT repo_id,refs_json,bundle_ref FROM management_git_repositories").all();
    for(const row of rows){
      const refs=JSON.parse(row.refs_json);
      if(!refs||typeof refs!=="object"||Array.isArray(refs))invalidGit();
      if(row.object_format!=null && row.object_format!=="sha1" && row.object_format!=="sha256")invalidGit();
      if(row.bundle_ref===null) {
        if(Object.keys(refs).length||mappings.has(row.repo_id))invalidGit();
        continue;
      }
      if(!/^cas:\/\/sha256:[0-9a-f]{64}$/.test(row.bundle_ref))invalidGit();
      const bytes=await reader.get(row.bundle_ref.slice(6));
      if("cas://"+digestBytes(bytes)!==row.bundle_ref)invalidGit();
      verifyGatewayBundle(bytes,refs,mappings.get(row.repo_id)??[],row.object_format??undefined);
      mappings.delete(row.repo_id);
    }
  }
  if(mappings.size)invalidGit();
}
