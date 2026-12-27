import { test,expect } from "bun:test";
import { generateKeyPairSync,randomBytes } from "node:crypto";
import { mkdir,mkdtemp,realpath,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { viewerWebSocket } from "../src/browser-socket";
import { ExecutionNode } from "../src/execution-node";
import { ExecutionPlane } from "../src/execution-plane";
import { createGitGateway,loadRepository,saveRepository } from "../src/git-gateway";
import { executeHostGit } from "../src/host-git";
import { gitTarget } from "../src/host-git-protocol";
import type { GitNetwork } from "../src/host-git-pack";
import { GitRepository } from "../src/git-core/repository";
import { SHA256_FORMAT } from "../src/git-core/types";
import { encodeAdvertisement, encodePktLine, parseReceivePackCommands, parseUploadPackRequest, pktFlush } from "../src/git-core/protocol";
import { gitHttpResponse } from "./git-http-response";
import { provisionHostGitSecret } from "../src/host-git-secret";
import { loadDeployKeySigner } from "../src/git-credentials";
import { sshFingerprint } from "../src/git-ssh-policy";
import { randomUuid } from "../src/legacy/foundation";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { LocalBlobProvider,LocalSecretProvider } from "../src/providers";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { UnavailableVaultStore } from "../src/vault";
import { OwnerResources } from "../src/owner-resources";
import { capacity,localCapacity } from "../src/execution-model";

const fixtureKey=()=>generateKeyPairSync("ed25519",{publicKeyEncoding:{type:"spki",format:"pem"},
  privateKeyEncoding:{type:"pkcs8",format:"pem"}}).privateKey;
const fixturePin={host:"example.invalid",port:22,algorithm:"ssh-ed25519",fingerprint:"SHA256:"+"A".repeat(43)};
const fixtureIdentity=(root?:string,repoId?:string)=>{
  if(!root||!repoId)return {identityId:"owner",fingerprint:"SHA256:"+"A".repeat(43)};
  const signer=loadDeployKeySigner(root,repoId);
  try { return {identityId:"owner",fingerprint:sshFingerprint(signer.publicKeyBlob)}; }
  finally { void signer.close(); }
};

test("Deploy Key registration stays local and rotation or cross-repository reuse revokes the approval",async()=>{
  const root=await mkdtemp(join(tmpdir(),"mao deploy owner-")),dir=join(root,"git-keys");
  const hostId="fixture-host",scope="orders",repoId="reports";
  const keyPath=join(dir,repoId+".key"),key=fixtureKey();
  const rule={login:"deploy-key",enabled:true,hostId,scope,repoId,account:"fixture",url:"ssh://fixture@example.invalid/team/reports.git",action:"git.fetch",branch:"main",
    pin:fixturePin,identity:fixtureIdentity()};
  const owner=new OwnerResources(root,hostId,"fixture-secret",{git:executeHostGit});
  const policy=async(more:Record<string,unknown>={})=>Bun.write(join(root,"git.json"),JSON.stringify({reader:rule,...more}));
  try {
    await policy();
    expect(await owner.report()).toHaveLength(0);
    await mkdir(dir,{mode:0o700});
    await writeFile(keyPath,key,{mode:0o600});
    expect(await owner.report()).toHaveLength(0);
    rule.identity=fixtureIdentity(root,repoId);
    await policy({writer:{...rule,action:"git.push"},invalid:{...rule,keyPath},bad:{...rule,url:"https://example.invalid/team/reports.git"}});
    const entries=await owner.report();
    expect(entries).toHaveLength(2);
    const first=entries[0];
    expect(first.git).toMatchObject({login:"deploy-key",branch:"main",repoId});
    const report=capacity({...localCapacity(),ownerResources:entries});
    expect(report.ownerResources).toEqual(entries);
    for(const privateData of [root,key,"git-keys",rule.url,"example.invalid","PRIVATE KEY"])expect(JSON.stringify(entries)).not.toContain(privateData);
    const claim={kind:"host" as const,service:"git" as const,gitAction:"git.fetch" as const,resourceId:"reader",grantVersion:1,ownerVersion:first.ownerVersion};
    await owner.check(claim,scope);
    await writeFile(join(dir,"other.key"),key,{mode:0o600});
    await policy({other:{...rule,repoId:"other",url:"ssh://fixture@example.invalid/team/other.git"}});
    expect(await owner.report()).toHaveLength(0);
    await expect(owner.check(claim,scope)).rejects.toHaveProperty("code","HOST_OWNER_REQUIRED");
    await policy();
    await writeFile(keyPath,fixtureKey(),{mode:0o600});
    expect(await owner.report()).toHaveLength(0);
    rule.identity=fixtureIdentity(root,repoId);
    await policy();
    expect((await owner.report())[0].ownerVersion).not.toBe(first.ownerVersion);
    await expect(owner.check(claim,scope)).rejects.toHaveProperty("code","HOST_OWNER_REQUIRED");
    await rm(keyPath);
    expect(await owner.report()).toHaveLength(0);
  } finally {await rm(root,{recursive:true,force:true,maxRetries:4});}
});

test("paired Git host transfers only the approved branch and reconciles a lost push reply after reconnect",{timeout:300_000},()=>pairedTransfer("ssh-agent"));
test("paired Deploy Key fetch and push use owner targets and reconcile without transmitting private identity",{timeout:300_000},()=>pairedTransfer("deploy-key"));
test("paired node uses its local Vault for native-free HTTPS fetch, push and reconciliation",{timeout:300_000},()=>pairedTransfer("token"));

async function pairedTransfer(login:"ssh-agent"|"deploy-key"|"token"){
  const root=await realpath(await mkdtemp(join(tmpdir(),"mao-host-git-"))),folder=join(root,"worker"),bare=join(root,"bare");
  const db=AsyncProviderStateDatabase.from(new BunSqliteStateProvider({dsn:"sqlite://:memory:"}));
  const blob=new LocalBlobProvider(join(root,"cas"));
  const ledger=new CommandLedger(db);
  const resources=new ResourceManager(ledger,blob);
  const plane=new ExecutionPlane({db,blob,root,mode:"distributed",commands:ledger,authorityEpoch:tx=>ledger.authority(tx)});
  const gateway=await createGitGateway(db,blob,new LocalSecretProvider(new UnavailableVaultStore()),root,ledger,resources,undefined,plane);
  await plane.start();
  const server=Bun.serve({hostname:"127.0.0.1",port:0,websocket:viewerWebSocket,async fetch(request,listener){
    if(new URL(request.url).pathname==="/api/node/v1/socket")return plane.upgrade(request,listener);
    return plane.node(request);
  }});
  const account="git-test-user",repoId="orders",branch="main",scope="biz";
  const deploy=login==="deploy-key",secret=fixtureKey(),keyPath=join(folder,"git-keys",repoId+".key");
  const url=login==="token"?"https://example.invalid/team/orders.git":"ssh://git-test-user@example.invalid/team/orders.git";
  const send=async(op:string,data:Record<string,unknown>={})=>{
    const request=new Request("http://localhost/api/v1/git/"+op,{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({repoId,requestId:randomUuid(),...data})});
    return await (await gateway.handle(request,true))!.json() as Record<string,any>;
  };
  const list=async()=>{
    const response=await gateway.handle(new Request("http://localhost/api/v1/git/repositories"),true);
    return (await response!.json() as any).repositories[0];
  };
  const steps:string[]=[],calls:string[]=[];
  let drop=false;
  const network:GitNetwork={
    async observe(request,signal){
      signal.throwIfAborted();
      expect(request.url).toBe(url);
      expect(request.auth.login).toBe(login);
      calls.push("observe");
      return await new GitRepository(bare).refs.read(request.ref);
    },
    async fetch(request,signal){
      signal.throwIfAborted();
      expect(request.url).toBe(url);
      expect(request.auth.login).toBe(login);
      calls.push("fetch");
      const repository=new GitRepository(bare);
      const oid=await repository.refs.read(request.ref);
      if(!oid) throw Error("missing remote ref");
      return {oid,pack:await repository.exportPack([oid])};
    },
    async push(request,signal){
      signal.throwIfAborted();
      expect(request.url).toBe(url);
      expect(request.auth.login).toBe(login);
      calls.push("push");
      const repository=new GitRepository(bare);
      const current=await repository.refs.read(request.ref);
      if(current!==request.expected) throw Error("GIT_REF_MOVED");
      await repository.importPack(request.pack);
      await repository.refs.update(request.ref,request.oid,current);
      if(drop){drop=false;throw Error("lost remote reply");}
      return {oid:request.oid};
    },
  };
  const production=login==="token",pat="fixture-"+randomUuid(),originalFetch=globalThis.fetch;
  // Reserve a deterministic memory budget for this transport fixture. The
  // worker still checks each allocation against it. Real macOS memory probing
  // is covered separately in execution-plane.test.ts and requires vm_stat.
  const requestsMiB:number[]=[];
  const makeNode=()=>new ExecutionNode({root:folder,name:"logged-in",address:server.url.origin,
    availableMiB:async required=>{ requestsMiB.push(required);return 256; },services:production?undefined:{
    git:async(input,signal,ctx)=>{
      steps.push(ctx.gitStep!);
      return executeHostGit(input,signal,ctx,undefined,network);
    },
  }});
  let node=makeNode();
  const remoteHead=()=>new GitRepository(bare).refs.read("refs/heads/main");
  try {
    const source=await GitRepository.init(bare,production?SHA256_FORMAT:undefined);
    const object=await source.objects.write({kind:"blob",body:randomBytes(680000)});
    const tree=await source.objects.write({kind:"tree",body:Buffer.concat([Buffer.from("100644 asset.bin\0"),Buffer.from(object,"hex")])});
    const before=await source.commit({tree,author:"Test <test@factory.invalid> 946684800 +0000",message:"initial"});
    const other=await source.commit({tree,author:"Test <test@factory.invalid> 946684800 +0000",message:"unrelated"});
    await source.refs.transact([{ref:"refs/heads/main",next:before,expected:null},{ref:"refs/heads/other",next:other,expected:null}]);
    await send("repositories");
    const {hostId}=await node.pair((await plane.ledger.invite()).invitation);
    await plane.ledger.hostAction(hostId,"approve");
    if(deploy) {
      await mkdir(join(folder,"git-keys"),{mode:0o700});
      await writeFile(keyPath,secret,{mode:0o600});
    }
    const rule={hostId,url,branch,scope,repoId,account,login,enabled:true,
      ...(login==="ssh-agent"&&{agentPath:process.platform==="win32"?"\\\\.\\pipe\\fixture":"/tmp/fixture"}),
      ...(production?{identityId:"owner-pat"}:{
      pin:fixturePin,identity:deploy?fixtureIdentity(folder,repoId):fixtureIdentity()})};
    const policy={reader:{...rule,action:"git.fetch"},writer:{...rule,action:"git.push"}};
    await Bun.write(join(folder,"git.json"),JSON.stringify(policy));
    if(production) {
      provisionHostGitSecret(folder,"reader",pat);
      await node.close();
      node=makeNode();
      // Only replace the remote forge. The paired node, management service,
      // execution lease, owner checks and Smart HTTP client run unmodified.
      globalThis.fetch=(async(input,init)=>{
        const endpoint=String(input);
        if(!endpoint.startsWith(url+"/"))return originalFetch(input,init);
        expect(init?.redirect).toBe("error");
        expect(init?.credentials).toBe("omit");
        expect(new Headers(init?.headers).get("authorization")).toBe("Basic "+Buffer.from(account+":"+pat).toString("base64"));
        const service=new URL(endpoint).searchParams.get("service");
        if(service==="git-receive-pack"||service==="git-upload-pack") {
          const refs=[...await source.refs.list()].map(([name,oid])=>({name,oid}));
          return gitHttpResponse(endpoint,encodeAdvertisement({service,protocol:1,refs,capabilities:new Set(["report-status"]),
            symrefs:new Map([["HEAD","refs/heads/other"]]),shallow:new Set()}));
        }
        const body=Buffer.from(await new Response(init?.body).arrayBuffer());
        if(endpoint===url+"/git-upload-pack") {
          calls.push("fetch");
          expect(parseUploadPackRequest(body).wants).toEqual([before]);
          return gitHttpResponse(endpoint,await source.exportPack([before,other]));
        }
        expect(endpoint).toBe(url+"/git-receive-pack");
        const {commands,pack}=parseReceivePackCommands(body);
        expect(commands).toHaveLength(1);
        const command=commands[0]!;
        expect(command.ref).toBe("refs/heads/main");
        expect((await source.importPack(pack)).objects.has(other)).toBe(false);
        await source.refs.update(command.ref,command.newOid,command.oldOid);
        calls.push("push");
        if(drop){drop=false;throw Error("lost remote reply");}
        return gitHttpResponse(endpoint,Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")),
          encodePktLine(Buffer.from("ok "+command.ref+"\n")),pktFlush()]));
      }) as typeof fetch;
    }
    await node.start();
    const host=(await plane.ledger.hosts()).find(h=>h.hostId===hostId)!;
    expect(host.capability.ownerResources).toHaveLength(2);
    for(const grant of host.capability.ownerResources!) {
      await plane.ledger.bind({...grant,hostId,kind:"git",expiresAt:Date.now()+300000});
    }
    const repository=await list();
    expect(repository.hostBindings).toHaveLength(2);
    for(const secret of ["ownerVersion",url,account])expect(JSON.stringify(repository)).not.toContain(secret);
    const bind=(resourceId:string)=>({resourceId,scope,expectedVersion:1,branch});
    const connection=deploy?{login}:{login,account,url};
    const read={...connection,hostBinding:bind("reader")};
    const write={...connection,write:true,hostBinding:bind("writer")};
    if(deploy)for(const override of [{url},{account},{keyPath},{privateKey:"invalid"},{token:"no"},{hostBinding:undefined}])
      expect((await send("connect",{...read,...override})).code).toBe("GIT_HOST_GRANT_INVALID");
    for(const invalid of [{write:true},{login:"token",token:"fake",account,url:"https://example.invalid/team/orders.git"},{hostBinding:{...read.hostBinding,scope:"other"}},
      {hostBinding:{...read.hostBinding,branch:"other"}},{hostBinding:{...read.hostBinding,expectedVersion:2}}]){
      expect(["GIT_HOST_GRANT_INVALID","GIT_CREDENTIAL_PROVIDER_UNSUPPORTED"]).toContain((await send("connect",{...read,...invalid})).code);
    }
    expect((await send("connect",read)).result.connectionId).toBeTruthy();
    expect((await list()).remote.hostBinding).toEqual({...read.hostBinding,hostId,action:"git.fetch"});
    if(production) {
      const legacy=await loadRepository(db,repoId);
      const connectionId=legacy.remote!.id;
      await saveRepository(db,{...legacy,remote:{...legacy.remote!,login:"manager"}});
      expect((await list()).remote.migrationRequired).toBe(true);
      expect((await send("fetch")).code).toBe("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
      expect((await send("connect",{...read,login:"manager"})).code).toBe("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
      const migration={requestId:randomUuid(),connectionId,hostBinding:read.hostBinding};
      expect((await send("migrate",{...migration,hostBinding:write.hostBinding})).code).toBe("GIT_HOST_GRANT_INVALID");
      const migrated=await send("migrate",migration);
      expect(migrated.result.connectionId).not.toBe(connectionId);
      expect(await send("migrate",migration)).toMatchObject({replay:true,result:migrated.result});
      expect((await list()).remote).toMatchObject({id:migrated.result.connectionId,login:"token",account,url,write:false,
        expiresAt:legacy.remote!.expiresAt,hostBinding:{...read.hostBinding,hostId,action:"git.fetch"}});
    }
    const context={root:folder,resourceId:"reader",scope,hostId,repoId,connectionId:"test",gitAction:"git.fetch" as const,
      gitStep:"fetch" as const,authorize:async()=>{}};
    const target=gitTarget(repoId,"git.fetch",login,account,url,"refs/heads/main");
    const direct=(payload:object)=>executeHostGit({operation:"git.fetch",target,...payload},new AbortController().signal,
      context,undefined,network);
    await expect(direct({target:gitTarget(repoId,"git.fetch",login,"another-account",url,"refs/heads/main")})).rejects.toThrow();
    await expect(direct({target:gitTarget(repoId,"git.fetch",login,account,url+"/other","refs/heads/main")})).rejects.toThrow();
    await expect(direct({url})).rejects.toThrow();
    await expect(direct({operation:"git.push"})).rejects.toThrow();
    expect((await send("fetch",{branch:"other"})).code).toBe("GIT_HOST_GRANT_INVALID");
    expect((await send("push",{branch})).code).toBe("GIT_LOGIN_REQUIRED");
    expect(calls).toHaveLength(0);
    const fetched=await send("fetch",{requestId:"one"});
    expect(fetched).toMatchObject({result:{refs:{"refs/remotes/origin/main":before}}});
    expect((await loadRepository(db,repoId)).refs).toEqual({"refs/remotes/origin/main":before});
    expect((await send("fetch",{requestId:"one"})).replay).toBe(true);
    expect(calls).toEqual(["fetch"]);
    if(!production)expect(steps.filter(s=>s==="download")).toHaveLength(2);
    else expect(await source.refs.read("refs/heads/other")).toBe(other);
    await plane.ledger.revoke("reader");
    expect((await send("fetch",{requestId:"one"})).code).toBe("GIT_HOST_GRANT_INVALID");
    expect((await list()).hostBindings).toHaveLength(1);
    const resourceId="project:orders";
    const imported=(await send("import",{resourceId,expectedOid:before,tracking:true})).result;
    const exportRef=(revisionId:string,expectedOid:string|null)=>send("export",{resourceId,revisionId,expectedOid,includeHistory:true});
    expect((await exportRef(imported.revisionId,null)).result.mapping.oid).toBe(before);
    let draft=imported.revisionId;
    const advance=async(expectedOid:string,text:string)=>{
      const changed=await resources.write({requestId:randomUuid(),workspaceId:imported.workspaceId,
        expectedDraft:draft,changes:{"extra.txt":text},submit:false});
      draft=changed.result.revisionId;
      return (await exportRef(draft,expectedOid)).result.mapping.oid;
    };
    const next=await advance(before,"second");
    expect((await send("connect",{...write,autoFetchMinutes:2})).code).toBe("GIT_HOST_GRANT_INVALID");
    const {connectionId}=(await send("connect",write)).result;
    expect(connectionId).toBeTruthy();
    const invalid={effectId:"fake",fence:1,expiresAt:Date.now()+120000,epoch:(await ledger.status()).epoch};
    await expect(plane.invoke({resourceId:"writer",scope,requestId:invalid.effectId,expectedVersion:1,
      service:{service:"git",gitAction:"git.push",gitStep:"push",repoId,connectionId,effect:invalid},
      payload:{operation:"git.push",target:gitTarget(repoId,"git.push",login,account,url,"refs/heads/main"),
        oid:next,expectedRemoteOid:before}})).rejects.toHaveProperty("code","EXECUTION_FENCED");
    expect((await send("fetch")).code).toBe("GIT_HOST_GRANT_INVALID");
    const push={branch,oid:next,expectedRemoteOid:before};
    expect((await send("push",{...push,branch:"other"})).code).toBe("GIT_HOST_GRANT_INVALID");
    expect(await send("push",push)).toMatchObject({status:"confirmed",oid:next});
    expect(await remoteHead()).toBe(next);
    if(!production)expect(steps.filter(s=>s==="stage")).toHaveLength(2);
    else expect(await source.refs.read("refs/heads/other")).toBe(other);
    expect(await send("push",push)).toMatchObject({status:"confirmed",replay:true});
    const third=await advance(next,"third");
    drop=true;
    const last={branch,oid:third,expectedRemoteOid:next};
    const lost=await send("push",last);
    expect(lost.status).toBe("uncertain");
    expect(await remoteHead()).toBe(third);
    await node.close();
    node=makeNode();
    await node.start();
    expect(await send("push",last)).toMatchObject({status:"uncertain",replay:true});
    expect(await send("reconcile",{effectId:lost.effectId})).toMatchObject({status:"confirmed",oid:third});
    const delivered=await db.query("SELECT state FROM management_effects WHERE operation='git.push'").all();
    expect(delivered).toEqual([{state:"confirmed"},{state:"confirmed"}]);
    await plane.ledger.revoke("writer");
    expect((await send("push",last)).code).toBe("GIT_HOST_GRANT_INVALID");
    expect(calls.filter(c=>c==="push")).toHaveLength(2);
    expect(requestsMiB.length).toBeGreaterThanOrEqual(calls.length);
    expect([...new Set(requestsMiB)]).toEqual([256]);
    expect(JSON.stringify(await db.query("SELECT body FROM execution_tasks").all())).not.toContain(account);
    if(production) {
      const persisted=JSON.stringify([await list(),await db.query("SELECT * FROM management_git_repositories").all(),
        await db.query("SELECT * FROM execution_tasks").all(),await db.query("SELECT * FROM execution_hosts").all(),
        await db.query("SELECT * FROM management_intents").all()]);
      for(const item of [pat,"owner-pat","git-vault","vault://git-identity/"])expect(persisted).not.toContain(item);
    }
    if(deploy){
      const persisted=JSON.stringify([await list(),await db.query("SELECT * FROM management_git_repositories").all(),
        await db.query("SELECT * FROM execution_tasks").all(),await db.query("SELECT * FROM execution_hosts").all(),
        await db.query("SELECT * FROM management_intents").all()]);
      for(const item of [keyPath,secret,"PRIVATE KEY","git-keys",url,account])expect(persisted).not.toContain(item);
    }
  } finally {
    if(production)globalThis.fetch=originalFetch;
    await node.close();server.stop(true);await plane.close();await db.close();
    await rm(root,{recursive:true,force:true,maxRetries:4});
  }
}
