import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitGateway, loadRepository, saveRepository } from "../src/git-gateway";
import { GitProjection } from "../src/git-projection";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

const repoId = "legacy";
const connectionId = "original";
const url = "https://gitlab.example.test:8443/group/repository.git";
const token = "synthetic-migration-token";
const unsupported = "GIT_CREDENTIAL_PROVIDER_UNSUPPORTED";
const binding = { scope: "space", resourceId: "worker-login", expectedVersion: 1, branch: "main" };

async function fixture(paired = false) {
  const root = await mkdtemp(join(tmpdir(), "mao-manager-migration-"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const blob = new LocalBlobProvider(join(root, "cas"));
  const stored = new Map<string,string>();
  const secret: SecretProvider = {
    kind: "local", status: () => ({ kind: "local", mode: "local", available: true }),
    put: async (key, value) => { stored.set(key, value); }, delete: async key => stored.delete(key),
    has: async key => stored.has(key), get: async key => stored.get(key),
  };
  const ledger = new CommandLedger(db);
  const calls: string[] = [];
  const server = { respond: async (_url:string, _init:RequestInit) => new Response(null,{status:401}) };
  const gateway = await createGitGateway(db, blob, secret, root, ledger, new ResourceManager(ledger, blob), async (input, init) => {
    calls.push(input);
    return server.respond(input,init);
  });
  let request = 0;
  const post = async (action: string, data: Record<string,unknown> = {}) => {
    const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + action, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoId, requestId: "test-" + ++request, ...data }),
    }), true);
    return await response!.json() as Record<string, any>;
  };
  const list = async () => {
    const response = await gateway.handle(new Request("http://localhost/api/v1/git/repositories"), true);
    return (await response!.json() as {repositories:Record<string,any>[]}).repositories[0].remote;
  };
  await post("repositories");
  const repo = await loadRepository(db,repoId);
  const expiresAt = Date.now() + 3600_000;
  await saveRepository(db,{...repo,remote:{
    id:connectionId,url,login:"manager",account:"original-account",write:false,expiresAt,nextAt:1,autoFetchMinutes:30,
    ...(paired && {hostBinding:{...binding,hostId:"worker",ownerVersion:"version",action:"git.fetch" as const}}),
  }});
  const register = async (host:string) => (await post("identities",{provider:"gitlab",account:"",host,token})).result.identityId as string;
  const close = async () => { await db.close(); await rm(root,{recursive:true,force:true,maxRetries:4}); };
  return { gateway, db, blob, stored, post, list, calls, server, register, expiresAt, close };
}

test("legacy manager connections require explicit same-origin migration and honor identity revocation", async () => {
  const f = await fixture();
  try {
    expect(await f.list()).toMatchObject({login:"manager",migrationRequired:true,credentialProvider:"git-credential-manager"});
    for (const input of [{}, {hostBinding:binding}]) {
      expect(await f.post("connect",{url,login:"manager",account:"user",...input})).toEqual({code:unsupported});
    }
    for (const action of ["fetch","push","reconcile","authorize"]) expect(await f.post(action)).toEqual({code:unsupported});
    await f.gateway.syncDue();
    expect((await loadRepository(f.db,repoId)).remote?.nextAt).toBe(1);
    const foreign = await f.register("gitlab.example.test");
    const identityId = await f.register("gitlab.example.test:8443");
    const migration = {connectionId,identityId,requestId:"migrate-1"};
    expect(await f.post("migrate",{connectionId,identityId:foreign})).toEqual({code:"GIT_LOGIN_REQUIRED"});
    expect(await f.post("migrate",{connectionId,hostBinding:binding})).toEqual({code:"GIT_HOST_GRANT_INVALID"});
    expect(await f.post("migrate",{...migration,url:"https://elsewhere.example/a.git"})).toEqual({code:"GIT_GRANT_INVALID"});
    expect(await f.post("migrate",{...migration,connectionId:"stale"})).toEqual({code:"GIT_REF_MOVED"});
    const result = await f.post("migrate",migration);
    expect(result.replay).toBe(false);
    expect(result.result.connectionId).not.toBe(connectionId);
    expect(await f.post("migrate",migration)).toEqual({...result,replay:true});
    const remote = await f.list();
    expect(remote).toMatchObject({id:result.result.connectionId,login:"token",account:"oauth2",url,write:false,expiresAt:f.expiresAt,autoFetchMinutes:30,identityId});
    expect(remote.migrationRequired).toBeUndefined();
    expect((await loadRepository(f.db,repoId)).remote?.secretRef).toBeUndefined();
    expect(f.stored.size).toBe(2);
    expect(f.calls).toEqual([]);
    expect((await f.post("fetch")).code).toBeDefined();
    expect((await f.gateway.identities.list()).find(row=>row.id===identityId)?.lastUsedAt).toBeUndefined();
    await GitProjection.with(f.blob,{refs:{},bundleRef:null},async git=>{
      const tree = await git.repository.objects.write({kind:"tree",body:Buffer.alloc(0)});
      const oid = await git.repository.commit({tree,author:"User <user@example.test> 1 +0000",message:"Source"});
      await git.repository.refs.update("refs/heads/main",oid,null);
      let revoke = false;
      f.server.respond = async (input,init) => {
        if (!input.startsWith(url+"/") || init.redirect!=="error" || new Headers(init.headers).get("authorization")!=="Basic "+Buffer.from("oauth2:"+token).toString("base64")) {
          return new Response(null,{status:403});
        }
        if (revoke) await f.post("identity-revoke",{identityId});
        const advertise = init.method==="GET";
        const body = await git.service("git-upload-pack",advertise,advertise?undefined:init.body as Uint8Array);
        return new Response(new Uint8Array(body),{headers:{"Content-Type":"application/x-git-upload-pack-"+(advertise?"advertisement":"result")}});
      };
      expect((await f.post("fetch")).result.refs["refs/remotes/origin/main"]).toBe(oid);
      expect((await f.gateway.identities.list()).find(row=>row.id===identityId)?.lastUsedAt).toBeDefined();
      const before = f.calls.length;
      revoke = true;
      expect(await f.post("fetch")).toEqual({code:"GIT_LOGIN_REQUIRED"});
      expect(await f.post("fetch")).toEqual({code:"GIT_LOGIN_REQUIRED"});
      expect(f.calls).toHaveLength(before+1);
    });
    expect(JSON.stringify([await f.list(),await f.db.query("SELECT * FROM management_intents").all()])).not.toContain(token);
    expect((await f.post("disconnect",{connectionId:remote.id})).result.connectionId).toBeNull();
    expect(f.stored.size).toBe(1);
  } finally { await f.close(); }
});

test("paired manager migration rejects local credentials and stale disconnects", async () => {
  const f = await fixture(true);
  try {
    const identityId = await f.register("gitlab.example.test:8443");
    expect(await f.post("fetch")).toEqual({code:unsupported});
    expect(await f.post("migrate",{connectionId,identityId})).toEqual({code:"GIT_HOST_GRANT_INVALID"});
    expect(await f.post("migrate",{connectionId,hostBinding:binding})).toEqual({code:"GIT_HOST_GRANT_INVALID"});
    expect(await f.post("disconnect",{connectionId:"stale"})).toEqual({code:"GIT_REF_MOVED"});
    expect((await f.list()).migrationRequired).toBe(true);
    expect((await f.post("disconnect",{connectionId})).result.connectionId).toBeNull();
    expect(await f.list()).toBeNull();
    expect(f.calls).toEqual([]);
  } finally { await f.close(); }
});
