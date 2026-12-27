#!/usr/bin/env bun
import {isAbsolute,dirname,resolve,join} from "node:path";
import {mkdirSync} from "node:fs";
import {Catalog} from "./catalog";
import {check,failure,MAX,parse,obj,own,Fault,type Source,type Obj} from "./common";
import {serve} from "./serve";
import {Mcp2CliLedger} from "./ledger";

const help=[
  "MAO mcp2cli 0.1  |  BunJS review prototype",
  "Use --demo for isolated loopback fixtures, or set MAO_MCP2CLI_MANIFEST to a trusted local JSON file.",
  "  doctor                        Check configured providers and both projections",
  "  sources                       Show source IDs and machine bindings",
  "  list [source] [--search TEXT] List CLI operations, no native-only tools",
  "  describe SOURCE.OP            Resolve schema, effect and revision",
  "  SOURCE.OP --arg VALUE         Invoke a named operation with typed flags",
  "  call SOURCE.OP --input JSON   Invoke with a JSON object, or --stdin",
  "  serve                         Expose native-only MCP tools over stdio",
  "  policy SCENE                  Review a proposed MAO-only routing table (no connections)",
  "                                desktop, teaching, continuous, transfer, direct, browser, batch",
  "  --dry-run                     Validate without invoking the business action",
  "  --apply --request-id ID --revision REV   Explicit CLI write, no automatic retry",
  "  --json                        JSON is the default for command results",
  "Example: bun mcp2cli.ts --demo orders.inspect --id test --limit 2"
].join("\n");
function popFlag(argv:string[],key:string){
  const i=argv.indexOf(key);if(i<0)return false;
  argv.splice(i,1);check(!argv.includes(key),"DUPLICATE_OPTION");return true;
}
function value(argv:string[],key:string){
  const i=argv.indexOf(key);if(i<0)return;
  const s=argv[i+1];check(!!s&&!s.startsWith("--"),"OPTION_VALUE");
  argv.splice(i,2);check(!argv.includes(key),"DUPLICATE_OPTION");return s;
}
async function input(argv:string[],props:Obj){
  const json=value(argv,"--input"),stdin=popFlag(argv,"--stdin");
  if(json!==undefined||stdin){
    check(argv.length===0&&!(stdin&&json!==undefined),"INPUT_CONFLICT");
    let raw=json??"";
    if(stdin){
      const parts:Uint8Array[]=[];let length=0;
      for await(const chunk of Bun.stdin.stream()){length+=chunk.length;check(length<=MAX,"SIZE_LIMIT");parts.push(chunk)}
      raw=Buffer.concat(parts).toString("utf8");
    }
    const result=parse(raw);
    check(obj(result),"EXPECTED_OBJECT"); return result;
  }
  const args:Obj=Object.create(null);
  for(let i=0;i<argv.length;i+=2){
    const k=argv[i].slice(2),v=argv[i+1];
    check(argv[i].startsWith("--")&&own(props,k)&&v!==undefined&&!own(args,k),"BAD_ARGUMENT");
    args[k]=props[k]?.type==="string"?v:parse(v);
  }
  return args;
}
async function manifest():Promise<Source[]>{
  const file=process.env.MAO_MCP2CLI_MANIFEST;
  check(file&&isAbsolute(file),"MANIFEST_REQUIRED");
  const config=Bun.file(file);check(config.size<=MAX,"SIZE_LIMIT");
  const doc=parse(await config.text());
  check(doc?.version===1&&Array.isArray(doc.sources),"BAD_MANIFEST");
  for(const item of doc.sources){
    if(item?.protocol==="openapi"&&typeof item.spec==="string")item.spec=resolve(dirname(file),item.spec);
  }
  return doc.sources;
}
async function cli(argv:string[]){
  const demoMode=popFlag(argv,"--demo"),json=popFlag(argv,"--json");
  if(!argv.length||popFlag(argv,"--help")){
    if(json)return {help};
    console.log(help);return;
  }
  const cmd=argv.shift()!;
  if(cmd==="policy"){
    check(argv.length===1,"SCENE_REQUIRED");
    return (await import("./policy")).reviewScene(argv[0]);
  }
  const demo=demoMode?(await import("./fixtures")).demo():undefined;
  let catalog:Catalog|undefined;
  let durable:Mcp2CliLedger|undefined;
  try{
    const sources=demo?.sources??await manifest();
    const stateRoot=process.env.MAO_MCP2CLI_STATE ?? join(process.cwd(),".mao");
    mkdirSync(stateRoot,{recursive:true});
    durable=new Mcp2CliLedger(join(stateRoot,"mcp2cli.sqlite"));
    const sourceView=()=>sources.map(s=>({id:s.id,machine:s.machine,protocol:s.protocol,
      native:Object.values(s.allow).filter(g=>g.surface==="native").length,
      cli:Object.values(s.allow).filter(g=>g.surface==="cli").length}));
    if(cmd==="sources"||cmd==="doctor"||cmd==="serve"){
      check(!argv.length,"UNEXPECTED_ARGUMENT");
      catalog=new Catalog(sources,undefined,demoMode,durable);
      if(cmd==="sources")return {sources:sourceView()};
      await catalog.open(cmd==="serve"?"native":undefined);
      if(cmd==="serve"){await serve(catalog);return}
      return {mode:demo?"loopback":"manifest",bun:Bun.version,sources:sourceView(),
        native:catalog.list("native").map(e=>e.id),cli:catalog.list("cli").map(e=>e.id)};
    }
    const list=cmd==="list",key=list?undefined:(cmd==="describe"||cmd==="call"?argv.shift():cmd);
    if(!list)check(key&&key.includes("."),"ACTION_NAME_REQUIRED");
    const search=list?value(argv,"--search")?.toLowerCase():undefined;
    const name=list?argv.shift():key!.split(".")[0];
    const selected=sources.filter(s=>!name||s.id===name);
    check(selected.length,"SOURCE_NOT_FOUND");
    catalog=new Catalog(selected,undefined,demoMode,durable);
    await catalog.open("cli");
    if(list){
      check(argv.length===0,"UNEXPECTED_ARGUMENT");
      return {items:catalog.list("cli").filter(e=>!search||(e.id+" "+e.description).toLowerCase().includes(search))};
    }
    const info=catalog.describe(key!,"cli");
    if(cmd==="describe"){check(!argv.length,"UNEXPECTED_ARGUMENT");return info}
    const dry=popFlag(argv,"--dry-run"),apply=popFlag(argv,"--apply"),requestId=value(argv,"--request-id"),revision=value(argv,"--revision");
    check(!(dry&&apply),"INPUT_CONFLICT");
    return await catalog.call(key!,"cli",await input(argv,info.inputSchema.properties??{}),{dry,apply,requestId,revision});
  }finally{await catalog?.close();durable?.close();demo?.close()}
}
if(import.meta.main){
  const args=process.argv.slice(2);
  try{
    const data=await cli([...args]);
    if(data!==undefined)console.log(JSON.stringify({ok:true,result:data}));
  }catch(e){
    const error=failure(e);
    (args.includes("serve")?console.error:console.log)(JSON.stringify(error));
    process.exitCode=e instanceof Fault&&e.effect==="unknown"?3:1;
  }
}
