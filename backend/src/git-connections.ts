import { hostname } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { GitAuthorization,type Authorization,type GitHttp } from "./git-authorization";
import { GitProjection } from "./git-projection";
import type { GitRepository } from "./git-core/repository";
import { HttpGitTransport, type GitRemoteTransportResult } from "./git-http-transport";
import { loadSshAgentSigner, parseGitRemote, type GitAuthMaterial, type GitAuthResolver, type GitRemote, type GitSshSigner, type SshHostKeyPolicy } from "./git-credentials";
import { SshGitTransport } from "./git-core/ssh/transport";
import { openGitSshCredential, validateGitSshIdentity, validateGitSshPin, validSshFingerprint, type GitSshPolicy } from "./git-ssh-policy";
import { deliverGitPush } from "./git-delivery";
import { resolveGitBinding, transferGit, verifyGitBinding } from "./git-host-transfer";
import type { GitBinding } from "./host-git-protocol";
import { loadRepository, saveRepository, type GitGateway, type Repository } from "./git-gateway";
import { randomUuid } from "./legacy/foundation";
import { dbNow, fingerprint, lockSuffix, rejectManagement, requiredId, writeTransaction } from "./management-command";
import { upsert } from "./sql";
import type { SecretProvider } from "./providers";
import type { AsyncStateDatabase as DB } from "./state-database";

export type Connection={
  id:string;url:string;account:string;login:"public"|"token"|"manager"|"ssh-agent"|"deploy-key"|"github-app"|"gitlab-oauth";write:boolean;expiresAt:number;
  auth?:Authorization;identityId?:string;
  sshPolicy?: GitSshPolicy;
  sshRevoked?: boolean;
  hostBinding?:GitBinding;
  secretRef?:string;host?:string;autoFetchMinutes:number;nextAt:number;
};
type Input=Record<string,unknown>;
const forbidden=()=>rejectManagement("GIT_LOGIN_REQUIRED");
const sshMatchKey=(policy:GitSshPolicy)=>"ssh:"+fingerprint([policy.connectionId,policy.policyId,policy.remote]);

function sshIdentityRetryable(error:unknown):boolean {
  if(!error || typeof error!=="object")return false;
  const code="code" in error && typeof (error as {code?:unknown}).code === "string" ? (error as {code:string}).code : "";
  if(code === "GIT_SSH_AGENT_UNAVAILABLE" || code === "GIT_SSH_AGENT_FAILURE")return true;
  return code === "GIT_SSH_PROTOCOL_INVALID" && error instanceof Error
    && /user authentication failed|authentication refused|identity rejected/i.test(error.message);
}

type SshAuthMaterial = Extract<GitAuthMaterial,{kind:"ssh-key"|"ssh-agent"}>;
type ResolvedSshCredential = { identityId:string; signer:GitSshSigner; hostKeyPolicy:SshHostKeyPolicy };
export type GitDirectSshTransport = {
  fetch(remote:GitRemote,signer:GitSshSigner,hostKeyPolicy:SshHostKeyPolicy,cacheRoot:string,signal?:AbortSignal):Promise<GitRemoteTransportResult>;
  observe(remote:GitRemote,signer:GitSshSigner,hostKeyPolicy:SshHostKeyPolicy,ref:string,signal?:AbortSignal):Promise<string|null>;
  push(remote:GitRemote,signer:GitSshSigner,hostKeyPolicy:SshHostKeyPolicy,repository:GitRepository,ref:string,commit:string,expected:string|null,signal?:AbortSignal,authorize?:()=>Promise<void>):Promise<{remoteOid:string;ref:string;status:"ok"}>;
};
export type GitConnectionsOptions = {
  /** Host-owned absolute Unix socket or local Windows named pipe. Never supplied by a Git request. */
  sshAgentPath?: string;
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
  let url:URL;
  try {url=new URL(raw);} catch {return rejectManagement("GIT_REMOTE_INVALID");}
  const ssh=login==="ssh-agent"||login==="deploy-key";
  if(!url.hostname || url.password || url.search || url.hash || url.pathname==="/" || url.pathname.includes("//")
    || ssh && (url.protocol!=="ssh:" || url.username!==account || !parseGitRemote(raw))
    || !ssh && (url.protocol!=="https:" || url.username)) rejectManagement("GIT_REMOTE_INVALID");
  return url.href.replace(/\/$/,"");
}

async function importTrackingRefs(repo:Repository,git:GitProjection,fetched:GitRemoteTransportResult) {
  if(!fetched.repository||!fetched.refs)rejectManagement("GIT_TRANSPORT_UNSUPPORTED");
  await git.importRepository(fetched.repository,[...fetched.refs.values()]);
  const updates=[];
  for(const [sourceRef,next] of fetched.refs) {
    if(!sourceRef.startsWith("refs/heads/")) continue;
    const ref="refs/remotes/origin/"+sourceRef.slice("refs/heads/".length);
    updates.push({ref,next,expected:repo.refs[ref]??null});
  }
  await git.repository.refs.transact(updates);
}

export class GitConnections {
  private readonly host:string;
  readonly authorization:GitAuthorization;
  private readonly sshAuthResolver?:GitConnectionsOptions["sshAuthResolver"];
  private readonly recordSshIdentity?:GitConnectionsOptions["recordSshIdentity"];
  private readonly sshTransport:GitDirectSshTransport;
  private readonly sshAgentPath?:string;
  constructor(private readonly gateway:GitGateway,private readonly secret:SecretProvider,root:string,http?:GitHttp,options:GitConnectionsOptions = {}) {
    this.host=fingerprint([process.env.MAO_EXECUTION_HOST_ID??hostname(),root]);
    this.authorization=new GitAuthorization(gateway,secret,this.host,http);
    this.sshAuthResolver=options.sshAuthResolver;
    this.recordSshIdentity=options.recordSshIdentity;
    this.sshTransport=options.sshTransport ?? new SshGitTransport({tcp:true});
    this.sshAgentPath=options.sshAgentPath;
  }

  private async check(db:DB,repo:Repository,expected:Connection,write=false,locked=false) {
    if(expected.login==="manager")rejectManagement("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
    // Host service renewals take the host lock before the repository lock.
    await verifyGitBinding(this.gateway,db,repo.id,expected);
    if(locked)repo=await loadRepository(db,repo.id,true);
    const now=await dbNow(db);
    if(!repo.remote || repo.remote.id!==expected.id || repo.remote.expiresAt<=now
      || repo.remote.sshRevoked || repo.remote.sshPolicy?.policyId!==expected.sshPolicy?.policyId
      || repo.remote.sshPolicy && (!(repo.remote.sshPolicy.expiresAt>now) || repo.remote.sshPolicy.connectionId!==expected.id
        || repo.remote.login!==expected.login || repo.remote.url!==expected.url || repo.remote.account!==expected.account)
      || expected.login==="deploy-key"&&expected.hostBinding&&!expected.hostBinding.deploy
      || repo.remote.host && repo.remote.host!==this.host || write && !repo.remote.write) return forbidden();
    if(this.usesIdentity(expected) && (repo.remote.identityId!==expected.identityId || repo.remote.url!==expected.url
      || repo.remote.account!==expected.account || !await this.identityEnabled(db,expected,locked))) return forbidden();
    return repo;
  }

  private usesIdentity(remote:Connection) {
    return remote.login==="token" && !!remote.identityId && !remote.hostBinding && !remote.secretRef;
  }

  private async identityEnabled(db:DB,remote:Connection,locked=false) {
    const row=await db.query<{account:string;provider:string}>("SELECT account,provider FROM management_git_identities WHERE id=? AND host=? AND enabled=1"+(locked?lockSuffix(db):""))
      .get(remote.identityId,new URL(remote.url).host.toLowerCase());
    return !!row && (row.provider==="gitlab"&&!row.account?"oauth2":row.account)===remote.account;
  }

  private async identityMaterial(url:string,identityId:string) {
    const [material]=await this.gateway.identities.authMaterials(url,identityId);
    if(material?.kind!=="http-basic" || material.identityId!==identityId || !material.credential.username) return forbidden();
    return material;
  }

  private async authMaterial(id:string,remote:Connection):Promise<GitAuthMaterial> {
    if(remote.login === "public") return {kind:"anonymous"};
    if(this.usesIdentity(remote)) {
      const material=await this.identityMaterial(remote.url,remote.identityId!);
      if(material.credential.username!==remote.account) return forbidden();
      return material;
    }
    const token=remote.auth ? await this.authorization.access(id,remote) : remote.secretRef && await this.secret.get(remote.secretRef);
    if(!token)return forbidden();
    const username=remote.login === "github-app" ? "x-access-token" : remote.login === "gitlab-oauth" ? "oauth2" : remote.account;
    return {kind:"http-basic",origin:new URL(remote.url).origin,identityId:remote.id,credential:{kind:"basic",username,secret:token}};
  }

  // Use only the repository's own HTTPS connection. A paired workstation's
  // credential manager, SSH agent and deploy keys never authorize an LFS origin.
  async lfsBatch(target:Repository,pointer:{oid:string;size:number},authorize:()=>Promise<void>) {
    const expected=target.remote;
    if(expected?.login==="manager")rejectManagement("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
    if(!expected || expected.hostBinding || !["public","token","github-app","gitlab-oauth"].includes(expected.login))
      return forbidden();
    await authorize();
    const current=await this.check(this.gateway.db,await loadRepository(this.gateway.db,target.id),expected);
    const remote=current.remote!;
    const repo=parseRemote(remote.url,remote.login,remote.account);
    if(remote.hostBinding || remote.login!==expected.login || repo!==expected.url || remote.account!==expected.account)return forbidden();
    const endpoint=repo+(repo.endsWith(".git")?"":".git")+"/info/lfs/objects/batch";
    const headers=new Headers({accept:"application/vnd.git-lfs+json","content-type":"application/vnd.git-lfs+json"});
    if(remote.login!=="public") {
      const material=await this.authMaterial(target.id,remote);
      if(material.kind!=="http-basic")return forbidden();
      headers.set("authorization","Basic "+Buffer.from(material.credential.username+":"+material.credential.secret).toString("base64"));
    }
    await authorize();
    await this.check(this.gateway.db,await loadRepository(this.gateway.db,target.id),remote);
    const request=this.gateway.http??((url:string,init:RequestInit)=>fetch(url,init));
    return request(endpoint,{method:"POST",headers,redirect:"error",credentials:"omit",signal:AbortSignal.timeout(30_000),
      body:JSON.stringify({operation:"download",transfers:["basic"],objects:[{oid:pointer.oid,size:pointer.size}],hash_algo:"sha256"})});
  }

  /** Pins and allowed fingerprints are part of the repository connection.
   * Replacing it drops the grant. Existing backup and migration rules clear
   * or expire the same record, including any Vault passphrase reference. */
  private async configureSshPolicy(repo:Repository,requestId:string,data:Input,revoke:boolean) {
    const connection=repo.remote;
    if(!connection || connection.hostBinding || connection.login!=="deploy-key" && connection.login!=="ssh-agent"
      || connection.id!==data.connectionId || connection.host && connection.host!==this.host) return forbidden();
    const remote=parseGitRemote(connection.url);
    if(!remote || remote.protocol!=="ssh" || remote.user!==connection.account)rejectManagement("GIT_REMOTE_INVALID");
    const keys=["repoId","requestId","connectionId","expectedPolicyId"];
    if(!revoke)keys.push("pin","identities","ttlSeconds","passphrase");
    if(Object.keys(data).some(key=>!keys.includes(key)))rejectManagement("GIT_GRANT_INVALID");
    const expected=data.expectedPolicyId===null&&!revoke ? null : requiredId(data.expectedPolicyId);
    let policy:GitSshPolicy|undefined;
    const ttl=data.ttlSeconds??31_536_000;
    const password=data.passphrase;
    if(!revoke) {
      if(typeof ttl!=="number" || !Number.isSafeInteger(ttl) || ttl<1 || ttl>31_536_000
        || password!==undefined && (connection.login!=="deploy-key" || typeof password!=="string" || !password || password.length>8192))
        rejectManagement("GIT_GRANT_INVALID");
      const pin=validateGitSshPin(remote,data.pin);
      if(!Array.isArray(data.identities) || data.identities.length<1 || data.identities.length>16
        || connection.login==="deploy-key" && data.identities.length!==1)rejectManagement("GIT_IDENTITY_INVALID");
      const identities=data.identities.map(validateGitSshIdentity);
      const ids=new Set(identities.map(item=>item.identityId));
      if(ids.size!==identities.length || new Set(identities.map(item=>item.fingerprint)).size!==identities.length
        || connection.identityId && !identities.some(item=>item.identityId===connection.identityId || item.fingerprint===connection.identityId))
        rejectManagement("GIT_IDENTITY_INVALID");
      policy={policyId:randomUuid(),connectionId:connection.id,remote:remote.canonical,pin,identities,expiresAt:0};
    }
    const command={actor:"administrator",scope:"git:"+repo.id,requestId,operation:revoke?"git.ssh-revoke":"git.ssh-policy",
      input:{connectionId:connection.id,expected,pin:policy?.pin??null,identities:policy?.identities??null,ttl,
        passphrase:password===undefined?null:fingerprint(password)}};
    type Receipt={connectionId:string;policyId:string|null;expiresAt:number|null};
    const replay=await this.gateway.ledger.replay<Receipt>(command);
    if(replay)return replay;
    if((connection.sshPolicy?.policyId??null)!==expected)rejectManagement("GIT_REF_MOVED");
    if(policy && connection.login==="deploy-key") {
      const {signer}=await openGitSshCredential({root:this.gateway.root,repoId:repo.id,remote,login:connection.login,
        identity:policy.identities[0],pin:policy.pin,passphrase:typeof password==="string"?password:undefined,
        authorize:async()=>{if(connection.expiresAt<=await dbNow(this.gateway.db))forbidden();}});
      await signer.close();
    }
    // Each competing request stages a unique Vault entry. A failed CAS or
    // concurrent replay must not remove the winning request's credential.
    const nextSecret=typeof password==="string"?"vault://secret/"+randomUuid():undefined;
    let discard=nextSecret;
    try {
      if(nextSecret && typeof password==="string")await this.secret.put(nextSecret,password);
      const receipt=await this.gateway.ledger.run<Receipt>(command,async({db,now})=>{
        const current=await loadRepository(db,repo.id,true);
        const target=current.remote;
        if(!target || target.id!==connection.id || target.url!==connection.url || target.login!==connection.login
          || target.hostBinding || target.host && target.host!==this.host || !revoke && target.expiresAt<=now) return forbidden();
        if((target.sshPolicy?.policyId??null)!==expected)rejectManagement("GIT_REF_MOVED");
        if(target.sshPolicy)await db.query("DELETE FROM management_git_identity_matches WHERE remote_key=?").run(sshMatchKey(target.sshPolicy));
        delete target.secretRef;
        if(policy) {
          policy.expiresAt=Math.min(target.expiresAt,now+Number(ttl)*1000);
          target.host=this.host;
          target.sshPolicy=policy;
          delete target.sshRevoked;
          if(nextSecret)target.secretRef=nextSecret;
        } else {
          delete target.sshPolicy;
          target.sshRevoked=true;
        }
        await saveRepository(db,current);
        return {result:{connectionId:target.id,policyId:policy?.policyId??null,expiresAt:policy?.expiresAt??null}};
      });
      if(!receipt.replay) discard=connection.secretRef;
      return receipt;
    } finally {
      if(discard)await this.secret.delete(discard).catch(()=>false);
    }
  }

  private async recordSshSuccess(repo:Repository,connection:Connection,remote:GitRemote,identityId:string) {
    const policy=connection.sshPolicy;
    if(policy) {
      await writeTransaction(this.gateway.db,async db=>{
        await this.gateway.ledger.authority(db);
        const current=(await loadRepository(db,repo.id,true)).remote;
        const now=await dbNow(db);
        if(!current || current.id!==connection.id || current.sshPolicy?.policyId!==policy.policyId
          || current.sshPolicy.expiresAt<=now || current.expiresAt<=now || current.sshRevoked)return;
        await db.query(upsert(db.dialect??"sqlite","management_git_identity_matches",
          ["remote_key","identity_id","last_used_at"],["remote_key"],["identity_id","last_used_at"]))
          .run(sshMatchKey(policy),identityId,now);
      });
    }
    await this.recordSshIdentity?.(remote,identityId);
  }

  private async sshCredentials(repo:Repository,connection:Connection,verify:(tx:DB)=>Promise<void>) {
    const remote=parseGitRemote(connection.url);
    if(!remote || remote.protocol!=="ssh" || remote.user!==connection.account)rejectManagement("GIT_REMOTE_INVALID");
    const policy=connection.sshPolicy;
    if(policy) {
      const login=connection.login;
      if(login!=="deploy-key" && login!=="ssh-agent" || policy.remote!==remote.canonical
        || policy.connectionId!==connection.id || connection.host!==this.host) return forbidden();
      const authorize=async()=>{
        await this.gateway.ledger.authority(this.gateway.db);
        await verify(this.gateway.db);
      };
      await authorize();
      validateGitSshPin(remote,policy.pin);
      const identities=policy.identities.map(validateGitSshIdentity);
      const cached=await this.gateway.db.query("SELECT identity_id FROM management_git_identity_matches WHERE remote_key=?")
        .get(sshMatchKey(policy));
      const allowed=connection.identityId ? identities.filter(item=>item.identityId===connection.identityId || item.fingerprint===connection.identityId)
        : identities.sort((a,b)=>Number(b.identityId===cached?.identity_id)-Number(a.identityId===cached?.identity_id));
      if(!allowed.length || login==="deploy-key" && allowed.length!==1) return forbidden();
      const passphrase=connection.secretRef ? await this.secret.get(connection.secretRef) : undefined;
      if(connection.secretRef && !passphrase)rejectManagement("GIT_DEPLOY_KEY_LOCKED");
      const credentials:ResolvedSshCredential[]=[];
      let failure:unknown;
      try {
        for(const identity of allowed) {
          try {
            const opened=await openGitSshCredential({root:this.gateway.root,repoId:repo.id,remote,login,identity,
              pin:policy.pin,agentPath:this.sshAgentPath,passphrase,authorize});
            credentials.push({...opened,identityId:identity.identityId});
          } catch(error) {
            if(!sshIdentityRetryable(error))throw error;
            failure=error;
          }
        }
        if(!credentials.length)throw failure;
        return {remote,credentials};
      } catch(error) {
        for(const credential of credentials)await credential.signer.close().catch(()=>undefined);
        throw error;
      }
    }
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
        resolved.push({identityId:material.identityId,signer,hostKeyPolicy:material.hostKeyPolicy});
      } catch {
        if(material.kind==="ssh-agent")await material.agent.close().catch(()=>undefined);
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
    const transport=this.ensureSshTransport();
    const {remote,credentials}=await this.sshCredentials(repo,connection,verify);
    const cacheRoot=join(this.gateway.root,"git-transport-cache",repo.id,randomUuid());
    try {
      let fetched:GitRemoteTransportResult|undefined;
      let identityId:string|undefined;
      let last:unknown;
      for(const credential of credentials) {
        const attemptRoot=join(cacheRoot,randomUuid());
        try {
          fetched=await transport.fetch(remote,credential.signer,credential.hostKeyPolicy,attemptRoot);
          identityId=credential.identityId;
          break;
        } catch(error) {
          last=error;
          await rm(attemptRoot,{recursive:true,force:true,maxRetries:4}).catch(()=>undefined);
          if(!sshIdentityRetryable(error))throw error;
        }
      }
      if(!fetched)throw last??new Error("GIT_TRANSPORT_UNSUPPORTED");
      await importTrackingRefs(repo,git,fetched);
      const result=await this.gateway.publish(repo,await git.snapshot("fetch"),"git.fetch",requestId,"administrator",verify);
      if(identityId&&!result.replay)await this.recordSshSuccess(repo,connection,remote,identityId);
      return result;
    } finally {
      await rm(cacheRoot,{recursive:true,force:true,maxRetries:4}).catch(()=>undefined);
      for(const credential of credentials ?? []) await credential.signer.close().catch(()=>undefined);
    }
  }

  /** Replace only the inspected legacy connection. Never copy an identity's token or move a worker login to the control plane. */
  private async migrate(repo:Repository,requestId:string,data:Input) {
    const connectionId=requiredId(data.connectionId);
    const identityId=data.identityId===undefined?null:requiredId(data.identityId);
    if(Object.keys(data).some(key=>!["requestId","repoId","connectionId","identityId","hostBinding"].includes(key))
      || !!identityId===(data.hostBinding!==undefined))rejectManagement("GIT_GRANT_INVALID");
    const command={scope:"git:"+repo.id,operation:"git.migrate",actor:"administrator",requestId,
      input:{connectionId,identityId,hostBinding:data.hostBinding??null}};
    const replay=await this.gateway.ledger.replay<{connectionId:string}>(command);
    if(replay)return replay;
    const old=repo.remote;
    if(!old || old.id!==connectionId || old.login!=="manager")rejectManagement("GIT_REF_MOVED");
    if(old.host && old.host!==this.host || old.expiresAt<=await dbNow(this.gateway.db))return forbidden();
    const next:Connection={id:randomUuid(),login:"token",url:parseRemote(old.url,"token",old.account),
      account:old.account,write:old.write,expiresAt:old.expiresAt,nextAt:old.nextAt,autoFetchMinutes:old.autoFetchMinutes};
    if(old.hostBinding) {
      if(identityId)rejectManagement("GIT_HOST_GRANT_INVALID");
      const binding=await resolveGitBinding(this.gateway,repo.id,next,data.hostBinding);
      for(const field of ["hostId","scope","action","branch"] as const) {
        if(binding[field]!==old.hostBinding[field])rejectManagement("GIT_HOST_GRANT_INVALID");
      }
      next.hostBinding=binding;
    } else {
      if(!identityId)rejectManagement("GIT_HOST_GRANT_INVALID");
      const material=await this.identityMaterial(next.url,identityId);
      next.identityId=identityId;
      next.account=material.credential.username!;
      if(old.host)next.host=old.host;
    }
    return this.gateway.ledger.run(command,async({db,now})=>{
      const current=await loadRepository(db,repo.id,true);
      if(current.generation!==repo.generation || current.remote?.id!==connectionId || current.remote.login!=="manager")
        rejectManagement("GIT_REF_MOVED");
      if(next.expiresAt<=now || identityId && !await this.identityEnabled(db,next,true))return forbidden();
      await saveRepository(db,{...current,remote:next});
      return {result:{connectionId:next.id},evidence:{replaced:connectionId,login:next.login}};
    },async tx=>{if(next.hostBinding)await verifyGitBinding(this.gateway,tx,repo.id,next);});
  }

  private async configure(repo:Repository,requestId:string,data:Input,origin:string,disconnect=false) {
    const now=await dbNow(this.gateway.db);
    let next:Connection|null=null;
    let loginFlow:{url:string;cookie:string}|undefined;
    if(!disconnect) {
      const login=data.login;
      if(login!=="public" && login!=="token" && login!=="manager" && login!=="ssh-agent"&&login!=="deploy-key"
        && login!=="github-app" && login!=="gitlab-oauth")rejectManagement("GIT_LOGIN_INVALID");
      if(login==="manager")rejectManagement("GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
      const deploy=login==="deploy-key";
      if(deploy && Object.prototype.hasOwnProperty.call(data,"hostBinding") && data.hostBinding === undefined)
        rejectManagement("GIT_HOST_GRANT_INVALID");
      const boundDeploy=deploy&&data.hostBinding!==undefined;
      if(deploy && !boundDeploy && (typeof data.url !== "string" || typeof data.account !== "string"))
        rejectManagement("GIT_HOST_GRANT_INVALID");
      const deployKeys=boundDeploy
        ? ["repoId","requestId","login","write","hostBinding","ttlSeconds","autoFetchMinutes"]
        : ["repoId","requestId","login","write","hostBinding","ttlSeconds","autoFetchMinutes","url","account","identityId"];
      if((deploy||login==="ssh-agent"||data.hostBinding!==undefined)&&Object.keys(data).some(k=>!deployKeys.includes(k)))
        rejectManagement("GIT_HOST_GRANT_INVALID");
      if((deploy||login==="ssh-agent") && data.identityId!==undefined && !validSshFingerprint(data.identityId))requiredId(data.identityId);
      const account=boundDeploy?"":login==="public"?"public":data.account;
      if(typeof account!=="string" || !boundDeploy&&!/^[a-zA-Z0-9][a-zA-Z0-9_.@+-]{0,127}$/.test(account))rejectManagement("GIT_LOGIN_INVALID");
      const url=boundDeploy?"":parseRemote(data.url,login,account);
      const autoFetchMinutes=Number(data.autoFetchMinutes??0);
      const ttl=Number(data.ttlSeconds??86400);
      if(!Number.isInteger(autoFetchMinutes)||autoFetchMinutes<0||autoFetchMinutes>10080
        || !Number.isInteger(ttl) || ttl<60 || ttl>31_536_000)rejectManagement("GIT_GRANT_INVALID");
      const host=data.hostBinding===undefined&&login==="ssh-agent"?this.host:null;
      next={id:randomUuid(),url,login,account,write:data.write===true && login!=="public",autoFetchMinutes,
        nextAt:now+autoFetchMinutes*60_000,expiresAt:now+ttl*1000,...(host && {host}),
        ...(typeof data.identityId === "string" && {identityId:data.identityId})};
      if(data.hostBinding!==undefined)next.hostBinding=await resolveGitBinding(this.gateway,repo.id,next,data.hostBinding);
      if(login==="token" && !next.hostBinding) {
        if(typeof data.token!=="string" || !/^[!-~]{1,8192}$/.test(data.token))rejectManagement("GIT_LOGIN_INVALID");
        next.secretRef="vault://secret/"+randomUuid();
        await this.secret.put(next.secretRef,data.token);
      }
      if(login==="github-app" || login==="gitlab-oauth")loginFlow=await this.authorization.prepare(repo.id,next,data,origin);
    }
    const outcome=await this.gateway.ledger.run({actor:"administrator",operation:disconnect?"git.disconnect":"git.connect",
      scope:"git:"+repo.id,requestId,input:{account:next?.account??null,url:next?.url??null,login:next?.login??null,
        ...(disconnect && data.connectionId!==undefined && {connectionId:requiredId(data.connectionId)}),
        write:next?.write??false,minutes:next?.autoFetchMinutes??0,ttl:data.ttlSeconds??86400,
        ...(next?.hostBinding&&{hostBinding:next.hostBinding}),
        credential:fingerprint([data.token??null,data.clientId??null,data.privateKey??null,data.installationId??null,data.repositoryId??null,next?.host??null,next?.identityId??null])}},
      async({db})=>{
        const current=await loadRepository(db,repo.id,true);
        if(current.generation!==repo.generation || disconnect && data.connectionId!==undefined && current.remote?.id!==data.connectionId)
          rejectManagement("GIT_REF_MOVED");
        if(current.remote?.sshPolicy)await db.query("DELETE FROM management_git_identity_matches WHERE remote_key=?").run(sshMatchKey(current.remote.sshPolicy));
        await saveRepository(db,{...current,remote:next});
        return {result:{connectionId:next?.id??null}};
      },async tx=>{if(next?.hostBinding)await verifyGitBinding(this.gateway,tx,repo.id,next);});
    const old=outcome.replay?next?.secretRef:repo.remote?.secretRef;
    if(old)await this.secret.delete(old).catch(()=>false);
    return loginFlow?.url && !outcome.replay ? {...outcome,authorizeUrl:loginFlow.url,cookie:loginFlow.cookie} : outcome;
  }

  async manage(op:string,repo:Repository,requestId:string,data:Input,origin:string) {
    if(op==="migrate")return this.migrate(repo,requestId,data);
    if(op==="connect"||op==="disconnect")return this.configure(repo,requestId,data,origin,op==="disconnect");
    if(op==="ssh-policy" || op==="ssh-revoke")return this.configureSshPolicy(repo,requestId,data,op==="ssh-revoke");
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
    return GitProjection.with(blob,repo,async git=>{
      if(connection.hostBinding)return transferGit(this.gateway,git,repo,connection,op,requestId,data,verify);
      if(connection.login === "ssh-agent" || connection.login === "deploy-key") {
        if(op === "fetch") return this.directSshFetch(repo,connection,git,requestId,verify);
        const transport=this.ensureSshTransport();
        const {remote,credentials}=await this.sshCredentials(repo,connection,verify);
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
              await transport.push(remote,selected.signer,selected.hostKeyPolicy,git.repository,branch,commit,expected,undefined,
                async()=>{await ledger.authority(db);await verify(db);});
            },
          });
          if(selected&&result?.status === "confirmed") await this.recordSshSuccess(repo,connection,remote,selected.identityId);
          return result;
        } finally {
          for(const credential of credentials) await credential.signer.close().catch(()=>undefined);
        }
      }
      const identityId=this.usesIdentity(connection)?connection.identityId:undefined;
      const request=this.gateway.http??fetch;
      const transport=new HttpGitTransport(!identityId ? request : async(url,options)=>{
        if(new URL(url).origin!==new URL(connection.url).origin || options.redirect!=="error")rejectManagement("GIT_REMOTE_INVALID");
        await ledger.authority(db);
        await verify(db);
        return request(url,options);
      });
      if(op==="fetch") {
        await verify(db);
        const cacheRoot=join(this.gateway.root,"git-transport-cache",repo.id,randomUuid());
        try {
          const auth=await this.authMaterial(repo.id,connection);
          const fetched=await transport.fetch(connection.url,auth,cacheRoot);
          await importTrackingRefs(repo,git,fetched);
          const result=await this.gateway.publish(repo,await git.snapshot("fetch"),"git.fetch",requestId,"administrator",verify);
          if(identityId&&!result.replay)await this.gateway.recordSourceCredential(connection.url,identityId);
          return result;
        } finally {
          await rm(cacheRoot,{recursive:true,force:true,maxRetries:4}).catch(()=>undefined);
        }
      }
      const auth=await this.authMaterial(repo.id,connection);
      const result=await deliverGitPush(this.gateway.resources,repo,connection,op as "push"|"reconcile",requestId,data,verify,{
        observe: branch => transport.observe(connection.url,auth,branch),
        includes: async (ancestor,commit) => git.repository.isAncestor(ancestor,commit).catch(() => false),
        send: async (branch,commit,expected) => { await transport.push(connection.url,auth,git.repository,branch,commit,expected); },
      });
      if(identityId&&result.status==="confirmed"&&!("replay" in result && result.replay))await this.gateway.recordSourceCredential(connection.url,identityId);
      return result;
    });
  }

  async syncDue() {
    const {db,ledger}=this.gateway;
    for(const row of await db.query("SELECT repo_id FROM management_git_repositories WHERE remote_json IS NOT NULL").all()) {
      const repo=await loadRepository(db,row.repo_id);
      const remote=repo.remote;
      const now=await dbNow(db);
      if(!remote?.autoFetchMinutes || remote.login==="manager" || remote.nextAt>now || remote.expiresAt<=now || remote.host && remote.host!==this.host
        || remote.sshRevoked || remote.sshPolicy && remote.sshPolicy.expiresAt<=now)continue;
      if(this.usesIdentity(remote)&&!await this.identityEnabled(db,remote))continue;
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
