import {expect,test} from "bun:test";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {Catalog} from "./catalog";
import {demo} from "./fixtures";
import {session} from "./serve";
import {LEGACY,MODERN} from "./mcp";
import {mcu,crossdesk,systemPlan,reviewScene} from "./policy";
import {type Obj, type Source,validateSources} from "./common";
import {Mcp2CliLedger} from "./ledger";
const tool=join(import.meta.dir,"mcp2cli.ts");
async function cli(args:string[],stdin="",envRef?:string){
  const proc=Bun.spawn([process.execPath,"--no-env-file",tool,...args],{cwd:tmpdir(),stdin:new Blob([stdin]),stdout:"pipe",stderr:"pipe",
    ...(process.platform === "win32" && {windowsHide:true}),
    env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,...(envRef?{MAO_MCP2CLI_MANIFEST:envRef}:{})}});
  const [code,out,err]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()]);
  return {code,err,out,read:()=>JSON.parse(out)};
}
const demoCli=(...args:string[])=>cli(["--demo",...args]);
function review(name:string,fn:(c:Catalog,d:ReturnType<typeof demo>)=>Promise<void>){
  test(name,async()=>{
    const d=demo(),c=new Catalog(d.sources);
    try{await c.open();await fn(c,d)}finally{await c.close();d.close()}
  });
}
const rpc=(method:string,params:Obj={},id=1)=>({jsonrpc:"2.0",id,method,params});
review("All protocols expose native and CLI tools from a single policy",async c=>{
  expect(c.list("native").map(e=>e.id)).toEqual(["inside.inspect","orders.status","reports.report"]);
  expect(c.list("cli").map(e=>e.id)).toEqual(["inside.history","orders.inspect","orders.draft","reports.count","reports.draft"]);
  expect(c.nativeTools().every(t=>typeof t.inputSchema==="object")).toBe(true);
});
review("Inside stdio discovery follows pagination and preserves MCP content",async c=>{
  const result:any=await c.call("inside.history","cli",{id:"page2"});
  expect(result.data.structuredContent.id).toBe("page2");
  expect(result.data.content[0].type).toBe("text");
});
review("A visible tool cannot cross entry points",async c=>{
  await expect(c.call("inside.inspect","cli",{id:"x"})).rejects.toThrow("ACTION_NOT_AVAILABLE");
  await expect(c.call("inside.history","native",{id:"x"})).rejects.toThrow("ACTION_NOT_AVAILABLE");
  await expect(c.call("inside.admin","cli",{})).rejects.toThrow("ACTION_NOT_AVAILABLE");
});
review("A provider tool failure is not success",async c=>{
  await expect(c.call("inside.history","cli",{id:"fail"})).rejects.toThrow("MCP_TOOL_ERROR");
});
review("OpenAPI path, query and UTF-8",async(c,d)=>{
  const o:any=await c.call("orders.inspect","cli",{id:"报表 1",limit:3});
  expect(o.data.id).toBe("报表 1");
  expect(d.calls.at(-1)?.search).toBe("?limit=3");
  expect(d.calls.at(-1)?.path).toContain("%20");
});
review("Input errors and stale versions stop before invocation",async(c,d)=>{
  const n=d.calls.length;
  await expect(c.call("orders.inspect","cli",{id:"x",limit:"3"})).rejects.toThrow("EXPECTED_INTEGER");
  await expect(c.call("orders.inspect","cli",{id:"x",limit:51})).rejects.toThrow("OUT_OF_RANGE");
  await expect(c.call("orders.inspect","cli",{id:"x",other:1})).rejects.toThrow("UNKNOWN_ARGUMENT");
  await expect(c.call("orders.inspect","cli",{})).rejects.toThrow("MISSING_ARGUMENT");
  await expect(c.call("orders.inspect","cli",{id:"x"},{revision:"old"})).rejects.toThrow("STALE_REVISION");
  expect(d.calls.length).toBe(n);
});
review("Preview resolves the JSON body schema without sending a business action",async(c,d)=>{
  const n=d.calls.length;
  const preview:any=await c.call("orders.draft","cli",{id:"1",body:{title:"x"}},{dry:true});
  expect(preview.dispatched).toBe(false);
  await expect(c.call("orders.draft","cli",{id:"1",body:{}},{dry:true})).rejects.toThrow("MISSING_ARGUMENT");
  expect(d.calls.length).toBe(n);
});
review("Write requires approval and a frozen revision",async c=>{
  const input={id:"x",body:{title:"hello"}};
  await expect(c.call("orders.draft","cli",input)).rejects.toThrow("WRITE_REQUIRES_APPROVAL");
  await expect(c.call("orders.draft","cli",input,{apply:true,requestId:"r"})).rejects.toThrow("WRITE_REQUIRES_REVISION");
});
review("Concurrent duplicates share a request in one process, conflicts are rejected",async(c,d)=>{
  const opts={revision:c.describe("orders.draft","cli").revision,requestId:"a",apply:true};
  const emit=(title:string)=>c.call("orders.draft","cli",{id:"1",body:{title}},opts);
  await Promise.all([emit("draft"),emit("draft")]);
  expect(d.calls.filter(e=>e.key==="a")).toHaveLength(1);
  await expect(emit("different")).rejects.toThrow("REQUEST_CONFLICT");
});
review("Unknown write outcome is retained, not resubmitted in-process",async(c,d)=>{
  const args={revision:c.describe("orders.draft","cli").revision,requestId:"unknown",apply:true};
  for(let n=0;n<2;n++)await expect(c.call("orders.draft","cli",{id:"fail",body:{title:"draft"}},args)).rejects.toThrow("EFFECT_UNKNOWN");
  expect(d.calls.filter(e=>e.key==="unknown")).toHaveLength(1);
});
review("GraphQL uses variables and the approved selection",async(c,d)=>{
  const id='A" B';
  const row:any=await c.call("reports.report","native",{id});
  expect(row.data.id).toBe(id);
  expect(d.calls.at(-1)?.data.variables).toEqual({id});
  expect(d.calls.at(-1)?.data.query).toContain("report(id:$id) { id state title }");
  expect(d.calls.at(-1)?.data.query).not.toContain(id);
});
review("GraphQL partial results and missing values fail closed",async c=>{
  await expect(c.call("reports.report","native",{id:"partial"})).rejects.toThrow("GRAPHQL_PARTIAL");
  await expect(c.call("reports.report","native",{})).rejects.toThrow("MISSING_ARGUMENT");
});
review("GraphQL named mutation uses unique request id",async(c,d)=>{
  const opts={revision:c.describe("reports.draft","cli").revision,apply:true,requestId:"key7"};
  const out:any=await c.call("reports.draft","cli",{id:"7"},opts);
  expect(out.data.state).toBe("draft");expect(d.calls.at(-1)?.data.query).toStartWith("mutation");
});
review("MCP native projection needs no per-action discovery call",async c=>{
  const run=session(c);
  const before:any=await run(rpc("tools/list"));expect(before.error).toBeDefined();
  await run(rpc("initialize",{protocolVersion:LEGACY}));
  await run({jsonrpc:"2.0",method:"notifications/initialized"});
  const native:any=await run(rpc("tools/call",{name:"inside.inspect",arguments:{id:"s"}}));
  expect(native.result.structuredContent.id).toBe("s");
  const notNative:any=await run(rpc("tools/call",{name:"inside.history",arguments:{id:"s"}}));
  expect(notNative.error.code).toBe(-32602);
});
for(const version of [LEGACY,MODERN] as const)for(const path of ["/mcp","/events"]){
  test("MCP HTTP "+path+" "+version,async()=>{
    const d=demo();
    const c=new Catalog([{...d.sources[0],argv:undefined,url:d.url+path,version}]);
    try{
      await c.open();
      const result:any=await c.call("inside.history","cli",{id:"a"});
      expect(result.data.structuredContent.id).toBe("a");
      expect(d.calls[0].data.method).toBe(version===LEGACY?"initialize":"server/discover");
      if(version===MODERN)expect(d.calls.at(-1)?.data.params._meta["io.modelcontextprotocol/protocolVersion"]).toBe(MODERN);
    }finally{await c.close();d.close()}
  });
}
test("A native write needs a host permit, never an argument supplied by the tool caller",async()=>{
  const d=demo();
  d.sources[1].allow.draft.surface="native";
  const c=new Catalog(d.sources);
  try{
    await c.open("native");
    const params={name:"orders.draft",arguments:{id:"X",body:{title:"book"}},
      _meta:{"io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{},"mao/approve":true}};
    const info:any=await session(c)(rpc("server/discover",{_meta:params._meta}));
    expect(info.result.resultType).toBe("complete");
    expect(info.result.cacheScope).toBe("private");
    const q=rpc("tools/call",params);
    const denied:any=await session(c)(q);
    expect(denied.result.isError).toBe(true);
    expect(d.calls.some(e=>e.path.endsWith("/draft"))).toBe(false);
    const confirmed:any=await session(c,async()=> "approved-id")(q);
    expect(confirmed.result.structuredContent.data.draft).toBe("book");
    expect(d.calls.at(-1)?.key).toBe("approved-id");
  }finally{await c.close();d.close()}
});
test("Native-only launch does not start an unrelated CLI provider",async()=>{
  const d=demo();
  const bad={...d.sources[0],argv:[join(tmpdir(),"not-a-program")],allow:{history:d.sources[0].allow.history}};
  const c=new Catalog([bad,d.sources[1]]);
  try{await c.open("native");expect(c.nativeTools().map(t=>t.name)).toEqual(["orders.status"])}
  finally{await c.close();d.close()}
});
test("Foreman can switch one external operation without expanding scope",async()=>{
  const d=demo();
  d.sources[1].allow.inspect.surface="native";
  const c=new Catalog(d.sources);
  try{
    await c.open();expect(c.nativeTools().map(t=>t.name)).toContain("orders.inspect");
    expect(c.list("cli").map(t=>t.id)).not.toContain("orders.inspect");
    expect(c.list("cli").map(t=>t.id)).toContain("orders.draft");
  }finally{await c.close();d.close()}
});
test("System profiles are disjoint, deny ungranted actions and cover the 48 source names",()=>{
  expect(mcu).toHaveLength(17);expect(crossdesk).toHaveLength(31);
  for(const scene of ["desktop","teaching","continuous","transfer","direct","browser","batch"]){
    const p=reviewScene(scene);
    expect(new Set([...p.native,...p.cli]).size).toBe(48);expect(p.native.length+p.cli.length).toBe(48);
  }
  expect(systemPlan("desktop",["mcu.observe","mcu.correct","fake"])).toMatchObject({native:["mcu.observe"],cli:["mcu.correct"]});
  expect(reviewScene("teaching").native).toContain("mcu.correct");
  expect(reviewScene("desktop").native).toHaveLength(5);
  expect(()=>reviewScene("absent")).toThrow("UNKNOWN_SCENE");
});
test("A manifest cannot override built-in namespaces or implicitly grant a route",()=>{
  const d=demo();
  try{
    expect(()=>validateSources([{...d.sources[1],id:"mcu"}])).toThrow("SYSTEM_NAMESPACE");
    const malformed:Source=JSON.parse(JSON.stringify({...d.sources[1],allow:{status:{effect:"read"}}}));
    expect(()=>validateSources([malformed])).toThrow("BAD_GRANT");
    expect(()=>validateSources([d.sources[1],d.sources[1]])).toThrow("BAD_SOURCE");
  }finally{d.close()}
});
test("Reject missing allowlisted actions and write mismatches",async()=>{
  const d=demo();
  try{
    const source=d.sources[1];
    await expect(new Catalog([{...source,allow:{typo:{surface:"cli",effect:"read"}}}]).open()).rejects.toThrow("GRANT_NOT_FOUND");
    await expect(new Catalog([{...source,allow:{draft:{surface:"cli",effect:"read"}}}]).open()).rejects.toThrow("EFFECT_MISMATCH");
  }finally{d.close()}
});
test("CLI smoke tests run from a different directory",async()=>{
  expect((await cli(["--help"])).out).toContain("doctor");
  expect((await demoCli("doctor")).read().result.native).toHaveLength(3);
  expect((await demoCli("list","orders","--search","inspect")).read().result.items).toHaveLength(1);
  expect((await demoCli("orders.inspect","--id","文档","--limit","2")).read().result.data.limit).toBe(2);
  expect((await demoCli("inside.history","--id","q")).read().result.data.structuredContent.id).toBe("q");
  expect((await demoCli("reports.count")).read().result.data).toBe(8);
  expect((await demoCli("inside.inspect","--id","x")).code).toBe(1);
  expect((await cli(["--demo","call","orders.draft","--stdin","--dry-run"],'{"id":"2","body":{"title":"a"}}')).read().result.dispatched).toBe(false);
});
test("Stdio bridge works as a real process with a downstream MCP subprocess",async()=>{
  const messages=[rpc("initialize",{protocolVersion:LEGACY}),{method:"notifications/initialized",jsonrpc:"2.0"},
    rpc("tools/list",{},2),rpc("tools/call",{name:"inside.inspect",arguments:{id:"Z"}},3),
    rpc("tools/call",{name:"orders.status"},4),rpc("tools/call",{name:"reports.report",arguments:{id:"A"}},5)];
  const r=await cli(["--demo","serve"],messages.map(e=>JSON.stringify(e)).join("\n")+"\n");
  expect(r.code).toBe(0);expect(r.err).toBe("");
  const replies=r.out.trim().split("\n").map(l=>JSON.parse(l));
  expect(replies).toHaveLength(5);
  expect(replies[1].result.tools).toHaveLength(3);
  expect(replies[2].result.structuredContent.id).toBe("Z");
  expect(replies[3].result.structuredContent.data.ready).toBe(true);
  expect(replies[4].result.structuredContent.data.id).toBe("A");
});
test("A trusted external manifest resolves YAML relative to itself",async()=>{
  const d=demo(),root=await mkdtemp(join(tmpdir(),"mao-review-"));
  try{
    await writeFile(join(root,"spec.yaml"),"openapi: 3.1.0\npaths:\n  /status:\n    get:\n      operationId: status\n");
    const file=join(root,"providers.json");
    await writeFile(file,JSON.stringify({version:1,sources:[{...d.sources[1],spec:"spec.yaml",allow:{status:{surface:"cli",effect:"read"}}}]}));
    const r=await cli(["orders.status"],"",file);
    expect(r.code).toBe(0);expect(r.read().result.data.ready).toBe(true);
  }finally{d.close();await rm(root,{recursive:true,force:true})}
});

test("Persistent prototype ledger survives reopen and requires reconciliation",async()=>{
  const root=await mkdtemp(join(tmpdir(),"mao-mcp2cli-persistent-"));
  const path=join(root,"ledger.sqlite");
  try{
    const first=new Mcp2CliLedger(path);
    const operation=first.begin({requestId:"persistent-1",sourceId:"orders",machineId:"orders.machine",sourceGeneration:"v1",actionId:"orders.draft",surface:"cli",revision:"rev-1",input:{id:"A"}});
    const lease=first.claim(operation.requestId,"operator-1",1);
    first.unknown(lease.leaseId,"operator-1","TRANSPORT_ERROR");
    first.close();
    const second=new Mcp2CliLedger(path);
    expect(second.get(operation.requestId)?.state).toBe("unknown");
    const current=second.get(operation.requestId)!;
    expect(current.errorCode).toBe("TRANSPORT_ERROR");
    const outcome={state:"failed" as const,errorCode:"SOURCE_OFFLINE",reconciliationId:"reconcile-1",reconcilerId:"foreman-1",evidence:{sourceId:"orders",machineId:"orders.machine",sourceGeneration:"v1",actionId:"orders.draft",revision:"rev-1",inputDigest:current.inputDigest}};
    const receipt=second.reconcile(operation.requestId,outcome);
    expect(second.get(operation.requestId)?.state).toBe("failed");
    expect(second.receipt(operation.requestId)?.errorCode).toBe("SOURCE_OFFLINE");
    expect(second.reconcile(operation.requestId,outcome)).toEqual(receipt);
    await expect(Promise.resolve().then(()=>second.reconcile(operation.requestId,{...outcome,errorCode:"DIFFERENT_ERROR"}))).rejects.toThrow("RECONCILIATION_CONFLICT");
    second.close();
  }finally{await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:25})}
});

test("Expired claims atomically become unknown before a new epoch is leased",async()=>{
  const root=await mkdtemp(join(tmpdir(),"mao-mcp2cli-expiry-"));
  const path=join(root,"ledger.sqlite");
  try{
    const ledger=new Mcp2CliLedger(path);
    const operation=ledger.begin({requestId:"expiry-1",sourceId:"orders",machineId:"orders.machine",sourceGeneration:"v1",actionId:"orders.draft",surface:"cli",revision:"rev-1",input:{id:"A"}});
    const first=ledger.claim(operation.requestId,"operator-1",0.01);
    await Bun.sleep(25);
    const second=ledger.claim(operation.requestId,"operator-2",30);
    expect(second.epoch).toBe(first.epoch+1);
    expect(ledger.get(operation.requestId)).toMatchObject({state:"leased",leaseId:second.leaseId,leaseEpoch:second.epoch,errorCode:"LEASE_EXPIRED"});
    const oldLease=(ledger.db.query<any, [string]>("SELECT status FROM mcp2cli_leases WHERE lease_id=?").get(first.leaseId));
    expect(oldLease.status).toBe("expired");
    ledger.close();
  }finally{await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:25})}
});
