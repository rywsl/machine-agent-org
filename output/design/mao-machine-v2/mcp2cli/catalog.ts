import {type Action,type Obj,type Provider,type Source,type Grant,Fault,check,own,validate,validateSources} from "./common";
import {mcp} from "./mcp";
import {openapi,graphql} from "./api";
import {Mcp2CliLedger} from "./ledger";
type Entry={id:string;source:Source;grant:Grant;action:Action;revision:string};
const digest=(x:unknown)=>new Bun.CryptoHasher("sha256").update(JSON.stringify(x)).digest("hex");
type Surface=Grant["surface"];
type Loader=(s:Source)=>Promise<Provider>;
const loaders:Record<Source["protocol"],Loader>={mcp,openapi,graphql};

export class Catalog{
  private entries=new Map<string,Entry>();
  private active:Provider[]=[];
  private ledger=new Map<string,{digest:string;result:Promise<unknown>}>();
  constructor(readonly sources:Source[],private load:Loader=s=>loaders[s.protocol](s),private demo=false,private durable?:Mcp2CliLedger){
    validateSources(sources);
  }
  async open(only?:Surface){
    try{
      for(const s of this.sources){
        const grants=Object.entries(s.allow).filter(([,g])=>!only||g.surface===only);
        if(!grants.length)continue;
        const projection={...s,allow:Object.fromEntries(grants)};
        const provider=await this.load(projection);
        this.active.push(provider);
        for(const a of provider.actions){
          if(!own(projection.allow,a.name))continue;
          const grant=projection.allow[a.name],id=s.id+"."+a.name;
          check(!this.entries.has(id),"DUPLICATE_ACTION",id);
          const revision=digest([id,s.machine,s.protocol,this.demo?"local-test-server":s.url,s.argv,s.bearerEnv,grant,a.input,a.binding]);
          this.entries.set(id,{id,source:s,grant,action:a,revision});
        }
        for(const [name] of grants)check(this.entries.has(s.id+"."+name),"GRANT_NOT_FOUND",s.id+"."+name);
      }
      return this;
    }catch(e){await this.close();throw e}
  }
  private lookup(id:string,surface:Surface){
    const e=this.entries.get(id);
    check(e&&e.grant.surface===surface,"ACTION_NOT_AVAILABLE");
    return e;
  }
  private view(e:Entry){
    return {id:e.id,machine:e.source.machine,protocol:e.source.protocol,surface:e.grant.surface,
      effect:e.grant.effect,description:e.action.description.slice(0,500),revision:e.revision};
  }
  list(surface:Surface){
    return [...this.entries.values()].filter(e=>e.grant.surface===surface).map(e=>this.view(e));
  }
  describe(id:string,surface:Surface){
    const e=this.lookup(id,surface);
    return {...this.view(e),inputSchema:e.action.input};
  }
  nativeTools(){
    return this.list("native").map(info=>{
      const schema=this.describe(info.id,"native").inputSchema;
      return {name:info.id,description:info.description,inputSchema:schema,annotations:{readOnlyHint:info.effect==="read"},
        _meta:{"mao/revision":info.revision}};
    });
  }
  async call(id:string,surface:Surface,args:Obj,options:{dry?:boolean;apply?:boolean;requestId?:string;revision?:string}={}){
    const e=this.lookup(id,surface);
    if(options.revision!==undefined)check(options.revision===e.revision,"STALE_REVISION");
    validate(args,e.action.input);
    const info=this.view(e),rid=options.requestId;
    if(options.dry)return {...info,status:"preview",arguments:Object.keys(args),dispatched:false};
    const write=e.grant.effect==="write";
    if(write){
      check(options.apply&&rid&&/^[a-zA-Z0-9_.:-]{1,96}$/.test(rid),"WRITE_REQUIRES_APPROVAL");
      check(!!options.revision,"WRITE_REQUIRES_REVISION");
    }
    const execute=async()=>{
      try{
        const data=await e.action.invoke(args,rid);
        return {...info,requestId:rid,status:"returned",data};
      }catch(cause){
        if(write)throw new Fault("EFFECT_UNKNOWN",cause instanceof Fault?cause.code:"TRANSPORT_ERROR","unknown");
        throw cause;
      }
    };
    if(!write||!rid)return await execute();
    const fingerprint=digest([id,e.revision,args]);
    if(this.durable){
      const operation=this.durable.begin({requestId:rid,sourceId:e.source.id,machineId:e.source.machine,actionId:id,surface,revision:e.revision,input:args});
      if(operation.state==="returned")return operation.receipt?.result;
      if(operation.state==="failed")throw new Fault("OPERATION_FAILED");
      if(operation.state==="unknown")throw new Fault("RECONCILIATION_REQUIRED");
      const lease=this.durable.claim(rid,"cli");
      try{
        const value=await execute();
        this.durable.returned(lease.leaseId,"cli",value);
        return value;
      }catch(error){
        this.durable.unknown(lease.leaseId,"cli",error instanceof Fault?error.code:"TRANSPORT_ERROR");
        throw error;
      }
    }
    const existing=this.ledger.get(rid);
    if(existing){check(existing.digest===fingerprint,"REQUEST_CONFLICT");return await existing.result}
    const result=execute();
    this.ledger.set(rid,{digest:fingerprint,result});
    return await result;
  }
  async close(){
    await Promise.allSettled(this.active.splice(0).map(p=>p.close?.()));this.entries.clear();
  }
}
