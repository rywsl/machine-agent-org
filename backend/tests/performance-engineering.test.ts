import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { ProfessorRuntime } from "../src/professor-runtime";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { createGitGateway, loadRepository } from "../src/git-gateway";
import { GitProjection } from "../src/git-projection";
import { GitRepository } from "../src/git-core/repository";
import { GitSmartServer } from "../src/git-smart-server";
import { MaoActionRuntime } from "../src/mao-action-runtime";
import { validateActionDefinition } from "../src/mao-actions";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { engineeringCommand, registerPerformanceEngineering } from "../src/performance-engineering";

const projectId = "p", repositoryId = "repository", professorId = "professor.perf";
const branch = "perf/delta";
const remoteUrl = "https://github.com/example/unit.git";
const actor = { role: "foreman", principalId: "foreman", projectId };
const digest = (value: unknown) => digestBytes(canonicalBytes(value));

async function fixture(asyncStore: boolean) {
  const root = await mkdtemp(join(tmpdir(),"mao-perf-git-"));
  const database = () => AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const store = asyncStore ? await AsyncBusinessStore.open(database()) : new SqliteStore(":memory:",":memory:");
  const repo = store.professorDevelopment;
  const db = database();
  const ledger = new CommandLedger(db);
  const blob = new LocalBlobProvider(join(root,"cas"));
  const storage = new Map<string,string>();
  const secret: SecretProvider = { kind:"local", status:()=>({kind:"local",mode:"local",available:true}),
    put:async(k,v)=>{ storage.set(k,v); }, delete:async k=>storage.delete(k), has:async k=>storage.has(k), get:async k=>storage.get(k) };
  const remote = await GitRepository.init(join(root,"remote"));
  const server = new GitSmartServer(remote);
  const gateway = await createGitGateway(db, blob, secret, root, ledger, new ResourceManager(ledger,blob), async (url,init) => {
    const req = new Request(url, init);
    const advertise = req.method === "GET";
    const service = (advertise ? new URL(url).searchParams.get("service") : url.split("/").at(-1)) as "git-receive-pack"|"git-upload-pack";
    const out = await server.service(service, advertise, new Uint8Array(await req.arrayBuffer()),
      req.headers.get("git-protocol") === "version=2" ? 2 : 0);
    return new Response(new Uint8Array(out), { headers: { "content-type": "application/x-" + service + (advertise ? "-advertisement" : "-result") } });
  });
  for (const op of ["repositories","connect"]) {
    const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + op, { method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify({ repoId:"managed", requestId:op, ...(op === "connect" ? {url:remoteUrl,login:"token",token:"synthetic",account:"owner",write:true} : {}) }) }),true);
    expect(response?.status).toBe(200);
  }
  const base = await loadRepository(db,"managed");
  const initial = await GitProjection.with(blob, base, async p => {
    const head = await p.exportRevision(new Map([["lib.ts",Buffer.from("export const value = 1;")]]), "initial", [], new Map());
    await p.repository.refs.update("refs/heads/main",head,null);
    await gateway.publish(base, await p.snapshot("push"), "git.receive", "initial", "administrator", async () => {});
    return head;
  });
  await repo.saveRepository({ id: repositoryId, revision: 1, status:"verified", payload: { projectId, provider:"github", purpose:"main",
    remoteUrl, defaultBranch:"main", verificationStatus:"verified", writeAllowed:true, currentRevision:initial } });
  const environment = { projectId, kind:"development", enabled:true, status:"ready", repositoryIds:[repositoryId] };
  await repo.saveEnvironment({ id:"sandbox", revision:1, status:"ready", payload:environment });
  await repo.saveEnvironment({ id:"live", revision:1, status:"ready", payload:{ ...environment, kind:"production", config:"hidden" } });
  const config = { projectId, repositoryId, gitRepositoryId:"managed", environmentId:"sandbox",
    actions: [] as Record<string,unknown>[], pushGrant: undefined as Record<string,unknown>|undefined };
  const env = { get MAO_PERF_ENGINEERING_BINDINGS_JSON() { return JSON.stringify([config]); } };
  const actions = new MaoActionRuntime(store.db);
  const researchCalls: string[] = [];
  registerPerformanceEngineering(repo, { git:async()=>gateway, actions, secret,
    research: () => ({ execute: async (op: string, args: Record<string, unknown>) => {
      researchCalls.push(op);
      if (op === "research.search") return { items: [{ url: "https://example.com/perf", title: "Perf", snippet: "Evidence" }] };
      return { evidence: { finalUrl: String(args.url), status: 200, digest: digest(args.url), contentType: "text/plain", summary: "Fetched evidence" }, text: "Fetched evidence" };
    } }) as any,
  }, env);
  return { store, repo, initial, config, remote, researchCalls, close: async () => {
    await actions.close(); await store.db.close(); await db.close(); await rm(root,{ recursive:true,force:true,maxRetries:4 });
  }};
}

for (const asyncStore of [false,true]) test("Perf engineering uses scoped Git objects, host recipes, real leases, meetings and project-only grants " + (asyncStore ? "async" : "sync"), { timeout: 90_000 }, async () => {
  const { repo, store, initial, config, remote, researchCalls, close } = await fixture(asyncStore);
  try {
    const runtime = new ProfessorRuntime(store.db);
    const started = await runtime.start({ professorId, projectId, task:"Optimize the hot loop", permissionDigest:"host", effort:"high" });
    const finished = await runtime.execute(started.id!, async ctx => {
      const principal = { role:"professor", principalId:professorId, professorId, projectId, runId:ctx.runId, leaseToken:ctx.leaseToken, generation:ctx.generation };
      const call = async (op:string, args:Record<string,unknown>) => await engineeringCommand(repo, principal, op, { projectId, ...args }) as any;
      await expect(call("git.status", { repositoryId,projectId:"other" })).rejects.toThrow();
      await expect(call("git.status", { repositoryId, url:"http://example.invalid" })).rejects.toThrow("ENGINEERING_INPUT_INVALID");
      const status = await call("git.status", { repositoryId });
      expect(status.branches[0].head).toBe(initial);
      const create = { repositoryId, branch, expectedRevision:status.revision, expectedHead:initial, requestId:"branch" };
      const created = await call("git.branch", create);
      expect((await call("git.branch", create)).receipt.digest).toBe(created.receipt.digest);
      await expect(call("git.branch", {...create, branch:"perf/new"})).rejects.toThrow("ENGINEERING_REQUEST_CONFLICT");
      const base = { repositoryId, branch, expectedHead:initial, expectedRevision:created.result.revision };
      await expect(call("code.edit",{...base,requestId:"bad",changes:{".env":"wrong"}})).rejects.toThrow();
      await expect(call("code.edit",{...base,branch:"main",requestId:"bad-ref",changes:{"lib.ts":"wrong"}})).rejects.toThrow("ENGINEERING_BRANCH_FORBIDDEN");
      const content = "export const value = 2;";
      const edited = await call("code.edit", { ...base, requestId:"edit", changes:{"lib.ts":content,"src/new.rs":"pub fn add() {}"} });
      const commit = await call("git.commit", { ...base, requestId:"commit", stageReceiptId:edited.receipt.receiptId, message:"perf(core): tune loop" });
      expect(commit.result.head).not.toBe(initial);
      expect((await call("code.read",{repositoryId,branch,path:"lib.ts"})).content).toBe(content);
      expect((await call("git.diff",{repositoryId,from:"main",to:branch})).files).toHaveLength(2);
      await expect(call("git.commit",{...base,requestId:"stale",message:"old"})).rejects.toThrow();
      const push = {repositoryId,branch,expectedRevision:commit.result.revision,expectedHead:commit.result.head,expectedRemoteOid:null};
      await expect(call("git.push",{...push,requestId:"no-grant"})).rejects.toThrow();
      config.pushGrant = {id:"scope",projectId,professorId,provider:"github",owner:"example",repository:"unit",host:"github.com",actions:["write"],
        expiresAt:repo.now().getTime()+60_000,revision:"1",grantedBy:"foreman"};
      const pushed = await call("git.push",{...push,requestId:"grant"});
      expect(pushed.result.status).toBe("confirmed");
      expect(await remote.refs.read("refs/heads/" + branch)).toBe(commit.result.head);
      expect(await remote.refs.read("refs/heads/main")).toBeNull();
      expect(JSON.stringify(pushed)).not.toContain("synthetic");
      const action = validateActionDefinition({ id:"compile", projectId, name:"check", revision:"1", environment:"development",
        enabled:true, inputSchema:{}, outputSchema:{}, steps:[{ id:"check", argv:[process.execPath,"--version"] }] });
      await repo.saveActionDefinition({ id:action.id, revision:1, status:"active", payload:action });
      config.actions.push({id:action.id,kind:"build",digest:digest(action),sourceRevision:commit.result.head});
      const task = {repositoryId,actionId:action.id,expectedRevision:1,branch,expectedHead:commit.result.head,requestId:"build"};
      const built = await call("build.run",task);
      expect(built.result.status).toBe("succeeded");
      expect((await call("mao.action.read",{repositoryId,actionRunId:built.result.actionRunId})).actionReceiptId).toBe(built.result.actionReceiptId);
      await expect(call("test.run",{...task,requestId:"not-test"})).rejects.toThrow("ENGINEERING_ACTION_FORBIDDEN");
      await expect(call("build.run",{...task,requestId:"bad-command",argv:["anything"]})).rejects.toThrow("ENGINEERING_INPUT_INVALID");
      await repo.saveActionDefinition({ id:action.id,revision:1,status:"active",payload:{...action,steps:[{id:"other",argv:["other"]}]} });
      await expect(call("build.run",{...task,requestId:"drift"})).rejects.toThrow("ENGINEERING_ACTION_DRIFT");
      config.environmentId = "live";
      await expect(call("git.status",{repositoryId})).rejects.toThrow("ENGINEERING_ENVIRONMENT_FORBIDDEN");
      expect(JSON.stringify(await call("production.read",{}))).not.toContain("hidden");
      await repo.saveWorkItem({ id:"work",revision:1,status:"todo",payload:{ id:"work",projectId,revision:1,type:"task",title:"Optimize" } });
      const meeting = await call("expert.meeting",{requestId:"expert",topic:"Compare tradeoffs",workItemId:"work"});
      expect((await repo.get("expert_meetings",meeting.result.meetingId))?.payload.proposerProfessorId).toBe(professorId);
      const message = await call("professor.message",{requestId:"message",recipientPrincipalId:"professor.research",body:"Compare alternatives"});
      expect(message.result.delegationId).toBeTruthy();
      const searched = await call("research.search", { requestId:"research-search", query:"Rust SIMD", maxResults:1 });
      expect(searched.result.sources).toHaveLength(1);
      const read = await engineeringCommand(repo, principal, "research.read", { projectId, taskId: searched.result.taskId }) as any;
      expect(read.sources).toHaveLength(1);
      const fetched = await call("research.fetch", { requestId:"research-fetch", taskId:searched.result.taskId, sourceId:searched.result.sources[0].sourceId });
      expect(fetched.result.result.evidence.status).toBe(200);
      expect(researchCalls).toEqual(["research.search","research.fetch"]);
      await expect(engineeringCommand(repo,{...principal,generation:3},"production.read",{ projectId })).rejects.toThrow();
      return { output: { ok:true } };
    });
    expect({ status:finished.status, error:finished.error }).toEqual({status:"completed",error:undefined});
    expect((await engineeringCommand(repo, actor, "production.read", {projectId}) as any).environments).toHaveLength(1);
  } finally { await close(); }
});
