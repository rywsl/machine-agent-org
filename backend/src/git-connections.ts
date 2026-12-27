import { hostname } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { GitAuthorization,type Authorization,type GitHttp } from "./git-authorization";
import { GitProjection, gitOid, type GitEnv } from "./git-projection";
import type { GitRepository } from "./git-core/repository";
import { HttpGitTransport, type GitRemoteTransportResult } from "./git-http-transport";
import { loadSshAgentSigner, parseGitRemote, type GitAuthMaterial, type GitAuthResolver, type GitRemote, type GitSshSigner, type SshHostKeyPolicy } from "./git-credentials";
import { SshGitTransport } from "./git-core/ssh/transport";
import { deliverGitPush } from "./git-delivery";
import { resolveGitBinding, transferGit, verifyGitBinding } from "./git-host-transfer";
import type { GitBinding } from "./host-git-protocol";
import { loadRepository, saveRepository, type GitGateway, type Repository } from "./git-gateway";
import { randomUuid } from "./legacy/foundation";
import { dbNow, fingerprint, rejectManagement } from "./management-command";
import type { SecretProvider } from "./providers";
import type { AsyncStateDatabase as DB } from "./state-database";

export type Connection={
  id:string;url:string;account:string;login:"public"|"token"|"manager"|"ssh-agent"|"deploy-key"|"github-app"|"gitlab-oauth";write:boolean;expiresAt:number;
  auth?:Authorization;identityId?:string;
  hostBinding?:GitBinding;
  secretRef?:string;host?:string;autoFetchMinutes:number;nextAt:number;
};
type Input=Record<string,unknown>;
const forbidden=()=>rejectManagement("GIT_LOGIN_REQUIRED");

function sshIdentityRetryable(error:unknown):boolean {
  if(!error || typeof error!=="object")return false;
  const code="code" in error && typeof (error as {code?:unknown}).code === "string" ? (error as {code:string}).code : "";
  if(code === "GIT_SSH_AGENT_UNAVAILABLE" || code === "GIT_SSH_AGENT_FAILURE")return true;
  return code === "GIT_SSH_PROTOCOL_INVALID" && error instanceof Error
    && /user authentication failed|authentication refused|identity rejected/i.test(error.message);
}

type SshAuthMaterial = Extract<GitAuthMaterial,{kind:"ssh-key"|"ssh-agent"}>;
type ResolvedSshCredential = { material:SshAuthMaterial; signer:GitSshSigner; hostKeyPolicy:SshHostKeyPolicy };
export type GitDirectSshTransport = {
  fetch(remote:GitRemote,signer:GitSshSigner,hostKeyPolicy:SshHostKeyPolicy,cacheRoot:string,signal?:AbortSignal):Promise<GitRemoteTransportResult>;
  observe(remote:GitRemote,signer:GitSshSigner,hostKeyPolicy:SshHostKeyPolicy,ref:string,signal?:AbortSignal):Promise<string|null>;
  push(remote:GitRemote,signer:GitSshSigner,hostKeyPolicy:SshHostKeyPolicy,repository:GitRepository,ref:string,commit:string,expected:string|null,signal?:AbortSignal):Promise<{remoteOid:string;ref:string;status:"ok"}>;
};
export type GitConnectionsOptions = {
  /** Resolve only registered, explicitly authorized SSH identities. */
  sshAuthResolver?: GitAuthResolver | ((remote:GitRemote,connection:Connection)=>Promise<GitAuthMaterial[]>);
  /** Called only after a complete fetch or push effect succeeds. */
  recordSshIdentity?: (remote:GitRemote,identityId:string)=>Promise<void>;
  /** Injectable transport for fixtures and platform-specific connectors. */
  sshTransport?: GitDirectSshTransport;
};

/**
 * Git Credential Manager is retained as a readable legacy value so existing
 * rows can be migrated and revoked. It is never an executable credential
 * provider for the TypeScript Git engine.
 */
export function legacyCredentialStatus(login: Connection["login"]) {
  return login === "manager"
    ? { migrationRequired: true, credentialProvider: "git-credential-manager" as const }
    : undefined;
}

export function parseRemote(raw:unknown,login:Connection["login"],account:string) {
  if(typeof raw!=="string" || raw.length>1000 || !/^(?:https|ssh):\/\/[a-zA-Z0-9_.:@-]+\/[a-zA-Z0-9_./-]+$/.test(raw)
    || raw.includes("..") || raw.includes("/./"))rejectManagement("GIT_REMOTE_INVALID");
  const url=new URL(raw);
  const ssh=login==="ssh-agent"||login==="deploy-key";
  if(!url.hostname || url.password || url.search || url.hash || url.pathname==="/" || url.pathname.includes("//")
    || ssh && (url.protocol!=="ssh:" || url.username!==account)
    || !ssh && (url.protocol!=="https:" || url.username)) rejectManagement("GIT_REMOTE_INVALID");
  return url.href.replace(/\/$/,"");
}

/** Compatibility shape for host callers that have not yet adopted the
 * structured TypeScript transport. Native process helpers are never exposed
 * through this function. */
export function hostGitEnv(_login:"manager"|"ssh-agent",_account:string):GitEnv {
  return {};
}

export class GitConnections {
  private readonly host:string;
  readonly authorization:GitAuthorization;
  private readonly sshAuthResolver?:GitConnectionsOptions["sshAuthResolver"];
  private readonly recordSshIdentity?:GitConnectionsOptions["recordSshIdentity"];
  private readonly sshTransport:GitDirectSshTransport;
  constructor(private readonly gateway:GitGateway,private readonly secret:SecretProvider,root:string,http?:GitHttp,options:GitConnectionsOptions = {}) {
    this.host=fingerprint([process.env.MAO_EXECUTION_HOST_ID??hostname(),root]);
    this.authorization=new GitAuthorization(gateway,secret,this.host,http);
    this.sshAuthResolver=options.sshAuthResolver;
    this.recordSshIdentity=options.recordSshIdentity;
    this.sshTransport=options.sshTransport ?? new SshGitTransport({tcp:true}) as unknown as GitDirectSshTransport;
  }

  private async check(db:DB,repo:Repository,expected:Connection,write=false,locked=false) {
    if(expected.login==="manager"&&!expected.hostBinding)rejectManagement("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
    // Host service renewals take the host lock before the repository lock.
    await verifyGitBinding(this.gateway,db,repo.id,expected);
    if(locked)repo=await loadRepository(db,repo.id,true);
    if(!repo.remote || repo.remote.id!==expected.id || repo.remote.expiresAt<=await dbNow(db)
      || expected.login==="deploy-key"&&expected.hostBinding&&!expected.hostBinding.deploy
      || repo.remote.host && repo.remote.host!==this.host || write && !repo.remote.write) forbidden();
    return repo;
  }

  private async httpAuthorization(id:string,remote:Connection) {
    const token=remote.auth ? await this.authorization.access(id,remote) : remote.secretRef && await this.secret.get(remote.secretRef);
    if(!token)return forbidden();
    const account=remote.login==="github-app"?"x-access-token":remote.login==="gitlab-oauth"?"oauth2":remote.account;
    return "Basic "+Buffer.from(account+":"+token).toString("base64");
  }

  private async authMaterial(id:string,remote:Connection):Promise<GitAuthMaterial> {
    if(remote.login === "public") return {kind:"anonymous"};
    const token=remote.auth ? await this.authorization.access(id,remote) : remote.secretRef && await this.secret.get(remote.secretRef);
    if(!token)return forbidden();
    const username=remote.login === "github-app" ? "x-access-token" : remote.login === "gitlab-oauth" ? "oauth2" : remote.account;
    return {kind:"http-basic",identityId:remote.id,credential:{kind:"basic",username,secret:token}};
  }

  private async environment(id:string,remote:Connection):Promise<GitEnv> {
    // Authentication is passed as structured material to GitTransport. Keep
    // the old return shape only for source compatibility with callers that
    // still pass an environment object to GitProjection.
    if(remote.login==="manager")rejectManagement("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
    if(remote.login==="ssh-agent")rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
    if(remote.login==="token" || remote.auth) await this.httpAuthorization(id,remote);
    return {};
  }

  // Use only the repository's own HTTPS connection. A paired workstation's
  // credential manager, SSH agent and deploy keys never authorize an LFS origin.
  async lfsBatch(target:Repository,pointer:{oid:string;size:number},authorize:()=>Promise<void>) {
    const expected=target.remote;
    if(!expected || expected.hostBinding || !["public","token","github-app","gitlab-oauth"].includes(expected.login))
      return forbidden();
    await authorize();
    const current=await this.check(this.gateway.db,await loadRepository(this.gateway.db,target.id),expected);
    const remote=current.remote!;
    const repo=parseRemote(remote.url,remote.login,remote.account);
    if(remote.hostBinding || remote.login!==expected.login || repo!==expected.url || remote.account!==expected.account)return forbidden();
    const endpoint=repo+(repo.endsWith(".git")?"":".git")+"/info/lfs/objects/batch";
    const headers=new Headers({accept:"application/vnd.git-lfs+json","content-type":"application/vnd.git-lfs+json"});
    if(remote.login!=="public")headers.set("authorization",await this.httpAuthorization(target.id,remote));
    await authorize();
    await this.check(this.gateway.db,await loadRepository(this.gateway.db,target.id),remote);
    const request=this.gateway.http??((url:string,init:RequestInit)=>fetch(url,init));
    return request(endpoint,{method:"POST",headers,redirect:"error",credentials:"omit",signal:AbortSignal.timeout(30_000),
      body:JSON.stringify({operation:"download",transfers:["basic"],objects:[{oid:pointer.oid,size:pointer.size}],hash_algo:"sha256"})});
  }

  private async sshCredentials(connection:Connection) {
    const remote=parseGitRemote(connection.url);
    if(!remote || remote.protocol!=="ssh")rejectManagement("GIT_REMOTE_INVALID");
    if(!this.sshAuthResolver)rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
    const materials=(await (typeof this.sshAuthResolver === "function"
      ? this.sshAuthResolver(remote,connection)
      : this.sshAuthResolver.resolve(remote,connection.identityId))).filter((material):material is SshAuthMaterial =>
      material.kind === "ssh-key" || material.kind === "ssh-agent");
    if(!materials.length)rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
    const resolved:ResolvedSshCredential[]=[];
    for(const material of materials) {
      try {
        const signer=material.kind === "ssh-key" ? material.signer : await loadSshAgentSigner(material.agent,material.fingerprint ?? connection.identityId);
        resolved.push({material,signer,hostKeyPolicy:material.hostKeyPolicy});
      } catch {
        // An unavailable or unauthorized candidate must not block other registered identities.
      }
    }
    if(!resolved.length)rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
    return {remote,credentials:resolved};
  }

  private ensureSshTransport():GitDirectSshTransport {
    if(typeof this.sshTransport.fetch!=="function" || typeof this.sshTransport.observe!=="function" || typeof this.sshTransport.push!=="function")
      rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
    return this.sshTransport;
  }

  private async directSshFetch(repo:Repository,connection:Connection,git:GitProjection,requestId:string,verify:(tx:DB)=>Promise<void>) {
    await verify(this.gateway.db);
    const {remote,credentials}=await this.sshCredentials(connection);
    const transport=this.ensureSshTransport();
    const cacheRoot=join(this.gateway.root,"git-transport-cache",repo.id,randomUuid());
    try {
      let fetched:GitRemoteTransportResult|undefined;
      let identityId:string|undefined;
      let last:unknown;
      for(const credential of credentials) {
        const attemptRoot=join(cacheRoot,randomUuid());
        try {
          fetched=await transport.fetch(remote,credential.signer,credential.hostKeyPolicy,attemptRoot);
          identityId=credential.material.identityId;
          break;
        } catch(error) {
          last=error;
          await rm(attemptRoot,{recursive:true,force:true,maxRetries:4}).catch(()=>undefined);
          if(!sshIdentityRetryable(error))throw error;
        }
      }
      if(!fetched)throw last??new Error("GIT_TRANSPORT_UNSUPPORTED");
      if(!fetched.repository||!fetched.refs)rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
      await git.importRepository(fetched.repository,[...fetched.refs.values()]);
      for(const [sourceRef,oid] of fetched.refs) {
        const branch=sourceRef.replace(/^refs\/heads\//,"");
        if(branch===sourceRef||!branch)continue;
        await git.run(["update-ref","refs/remotes/origin/"+branch,oid,repo.refs["refs/remotes/origin/"+branch]??"0".repeat(oid.length)]);
      }
      const result=await this.gateway.publish(repo,await git.snapshot("fetch"),"git.fetch",requestId,"administrator",verify);
      if(identityId&&this.recordSshIdentity)await this.recordSshIdentity(remote,identityId);
      return result;
    } finally {
      await rm(cacheRoot,{recursive:true,force:true,maxRetries:4}).catch(()=>undefined);
      for(const credential of credentials ?? []) await credential.signer.close().catch(()=>undefined);
    }
  }

  private async configure(repo:Repository,requestId:string,data:Input,origin:string,disconnect=false) {
    const now=await dbNow(this.gateway.db);
    let next:Connection|null=null;
    let loginFlow:{url:string;cookie:string}|undefined;
    if(!disconnect) {
      const login=data.login;
      if(login!=="public" && login!=="token" && login!=="manager" && login!=="ssh-agent"&&login!=="deploy-key"
        && login!=="github-app" && login!=="gitlab-oauth")rejectManagement("GIT_LOGIN_INVALID");
      if(login==="manager" && data.hostBinding === undefined) rejectManagement("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
      const deploy=login==="deploy-key";
      if(deploy && Object.prototype.hasOwnProperty.call(data,"hostBinding") && data.hostBinding === undefined)
        rejectManagement("GIT_HOST_GRANT_INVALID");
      const boundDeploy=deploy&&data.hostBinding!==undefined;
      if(deploy && !boundDeploy && (typeof data.url !== "string" || typeof data.account !== "string"))
        rejectManagement("GIT_HOST_GRANT_INVALID");
      const deployKeys=boundDeploy
        ? ["repoId","requestId","login","write","hostBinding","ttlSeconds","autoFetchMinutes"]
        : ["repoId","requestId","login","write","hostBinding","ttlSeconds","autoFetchMinutes","url","account","identityId"];
      if(deploy&&Object.keys(data).some(k=>!deployKeys.includes(k)))
        rejectManagement("GIT_HOST_GRANT_INVALID");
      const account=boundDeploy?"":login==="public"?"public":data.account;
      if(typeof account!=="string" || !boundDeploy&&!/^[a-zA-Z0-9][a-zA-Z0-9_.@+-]{0,127}$/.test(account))rejectManagement("GIT_LOGIN_INVALID");
      const url=boundDeploy?"":parseRemote(data.url,login,account);
      const autoFetchMinutes=Number(data.autoFetchMinutes??0);
      const ttl=Number(data.ttlSeconds??86400);
      if(!Number.isInteger(autoFetchMinutes)||autoFetchMinutes<0||autoFetchMinutes>10080
        || !Number.isInteger(ttl) || ttl<60 || ttl>31_536_000)rejectManagement("GIT_GRANT_INVALID");
      const host=data.hostBinding===undefined&&(login==="manager"||login==="ssh-agent")?this.host:null;
      next={id:randomUuid(),url,login,account,write:data.write===true && login!=="public",autoFetchMinutes,
        nextAt:now+autoFetchMinutes*60_000,expiresAt:now+ttl*1000,...(host && {host}),
        ...(typeof data.identityId === "string" && {identityId:data.identityId})};
      if(data.hostBinding!==undefined)next.hostBinding=await resolveGitBinding(this.gateway,repo.id,next,data.hostBinding);
      if(login==="token") {
        if(typeof data.token!=="string" || !/^[!-~]{1,8192}$/.test(data.token))rejectManagement("GIT_LOGIN_INVALID");
        next.secretRef="vault://secret/"+randomUuid();
        await this.secret.put(next.secretRef,data.token);
      }
      if(login==="github-app" || login==="gitlab-oauth")loginFlow=await this.authorization.prepare(repo.id,next,data,origin);
    }
    const outcome=await this.gateway.ledger.run({actor:"administrator",operation:disconnect?"git.disconnect":"git.connect",
      scope:"git:"+repo.id,requestId,input:{account:next?.account??null,url:next?.url??null,login:next?.login??null,
        write:next?.write??false,minutes:next?.autoFetchMinutes??0,ttl:data.ttlSeconds??86400,
        ...(next?.hostBinding&&{hostBinding:next.hostBinding}),
        credential:fingerprint([data.token??null,data.clientId??null,data.privateKey??null,data.installationId??null,data.repositoryId??null,next?.host??null,next?.identityId??null])}},
      async({db})=>{
        const current=await loadRepository(db,repo.id,true);
        if(current.generation!==repo.generation)rejectManagement("GIT_REF_MOVED");
        await saveRepository(db,{...current,remote:next});
        return {result:{connectionId:next?.id??null}};
      },async tx=>{if(next?.hostBinding)await verifyGitBinding(this.gateway,tx,repo.id,next);});
    const old=outcome.replay?next?.secretRef:repo.remote?.secretRef;
    if(old)await this.secret.delete(old).catch(()=>false);
    return loginFlow?.url && !outcome.replay ? {...outcome,authorizeUrl:loginFlow.url,cookie:loginFlow.cookie} : outcome;
  }

  async manage(op:string,repo:Repository,requestId:string,data:Input,origin:string) {
    if(op==="connect"||op==="disconnect")return this.configure(repo,requestId,data,origin,op==="disconnect");
    if(!["fetch","push","reconcile","authorize"].includes(op))rejectManagement("GIT_REQUEST_INVALID");
    const connection=repo.remote;
    if(!connection)return forbidden();
    const {ledger,db,blob}=this.gateway;
    await this.check(db,repo,connection,op==="push");
    const verify=async(tx:DB)=>{await this.check(tx,repo,connection,op==="push",true);};
    if(op==="authorize") {
      if(!connection.auth)return forbidden();
      await this.authorization.access(repo.id,connection);
      const current=await loadRepository(db,repo.id);
      await this.check(db,current,connection);
      return {connectionId:connection.id,status:current.remote!.auth!.status,accessExpiry:current.remote!.auth!.accessExpiry};
    }
    return GitProjection.with(blob,{bundleRef:repo.bundleRef,refs:repo.refs},async git=>{
      if(connection.hostBinding)return transferGit(this.gateway,git,repo,connection,op,requestId,data,verify);
      if(connection.login === "ssh-agent" || connection.login === "deploy-key") {
        if(op === "fetch") return this.directSshFetch(repo,connection,git,requestId,verify);
        const {remote,credentials}=await this.sshCredentials(connection);
        const transport=this.ensureSshTransport();
        let selected:ResolvedSshCredential|undefined;
        const choose=async(branch:string) => {
          let last:unknown;
          for(const credential of credentials) {
            try {
              const oid=await transport.observe(remote,credential.signer,credential.hostKeyPolicy,branch);
              selected=credential;
              return oid;
            } catch(error) { last=error; }
            if(last&&!sshIdentityRetryable(last))throw last;
          }
          throw last??new Error("GIT_TRANSPORT_UNSUPPORTED");
        };
        try {
          const result=await deliverGitPush(this.gateway.resources,repo,connection,op as "push"|"reconcile",requestId,data,verify,{
            observe: branch => choose(branch),
            includes: async (ancestor,commit) => git.repository.isAncestor(ancestor,commit).catch(() => false),
            send: async (branch,commit,expected) => {
              if(!selected) {
                await choose(branch);
              }
              if(!selected)rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
              await transport.push(remote,selected.signer,selected.hostKeyPolicy,git.repository,branch,commit,expected);
            },
          });
          if(selected&&this.recordSshIdentity&&result?.status === "confirmed") await this.recordSshIdentity(remote,selected.material.identityId);
          return result;
        } finally {
          for(const credential of credentials) await credential.signer.close().catch(()=>undefined);
        }
      }
      if(op==="fetch") {
        await verify(db);
        const cacheRoot=join(this.gateway.root,"git-transport-cache",repo.id,randomUuid());
        try {
          const auth=await this.authMaterial(repo.id,connection);
          const fetched=await new HttpGitTransport(this.gateway.http??fetch).fetch(connection.url,auth,cacheRoot);
          if(!fetched.repository||!fetched.refs)rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
          await git.importRepository(fetched.repository,[...fetched.refs.values()]);
          for(const [sourceRef,oid] of fetched.refs) {
            const branch=sourceRef.replace(/^refs\/heads\//,"");
            if(branch===sourceRef||!branch)continue;
            await git.run(["update-ref","refs/remotes/origin/"+branch,oid,repo.refs["refs/remotes/origin/"+branch]??"0".repeat(40)]);
          }
          return this.gateway.publish(repo,await git.snapshot("fetch"),"git.fetch",requestId,"administrator",verify);
        } finally {
          await rm(cacheRoot,{recursive:true,force:true,maxRetries:4}).catch(()=>undefined);
        }
      }
      const auth=await this.authMaterial(repo.id,connection);
      const transport=new HttpGitTransport(this.gateway.http??fetch);
      return deliverGitPush(this.gateway.resources,repo,connection,op as "push"|"reconcile",requestId,data,verify,{
        observe: branch => transport.observe(connection.url,auth,branch),
        includes: async (ancestor,commit) => git.repository.isAncestor(ancestor,commit).catch(() => false),
        send: async (branch,commit,expected) => { await transport.push(connection.url,auth,git.repository,branch,commit,expected); },
      });
    });
  }

  async syncDue() {
    const {db,ledger}=this.gateway;
    for(const row of await db.query("SELECT repo_id FROM management_git_repositories WHERE remote_json IS NOT NULL").all()) {
      const repo=await loadRepository(db,row.repo_id);
      const remote=repo.remote;
      const now=await dbNow(db);
      if(!remote?.autoFetchMinutes || remote.nextAt>now || remote.expiresAt<=now || remote.host && remote.host!==this.host)continue;
      if(remote.hostBinding&&!await verifyGitBinding(this.gateway,db,repo.id,remote).then(()=>true,()=>false))continue;
      const request=fingerprint([remote.id,remote.nextAt]);
      const claimed=await ledger.run({actor:"scheduler",operation:"git.poll",scope:"git:"+repo.id,requestId:request,input:{id:remote.id}},
        async ctx=>{
          const current=await this.check(ctx.db,repo,remote,false,true);
          if(current.remote!.nextAt!==remote.nextAt)return {result:false};
          current.remote!.nextAt=ctx.now+remote.autoFetchMinutes*60_000;
          await saveRepository(ctx.db,current);
          return {result:true};
        });
      if(!claimed.replay && claimed.result)await this.manage("fetch",await loadRepository(db,repo.id),request+"-fetch",{},"").catch(()=>{
        console.warn("Git tracking fetch failed for repository",repo.id);
      });
    }
  }
}
