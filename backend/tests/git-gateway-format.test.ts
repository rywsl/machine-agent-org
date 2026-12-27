import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { SHA256_FORMAT } from "../src/git-core/types";
import { deliverGitPush } from "../src/git-delivery";
import { createGitGateway, loadRepository, migrateGitObjectFormats } from "../src/git-gateway";
import { GitProjection, projectionFormat } from "../src/git-projection";
import { verifyGatewayBundle } from "../src/git-recovery";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";
import { AsyncProviderStateDatabase, type AsyncStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

test("Git gateway persists SHA-256 history and verifies its recovery closure", {timeout:30_000}, async()=>{
  const root=await mkdtemp(join(tmpdir(),"mao-gateway-format-"));
  const db=AsyncProviderStateDatabase.from(new BunSqliteStateProvider({dsn:"sqlite://:memory:"}));
  const blob=new LocalBlobProvider(join(root,"cas"));
  const secret:SecretProvider={
    kind:"local",status:()=>({kind:"local",mode:"local",available:true}),
    put:async()=>{},delete:async()=>false,has:async()=>false,get:async()=>undefined,
  };
  try {
    // Existing SQLite deployments have no format column. An old ref fixes
    // the format even before the first post-upgrade write to this repository.
    await db.exec("CREATE TABLE management_git_repositories (repo_id TEXT PRIMARY KEY,generation INTEGER NOT NULL,bundle_ref TEXT,refs_json TEXT NOT NULL,grants_json TEXT NOT NULL,remote_json TEXT)");
    const oldOid="a".repeat(40);
    await db.query("INSERT INTO management_git_repositories VALUES ('legacy',1,NULL,?,'[]',NULL)")
      .run(JSON.stringify({"refs/heads/main":oldOid}));
    const ledger=new CommandLedger(db);
    const resources=new ResourceManager(ledger,blob);
    const gateway=await createGitGateway(db,blob,secret,root,ledger,resources);
    await migrateGitObjectFormats(db);
    expect((await loadRepository(db,"legacy")).objectFormat).toBe("sha1");
    const send=async(op:string,data:Record<string,unknown>={}):Promise<Record<string,any>>=>{
      const response=await gateway.handle(new Request("http://localhost/api/v1/git/"+op,{
        method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({requestId:randomUUID(),repoId:"orders",...data}),
      }),true);
      if(!response)throw new Error("missing management response");
      return {status:response.status,...await response.json() as Record<string,any>};
    };
    expect((await send("repositories",{objectFormat:"unknown"})).code).toBe("GIT_OBJECT_FORMAT_UNSUPPORTED");
    expect((await send("repositories")).status).toBe(200);
    const empty=await loadRepository(db,"orders");
    expect(empty.objectFormat).toBeUndefined();
    const source=await GitRepository.init(join(root,"remote"),SHA256_FORMAT);
    const binary=Buffer.from([1,255,0,128]);
    const data=await source.objects.write({kind:"blob",body:binary});
    const child="b".repeat(64);
    const tree=await source.objects.write({kind:"tree",body:Buffer.concat([
      Buffer.from("100644 binary\0"),Buffer.from(data,"hex"),
      Buffer.from("160000 child\0"),Buffer.from(child,"hex"),
    ])});
    const author="Fixture <fixture@example.invalid> 1700000000 +0000";
    const first=await source.commit({tree,author,message:"initial\n"});
    const head=await source.commit({tree,author,message:"updated\n",parents:[first]});
    const tracking="refs/remotes/origin/main";
    const snapshot=await GitProjection.with(blob,empty,async git=>{
      await git.importRepository(source,[head]);
      await git.repository.refs.update(tracking,head,null);
      return git.snapshot("fetch");
    });
    await gateway.publish(empty,snapshot,"git.fetch",randomUUID(),"administrator",async()=>{});
    const fetched=await loadRepository(db,"orders");
    expect(fetched.objectFormat).toBe("sha256");
    expect((await db.query("SELECT object_format FROM management_git_repositories WHERE repo_id='orders'").get())?.object_format).toBe("sha256");
    const resourceId="project:orders";
    const imported=await send("import",{resourceId,tracking:true,expectedOid:head});
    expect(imported).toMatchObject({status:200,result:{oid:head,status:"draft"}});
    const revisionId=imported.result.revisionId;
    expect((await resources.files(revisionId)).get("binary")).toEqual(binary);
    expect((await resources.index(revisionId)).child.gitlink).toBe(child);
    const exported=await send("export",{resourceId,revisionId,expectedOid:null,includeHistory:true});
    expect(exported).toMatchObject({status:200,result:{mapping:{oid:head}}});
    const saved=await loadRepository(db,"orders");
    expect(saved.refs).toEqual({[tracking]:head,"refs/heads/main":head});
    const mapped=await db.query("SELECT git_oid FROM management_git_mappings WHERE repo_id='orders'").all();
    expect(mapped.map(row=>row.git_oid).sort()).toEqual([first,head].sort());
    const bytes=await blob.get(saved.bundleRef!.slice(6));
    expect(()=>verifyGatewayBundle(bytes,saved.refs,[first,head],"sha256")).not.toThrow();
    expect(()=>verifyGatewayBundle(bytes,saved.refs,[child])).toThrow();
    expect(()=>verifyGatewayBundle(bytes,saved.refs,[head],"sha1")).toThrow();
    expect(()=>projectionFormat([head,oldOid])).toThrow("GIT_OBJECT_FORMAT_UNSUPPORTED");
    await GitProjection.with(blob,saved,async git=>{
      expect((await git.repository.files(head)).get("child")?.oid).toBe(child);
      await expect(git.importPack(Buffer.alloc(0),oldOid)).rejects.toThrow("GIT_OBJECT_FORMAT_UNSUPPORTED");
    });
    const pack=await source.exportPack([head]);
    await GitProjection.with(blob,{refs:{},bundleRef:null},async git=>{
      await git.importPack(pack,head);
      expect(git.repository.format().name).toBe("sha256");
      expect((await git.repository.readCommit(head)).parents).toEqual([first]);
      await git.repository.refs.update("refs/heads/topic",first,null);
      const topic=await git.snapshot("push");
      await GitProjection.with(blob,topic,async reopened=>{
        await reopened.importPack(pack,head);
        await reopened.repository.refs.update("refs/heads/main",head,null);
        const published=await reopened.snapshot("push");
        const bundle=await blob.get(published.bundleRef!.slice(6));
        expect(()=>verifyGatewayBundle(bundle,published.refs,[first,head],"sha256")).not.toThrow();
      });
    });
    expect((await send("repositories",{repoId:"explicit",objectFormat:"sha256"})).status).toBe(200);
    const explicit=await loadRepository(db,"explicit");
    await GitProjection.with(blob,explicit,async git=>{
      expect(git.repository.format().name).toBe("sha256");
      await expect(git.importPack(Buffer.alloc(0),oldOid)).rejects.toThrow("GIT_OBJECT_FORMAT_UNSUPPORTED");
    });
    const listing=await gateway.handle(new Request("http://localhost/api/v1/git/repositories"),true);
    const body=await listing!.json() as {gitEngine:string;repositories:{repoId:string;objectFormat?:string}[]};
    expect(body.gitEngine).toBe("typescript");
    expect(body).not.toHaveProperty("gitAvailable");
    expect(body.repositories.find(item=>item.repoId==="orders")?.objectFormat).toBe("sha256");

    const connection={
      id:randomUUID(),url:"https://example.invalid/remote.git",account:"test",login:"token",write:true,
      expiresAt:Date.now()+60_000,autoFetchMinutes:0,nextAt:0,
    } as const;
    let sends=0;
    let observed=first;
    const push=(op:"push"|"reconcile",data:Record<string,unknown>)=>
      deliverGitPush(resources,saved,connection,op,randomUUID(),data,async()=>{},{
        observe:async()=>observed,
        includes:(ancestor,descendant)=>source.isAncestor(ancestor,descendant),
        send:async()=>{ sends++; observed=head; throw new Error("lost acknowledgement"); },
      });
    await expect(push("push",{oid:head,expectedRemoteOid:oldOid})).rejects.toThrow("GIT_REF_INVALID");
    const pending=await push("push",{oid:head,expectedRemoteOid:first});
    expect(pending.status).toBe("uncertain");
    expect(await db.query("SELECT expected_oid,target_oid FROM management_git_deliveries WHERE effect_id=?")
      .get(pending.effectId)).toEqual({expected_oid:first,target_oid:head});
    expect(await push("reconcile",{effectId:pending.effectId})).toMatchObject({status:"confirmed",oid:head});
    expect(sends).toBe(1);
  } finally {
    await db.close();
    await rm(root,{recursive:true,force:true,maxRetries:4});
  }
});

test("Git schema upgrade widens only narrow provider columns and preserves nullability",async()=>{
  for(const dialect of ["mysql","postgres"] as const) {
    const statements:string[]=[];
    const db={
      dialect,
      query:(sql:string)=>({all:async()=>sql.includes("character_maximum_length")?[
        {table_name:"management_git_deliveries",column_name:"expected_oid"},
        {table_name:"management_git_deliveries",column_name:"target_oid"},
        {table_name:"management_git_mappings",column_name:"git_oid"},
        {table_name:"management_git_mappings",column_name:"other"},
      ]:[{name:"object_format"}]}),
      exec:async(sql:string)=>{statements.push(sql);},
    } as unknown as AsyncStateDatabase;
    await migrateGitObjectFormats(db);
    expect(statements).toEqual(dialect==="mysql"?[
      "ALTER TABLE management_git_deliveries MODIFY COLUMN expected_oid VARCHAR(64) NULL",
      "ALTER TABLE management_git_deliveries MODIFY COLUMN target_oid VARCHAR(64) NOT NULL",
      "ALTER TABLE management_git_mappings MODIFY COLUMN git_oid VARCHAR(64) NOT NULL",
    ]:[
      "ALTER TABLE management_git_deliveries ALTER COLUMN expected_oid TYPE VARCHAR(64)",
      "ALTER TABLE management_git_deliveries ALTER COLUMN target_oid TYPE VARCHAR(64)",
      "ALTER TABLE management_git_mappings ALTER COLUMN git_oid TYPE VARCHAR(64)",
    ]);
  }
});
