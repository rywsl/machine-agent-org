import {type Obj,Fault,check,failure,lines,obj,own,parse,validate} from "./common";
import {Catalog} from "./catalog";
import {LEGACY,MODERN} from "./mcp";

const serverInfo={name:"mao-capabilities-review",version:"0.1"};
const capabilities={tools:{listChanged:false}};
type Permit=(id:string,params:Obj,revision:string)=>Promise<string|undefined>;

// Native requests directly address one declared tool. No list/resolve prerequisite.
export function session(catalog:Catalog,authorize?:Permit){
  let phase:"new"|"initializing"|"ready"="new";
  return async function handle(q:Obj){
    const version=q?.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
    const modern=version===MODERN;
    const rpc=(value:Obj)=>{
      const result={...value};
      if(modern){
        result.resultType="complete";
        result._meta={...value._meta,"io.modelcontextprotocol/serverInfo":serverInfo};
        if(q.method==="server/discover"||q.method==="tools/list"){
          result.ttlMs=0;result.cacheScope="private";
        }
      }else delete result.resultType;
      return {jsonrpc:"2.0",id:q.id,result};
    };
    const error=(code:number,message:string)=>({jsonrpc:"2.0",id:q?.id??null,error:{code,message}});
    if(q?.jsonrpc!=="2.0"||typeof q.method!=="string")return error(-32600,"Invalid request");
    if(!own(q,"id")){
      if(q.method==="notifications/initialized"&&phase==="initializing")phase="ready";
      return null;
    }
    if(version!==undefined&&!modern)return {...error(-32022,"Unsupported protocol version"),
      error:{code:-32022,message:"Unsupported protocol version",data:{supported:[MODERN,LEGACY],requested:version}}};
    if(modern&&!obj(q.params._meta["io.modelcontextprotocol/clientCapabilities"]))return error(-32602,"Missing client capabilities");
    if(q.method==="ping")return rpc({});
    if(q.method==="server/discover"&&modern)return rpc({capabilities:{tools:{}},supportedVersions:[MODERN]});
    if(q.method==="initialize"&&!modern&&phase==="new"){
      phase="initializing"; return rpc({protocolVersion:LEGACY,serverInfo,capabilities});
    }
    if(!modern&&phase!=="ready")return error(-32002,"Not initialized");
    if(q.method==="tools/list")return rpc({tools:catalog.nativeTools()});
    if(q.method!=="tools/call")return error(-32601,"Method not found");
    try{
      const id=q.params?.name,args=q.params?.arguments??{};
      check(typeof id==="string"&&obj(args),"BAD_CALL");
      const entry=catalog.describe(id,"native");
      validate(args,entry.inputSchema);
      const rid=entry.effect==="write"?await authorize?.(id,args,entry.revision):undefined;
      const receipt=await catalog.call(id,"native",args,{requestId:rid,apply:!!rid,revision:entry.revision}) as Obj;
      const payload=receipt.data;
      // Preserve MCP-rich content, including image blocks, instead of serializing everything as text.
      if(entry.protocol==="mcp")return rpc({...payload,_meta:{"mao/receipt":{id,revision:entry.revision,status:receipt.status}}});
      return rpc({content:[{type:"text",text:JSON.stringify(payload)}],structuredContent:{data:payload},
        _meta:{"mao/receipt":{id,revision:entry.revision,status:receipt.status}}});
    }catch(cause){
      if(cause instanceof Fault&&cause.code==="ACTION_NOT_AVAILABLE")return error(-32602,"Unknown tool");
      return rpc({isError:true,content:[{type:"text",text:JSON.stringify(failure(cause))}]});
    }
  };
}

export async function serve(c:Catalog,authorize?:Permit){
  const handle=session(c,authorize);
  for await(const line of lines(Bun.stdin.stream())){
    if(!line.trim())continue;
    let reply:Obj|null;
    try{reply=await handle(parse(line))}
    catch{reply={jsonrpc:"2.0",id:null,error:{code:-32700,message:"Parse error"}}}
    if(reply)await Bun.write(Bun.stdout,JSON.stringify(reply)+"\n");
  }
}
