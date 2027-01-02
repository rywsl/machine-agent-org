import { digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { FactoryError } from "./legacy/errors";
import { crossDeskProtocol, type CrossDeskRelease } from "./crossdesk-release";
import { crossDeskHostError, startCrossDeskLibrary, type NativeDesktopPipe } from "./crossdesk-library";
import type { BrowserInput } from "./managed-browser";
import { CrossDeskApplicationCatalog } from "./crossdesk-application-catalog";
import type { Action, Obj, Provider } from "./capabilities/common";

const unavailable = () => new FactoryError("CROSSDESK_UNAVAILABLE", "此桌面连接已失效或未获授权");
export const desktopAccountId = "::mao-desktop";
export function desktopPlatformTitle(platform = process.platform) {
  return platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : platform === "win32" ? "Windows" : platform;
}
export type ControlGeometry={role:string;box:number[];enabled:boolean;checked?:boolean};
const controlRoles = new Set(["button", "textbox", "combobox", "listbox", "list", "tree", "label", "checkbox"]);
export function normalizeControlGeometry(elements: unknown, width: number, height: number): ControlGeometry[] | undefined {
  if (elements === undefined) return undefined;
  if (!Array.isArray(elements) || elements.length > 256) throw new Error("CROSSDESK_CONTROL_GEOMETRY_INVALID");
  const controls: ControlGeometry[] = [];
  for (const item of elements) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("CROSSDESK_CONTROL_GEOMETRY_INVALID");
    const value = item as Record<string, unknown>, box = value.box;
    if (typeof value.role !== "string" || !controlRoles.has(value.role) || !Array.isArray(box) || box.length !== 4
      || !box.every(Number.isSafeInteger) || box[0] < 0 || box[1] < 0 || box[2] <= box[0] || box[3] <= box[1]
      || box[2] > width || box[3] > height || typeof value.enabled !== "boolean"
      || (value.role === "checkbox" ? typeof value.checked !== "boolean" : value.checked !== undefined)) {
      throw new Error("CROSSDESK_CONTROL_GEOMETRY_INVALID");
    }
    controls.push({ role: value.role, box: [...box] as number[], enabled: value.enabled,
      ...(value.role === "checkbox" && { checked: value.checked as boolean }) });
  }
  return controls;
}
export type CheckboxEnable={type:"enable_checkbox";box:[number,number,number,number]};
type Reply = { status?:string; mode?:string; targetScope?:string; displayKey?:unknown; displayRevision?:unknown; displays?:unknown; displayEvents?:boolean;
  code?:string; error?:string;
  elements?:unknown; ok:boolean; epoch:number; writer?:string; frame?:number; format?:string; width?:number; height?:number; pixels?:string|Uint8Array; sourceSequence?:number };
export type DesktopFrame = { elements?:ControlGeometry[]; width:number; height:number; frame:number; sourceSequence?:number; pixels:Uint8Array; generation:string };
export type DesktopPreview = { width:number; height:number; pixels:Uint8Array; generation:string; displayKey:string; displayRevision:string };
export type DesktopCommand = (op:string, args:Record<string,unknown>) => Promise<Reply>;
export type DesktopTab = {accountId:string; id:string; title:string; url:string; desktop:true};
export type DesktopDisplay = {
  key:string; label:string; kind:"physical"|"virtual"|string; primary?:boolean;
  left?:number; top?:number; width?:number; height?:number; previewUrl?:string;
};
/** Host-owned topology revision. It is intentionally opaque and may be a hash. */
export type DesktopDisplayInventory = {revision:string; displays:DesktopDisplay[]};

function displayInventory(reply:Reply):DesktopDisplayInventory {
  if (typeof reply.displayRevision !== "string" || !reply.displayRevision.trim() || reply.displayRevision.length > 256
    || !Array.isArray(reply.displays) || reply.displays.length > 256) throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器清单无效");
  const displays:DesktopDisplay[] = [];
  const seen = new Set<string>();
  for (const item of reply.displays) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器清单无效");
    const value = item as Record<string,unknown>;
    const key = value.key, label = value.label, kind = value.kind;
    if (typeof key !== "string" || !key.trim() || key.length > 192 || /[\r\n]/.test(key) || seen.has(key)
      || typeof label !== "string" || !label.trim() || label.length > 256 || /[\r\n]/.test(label)
      || (kind !== "physical" && kind !== "virtual")) throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器清单无效");
    const numeric = ["left", "top", "width", "height"] as const;
    if (numeric.some(field => value[field] !== undefined && (!Number.isSafeInteger(value[field]) || (field === "width" || field === "height") && Number(value[field]) < 1)))
      throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器清单无效");
    if (value.primary !== undefined && typeof value.primary !== "boolean") throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器清单无效");
    seen.add(key);
    displays.push({key,label,kind, ...(value.primary !== undefined && {primary:value.primary}),
      ...Object.fromEntries(numeric.filter(field => value[field] !== undefined).map(field => [field,value[field]]))} as DesktopDisplay);
  }
  return {revision:reply.displayRevision,displays};
}
/** Workbench-facing contract shared by local and clustered CrossDesk desktops. */
export type DesktopControl = {
  onChange(callback:()=>void):void;
  status():string;
  tab():DesktopTab|undefined;
  tabs?():DesktopTab[];
  selectTab?(account:string,tab:string):DesktopControl;
  matches(account:string,tab:string):boolean;
  controlStatus(account?:string,tab?:string):string;
  /** Pixel dimensions of the selected output from the last Host inventory. */
  nativeSize?():DesktopFrameSize|undefined;
  /** Frame number of the most recently confirmed capture, without capturing. */
  currentFrame?():number|undefined;
  frame(size?:DesktopFrameSize):Promise<DesktopFrame>;
  checkHumanControl(account:string,tab:string,token:string):void;
  claim(account:string,tab:string,current:()=>Promise<boolean>):Promise<{token:string}>;
  renew(account:string,tab:string,token:string):void;
  finishControl(account:string,tab:string,token:string,mode:"pause"|"clear"|"handback",current?:()=>Promise<boolean>):Promise<void>;
  input(account:string,tab:string,token:string,value:BrowserInput,current:()=>Promise<boolean>):Promise<unknown>;
  applicationCatalog?: CrossDeskApplicationCatalog;
  applicationBinding?: () => DesktopApplicationBinding;
  relay?(request:Record<string,unknown>):Promise<Record<string,unknown>>;
  /** Return the host-owned display inventory for MAO's exclusion policy. */
  displays?():Promise<DesktopDisplayInventory>;
  /** Read a bounded, input-disabled preview for one display. */
  previewDisplay?(key:string, revision:string):Promise<DesktopPreview>;
  /** Apply one exclusion change to the host-owned display policy. */
  setDisplayExcluded?(key:string, excluded:boolean, revision:string):Promise<DesktopDisplayInventory>;
  /** Create a Host-owned virtual display and return the refreshed inventory. */
  createVirtualDisplay?(width:number, height:number):Promise<DesktopDisplayInventory>;
  /** Destroy one Host-owned virtual display and return the refreshed inventory. */
  destroyVirtualDisplay?(key:string, revision:string):Promise<DesktopDisplayInventory>;
  /** Report whether this local Host can create a virtual display. */
  supportsVirtualDisplay?():boolean;
  /** Reconcile all independent local surfaces with the persisted exclusion set. */
  syncDisplayExclusions?(excludedKeys:ReadonlySet<string>, revision:string):Promise<void>;
  /** True while a display topology mutation is between its inventory and surface phases. */
  topologyPending?():boolean;
  enable():Promise<void>;
  disable(failed?:boolean):Promise<void>;
};
/** Optional capture bound used by the Web projection. Native MCU perception
 * continues to request the full display frame. */
export type DesktopFrameSize = {width:number;height:number};
type Agent = { id: string; generation: string; epoch: number; live: () => Promise<boolean>; revoke: () => void };
export type DesktopObservation={input:{width:number;height:number;rgb:Uint8Array};sourceSequence:number;sourceGeneration:string;
  independent:true;elements:ControlGeometry[]};
export type DesktopBinding = {
  /** Native read-only sources cannot gain writers via a task policy. */
  readonly readOnly?: boolean;
  observe(generation:string,epoch:number,live:()=>Promise<boolean>):Promise<DesktopObservation>;
  source: () => {surfaceId:string; sourceGeneration:string; controlDomain:string; authorityEpoch:number} | undefined;
  open: (generation:string, authorityEpoch:number, live:()=>Promise<boolean>, revoke:()=>void) => Promise<{
    read(): Promise<DesktopObservation>;
    dispatch(input:BrowserInput|CheckboxEnable, beforeInput:()=>void): Promise<boolean>;
    close():Promise<void>;
  }>;
  /** Optional host-owned application MCP discovery over the CrossDesk pipe. */
  applicationCatalog?: CrossDeskApplicationCatalog;
  registerApplicationProvider?: (applicationId:string, provider:Provider, revision:string, generation?:string)=>void;
  clearApplicationProvider?: (applicationId:string)=>void;
};
export type DesktopApplicationBinding = DesktopBinding & {
  operate:<T>(generation:string, authorityEpoch:number, action:()=>Promise<T>)=>Promise<T>;
};
export type DesktopRuntimeFactory = (binding:DesktopBinding) => import("./perception-runtime").PerceptionRuntime;

type ApplicationProviderRequest = (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Pipe = {
  send: DesktopCommand;
  close(): Promise<void>;
  exited: Promise<unknown>;
  /** Install the parent-side provider callback before the host is bound. */
  setApplicationProvider?(handler: ApplicationProviderRequest): void;
};
type DesktopLaunch = (executable:string, sessionKey?:string) => Pipe;
export type RuntimeLifecycleDetails = {
  configurationRef?: string;
  releaseId?: string;
  incidentId?: string;
  reason?: string;
};
type RuntimeLifecycleHook = (type: "start" | "ready" | "degrade" | "stop" | "stopped", details?: RuntimeLifecycleDetails) => Promise<unknown>;
type DeviceLease = Pick<import("./crossdesk-device-lease").CrossDeskDeviceLease, "start" | "stop">;

export function startCrossDesk(executable:string, sessionKey = randomUuid()): Pipe {
  const env: Record<string,string> = {};
  for (const key of ["SystemRoot","WINDIR","TMP","TEMP"]) if (process.env[key]) env[key] = process.env[key]!;
  const child = Bun.spawn([executable],{stdin:"pipe",stdout:"pipe",stderr:"pipe",env,
    ...(process.platform==="win32" && {windowsHide:true})});
  if (child.stderr) void new Response(child.stderr).text().then(text => {
    const detail = text.trim().slice(-4096);
    if (detail) console.error("CrossDesk Host stderr", detail);
  }).catch(() => undefined);
  const reader = child.stdout.getReader();
  const session = sessionKey;
  const target = randomUuid();
  let closed = false;
  let pending = Buffer.alloc(0);
  let applicationProvider: ApplicationProviderRequest | undefined;
  let writes: Promise<void> = Promise.resolve();
  const write = async (message: Record<string, unknown>) => {
    const next = writes.then(async () => {
      if (closed) throw unavailable();
      child.stdin!.write(JSON.stringify(message) + "\n");
      await child.stdin!.flush();
    });
    writes = next.catch(() => undefined);
    await next;
  };
  async function receive() {
    const limit = 96 * 1024 * 1024;
    for (;;) {
      const end = pending.indexOf(10);
      if (end >= 0) {
        const line = pending.subarray(0, end);
        pending = pending.subarray(end + 1);
        if (!line.length) continue;
        let message: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line.toString("utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid message");
          message = parsed as Record<string, unknown>;
        } catch { throw unavailable(); }
        if (message.type === "application_provider.request") {
          const requestId = message.requestId;
          try {
            if (typeof requestId !== "string" || !requestId || requestId.length > 128 || /[\r\n]/.test(requestId)
              || !applicationProvider) throw new FactoryError("CROSSDESK_APPLICATION_PROVIDER_UNAVAILABLE", "CrossDesk 应用 provider 不可用");
            const result = await applicationProvider(message);
            await write({type:"application_provider.response",requestId,ok:true,
              ...(result.result !== undefined ? {result:result.result} : result)});
          } catch (error) {
            const code = error instanceof FactoryError ? error.code : "CROSSDESK_APPLICATION_PROVIDER_UNAVAILABLE";
            const messageText = error instanceof FactoryError ? error.message : "CrossDesk 应用 provider 不可用";
            if (typeof requestId === "string" && requestId.length <= 128 && !/[\r\n]/.test(requestId))
              await write({type:"application_provider.response",requestId,ok:false,error:code,message:messageText});
          }
          continue;
        }
        return message as Reply;
      }
      if (pending.length > limit) throw unavailable();
      const part = await reader.read();
      if (part.done) throw unavailable();
      pending = Buffer.concat([pending, Buffer.from(part.value)]);
      if (pending.length > limit) throw unavailable();
    }
  }
  async function close() {
    if (!closed) {
      closed = true;
      try { child.stdin!.end(); } catch { /* A disconnected host may have closed its pipe. */ }
      const timer = setTimeout(() => { if (child.exitCode === null) child.kill(9); }, 1500);
      try { await child.exited; } finally { clearTimeout(timer); }
    } else await child.exited;
  }
  return {close,exited:child.exited,setApplicationProvider(handler) { applicationProvider = handler; }, async send(op, args) {
    if (closed) throw unavailable();
    const timer = setTimeout(() => { void close(); }, op === "bind" ? 120000 : 4000);
    try {
      await write({...args,session,target,op});
      const result = await receive();
      if (closed) throw unavailable();
      if (!result.ok) {
        const code = typeof result.code === "string" && /^[A-Z0-9_]{1,96}$/.test(result.code) ? result.code : undefined;
        if (code) throw new FactoryError(code, typeof result.error === "string" ? result.error : code);
        throw crossDeskHostError(result.error);
      }
      if (!Number.isSafeInteger(result.epoch)) throw unavailable();
      return result;
    } finally { clearTimeout(timer); }
  }};
}

function decodeDesktopFrame(reply:Reply, generation:string, structure:boolean):DesktopFrame {
  const {width,height,pixels,frame,format,elements,sourceSequence} = reply;
  if (format!=="bgrx32" || !frame || !width || !height || !pixels || ![width,height,frame].every(Number.isSafeInteger)
      || frame<1 || width<1 || height<1 || width*height>16777216) throw unavailable();
  const bytes = typeof pixels === "string" ? Buffer.from(pixels,"base64") : pixels;
  if (!(bytes instanceof Uint8Array) || bytes.length !== width*height*4) throw unavailable();
  let controls:ControlGeometry[]|undefined;
  if (structure) {
    try { controls = normalizeControlGeometry(elements, width, height); }
    catch { throw unavailable(); }
  }
  return { width,height,frame,...(Number.isSafeInteger(sourceSequence) && {sourceSequence}),pixels:bytes,generation,...(structure && {elements:controls}) };
}

function desktopObservation(frame:DesktopFrame, sourceSequence:number):DesktopObservation {
  const {width,height,pixels,generation}=frame;
  const rgb = new Uint8Array(width*height*3);
  for (let i=0,j=0;i<pixels.length;i+=4) {
    rgb[j++]=pixels[i+2]; rgb[j++]=pixels[i+1]; rgb[j++]=pixels[i];
  }
  return {input:{width,height,rgb},sourceSequence,sourceGeneration:generation,
    independent:true,elements:frame.elements??[]};
}

/** Trusted, local Windows embedding only. The supervisor owns the selected
 * process identity and the grant. Neither is accepted from an Agent or Web
 * request. A window binding never joins the display inventory or relay. */
export async function openCrossDeskWindowCapture(options:{
  release:Pick<CrossDeskRelease,"enable"|"disable"|"kind">;
  window:{hwnd:number;pid:number;created:string};
  current:()=>Promise<boolean>;
  lifecycle:RuntimeLifecycleHook;
}):Promise<DesktopBinding & {close():Promise<void>}> {
  const {release,current,lifecycle}=options;
  const {hwnd,pid,created}=options.window;
  if (process.platform!=="win32" || !Number.isSafeInteger(hwnd) || hwnd<1 ||
      !Number.isSafeInteger(pid) || pid<1 || pid>0xffffffff || typeof created!=="string" || !/^[1-9][0-9]{0,19}$/.test(created) ||
      !await current()) throw unavailable();
  const sourceGeneration=randomUuid(), surfaceId="desktop.window."+randomUuid();
  const source={sourceGeneration,surfaceId,authorityEpoch:1,controlDomain:surfaceId};
  await lifecycle("start");
  let pipe:NativeDesktopPipe|Pipe|undefined;
  let closing:Promise<void>|undefined, previous=0;
  const close=()=>closing??=(async()=>{
    try { await pipe?.close(); }
    finally {
      release.disable();
      await lifecycle("stop");
      await lifecycle("stopped");
    }
  })();
  // The library worker may be waiting for a non-responsive window. Fence
  // late replies and let the existing bounded pipe/worker teardown drain it.
  const request=async(op:"bind"|"capture",args:Record<string,unknown>)=>{
    if (closing || !pipe) throw unavailable();
    const timer=setTimeout(()=>{void close().catch(()=>undefined);},4000);
    try {
      const reply=await pipe.send(op,args);
      if (closing || !reply.ok || reply.writer!=="") throw unavailable();
      return reply;
    } finally { clearTimeout(timer); }
  };
  try {
    const path=await release.enable();
    if (!await current()) throw unavailable();
    pipe=release.kind()==="library" ? startCrossDeskLibrary(path) : startCrossDesk(path);
    const bound=await request("bind",{protocol:crossDeskProtocol,targetScope:"window",window:{hwnd,pid,created},readonly:true,structure:true});
    if (bound.epoch!==1 || bound.mode!=="watch" || bound.targetScope!=="window" ||
        !("readonly" in bound) || bound.readonly!==true || !await current()) throw unavailable();
    await lifecycle("ready");
  } catch (error) {
    try { await lifecycle("degrade",{reason:"window_binding_failed"}); } finally { await close(); }
    throw error;
  }
  void pipe.exited.then(close,close).catch(()=>undefined);
  let pending=Promise.resolve();
  return {
    readOnly:true,
    source:()=>closing ? undefined : {...source},
    async open(){throw unavailable();},
    observe(generation,epoch,live) {
      const read=pending.then(async()=>{
        if (closing || generation!==sourceGeneration || epoch!==source.authorityEpoch || !await live()) throw unavailable();
        try {
          if (!await current() || closing) throw unavailable();
          const reply=await request("capture",{epoch,structure:true});
          if (reply.epoch!==epoch || !await current() || closing) throw unavailable();
          const frame=decodeDesktopFrame(reply as Reply,sourceGeneration,true);
          if (!frame.elements || frame.frame<=previous) throw unavailable();
          previous=frame.frame;
          const observation=desktopObservation(frame,frame.frame);
          if (!await live() || !await current() || closing) throw unavailable();
          return observation;
        } catch (error) {
          await close();
          throw error;
        }
      });
      pending=read.then(()=>undefined,()=>undefined);
      return read;
    },
    close,
  };
}

type BitmapScaleMap = { source:number; target:number; map:Uint32Array };
const bitmapScaleMaps = new Map<string,BitmapScaleMap>();
function bitmapScaleMap(source:number,target:number):Uint32Array {
  const key = `${source}/${target}`;
  const cached = bitmapScaleMaps.get(key);
  if (cached) return cached.map;
  const map = new Uint32Array(target);
  for (let index=0; index<target; index++) map[index] = Math.floor(index * source / target);
  bitmapScaleMaps.set(key,{source,target,map});
  // Viewport resizes can otherwise retain an unbounded number of maps. The
  // most recent sizes are useful, while old sizes have no further value.
  if (bitmapScaleMaps.size > 32) bitmapScaleMaps.delete(bitmapScaleMaps.keys().next().value!);
  return map;
}

export function desktopBitmap(image:DesktopFrame, maxWidth=1920, maxHeight=1200, generation?:number) {
  const scale = Math.min(1, maxWidth / image.width, maxHeight / image.height);
  const width = Math.max(1, Math.floor(image.width*scale)), height = Math.max(1, Math.floor(image.height*scale));
  // Build the optional workbench envelope and BMP in one allocation.
  const offset = generation === undefined ? 0 : 4;
  const packet = new Uint8Array(offset+54+width*height*4);
  if (generation !== undefined) new DataView(packet.buffer).setUint32(0,generation);
  const bytes = packet.subarray(offset);
  const info = new DataView(packet.buffer,offset);
  bytes.set([66,77]);
  for (const [offset,value] of [[2,bytes.length],[10,54],[14,40],[18,width],[22,-height],[34,bytes.length-54]]) {
    info.setInt32(offset,value,true);
  }
  info.setUint16(26,1,true);
  info.setUint16(28,32,true);
  // CrossDesk can already produce a frame bounded to the browser viewport.
  // Copying that BGRX payload directly avoids a per-pixel DataView loop on
  // every frame. The old loop is kept for the occasional aspect-preserving
  // fallback when the source still needs a second scale.
  if (width === image.width && height === image.height) {
    bytes.set(image.pixels,54);
    return packet;
  }
  const from = new DataView(image.pixels.buffer,image.pixels.byteOffset,image.pixels.byteLength);
  const xMap = bitmapScaleMap(image.width,width);
  const yMap = bitmapScaleMap(image.height,height);
  for (let y=0;y<height;y++) {
    const row = yMap[y] * image.width;
    for (let x=0;x<width;x++) info.setUint32(54+4*(y*width+x),from.getUint32((row+xMap[x])*4));
  }
  return packet;
}

export function checkboxState(elements:ControlGeometry[],box:CheckboxEnable["box"]) {
  if (!Array.isArray(box) || box.length!==4 || !box.every(Number.isSafeInteger)) return;
  const matches=elements.filter(item=>item.role==="checkbox" && item.box.every((n,i)=>n===box[i]));
  if (matches.length===1 && matches[0].enabled) return matches[0].checked;
}

function wire(input:BrowserInput | {type:"clipboard";action:"paste";text:string}) {
  if (input.type === "text" || input.type === "clipboard" && input.action === "paste") {
    if (typeof input.text !== "string" || !input.text.length || input.text.length > 256 || input.text.includes("\0")) throw unavailable();
    return {type:13,text:input.text};
  }
  if (input.type === "key" && Number.isSafeInteger(input.keyCode) && input.keyCode! > 0 && input.keyCode! < 255) {
    return {type:1,keyboard:{key_value:input.keyCode,flag:input.action === "down" ? 0 : 1}};
  }
  if (input.type !== "mouse" || !input.normalized || ![input.x,input.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1)) throw unavailable();
  const button = input.button === "right" ? 3 : input.button === "middle" ? 5 : 1;
  const delta = input.deltaY || input.deltaX || 0;
  const flag = input.action === "move" ? 0 : input.action === "down" ? button : input.action === "up" ? button+1 : input.deltaY ? 7 : 8;
  return {type:0,mouse:{x:input.x,y:input.y,flag,s:0,...(flag>=7 && {wheel_delta:Math.trunc(Math.max(-1200,Math.min(1200,-delta)))})}};
}

export class LocalDesktop {
  private mode: "off"|"connecting"|"watch"|"paused"|"failed" = "off";
  private generation = "";
  private pipe?: Pipe;
  private connecting?: Promise<void>;
  private tail:Promise<unknown> = Promise.resolve();
  private epoch = 1;
  private seq = 0;
  private token?:string;
  private agent?:Agent;
  private agentAllowed = false;
  private previewActive = false;
  private requireDisplayEvents = false;
  private handoff = false;
  private authority = 0;
  private sourceSequence = 0;
  private last?:DesktopFrame;
  private pulse?:ReturnType<typeof setInterval>;
  private capture?:Promise<DesktopFrame>;
  private captureSize?:DesktopFrameSize;
  private displayInventory?:DesktopDisplayInventory;
  private displayKey?:string;
  private displayLabel?:string;
  private until = 0;
  private readonly changeListeners = new Set<()=>void>();
  private runtimeLifecycleHook?: RuntimeLifecycleHook;
  private runtimeLifecycleStarted = false;
  private deviceLease?: DeviceLease;
  currentFrame() { return this.last?.frame; }
  private readonly applicationProviders = new Map<string,{provider:Provider;revision:string;generation:string}>();
  readonly applicationCatalog = new CrossDeskApplicationCatalog(async (op, args) => this.serial(async () => {
    if (this.mode !== "watch" || this.handoff || this.token || this.agent) throw unavailable();
    return await this.send(op, args) as unknown as Record<string, unknown>;
  }));
  constructor(private release: Pick<CrossDeskRelease,"enable"|"disable"> & { kind?:()=>"host"|"library" },
    private launch: DesktopLaunch = startCrossDesk, private clock: Clock = new SystemClock(), private sessionKey = randomUuid()) {}

  supportsVirtualDisplay() { return process.platform === "win32"; }

  /** Attach the mandatory Machine supervisor before enabling this desktop. */
  setRuntimeLifecycleHook(hook: RuntimeLifecycleHook) {
    this.runtimeLifecycleHook = hook;
  }

  /** Attach a host-held CrossDesk device lease. It follows the desktop
   * enable/disable lifecycle and is never started while the desktop is off. */
  setDeviceLease(lease?: DeviceLease) {
    this.deviceLease?.stop();
    this.deviceLease = lease;
  }

  /** Register a trusted in-process provider for the host application MCP bridge.
   * The provider is reached through the same CrossDesk catalog and keeps the
   * application revision and desktop generation as hard call fences. */
  registerApplicationProvider(applicationId:string, provider:Provider, revision:string, generation=this.generation) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(applicationId) || !revision || revision.length>256 || /[\r\n]/.test(revision)
      || !generation || generation.length>256 || /[\r\n]/.test(generation) || !provider || !Array.isArray(provider.actions)
      || provider.actions.length>256) throw new FactoryError("CROSSDESK_APPLICATION_CATALOG_INVALID", "CrossDesk 应用 provider 无效");
    const names=new Set<string>();
    for (const action of provider.actions) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(action.name) || names.has(action.name)
        || !action.input || typeof action.input!=="object" || Array.isArray(action.input))
        throw new FactoryError("CROSSDESK_APPLICATION_CATALOG_INVALID", "CrossDesk 应用工具目录无效");
      names.add(action.name);
    }
    this.applicationProviders.set(applicationId,{provider,revision,generation});
  }

  clearApplicationProvider(applicationId:string) { this.applicationProviders.delete(applicationId); }

  private async applicationProviderRequest(request:Record<string,unknown>) {
    const op = request.op;
    const applicationId = request.applicationId;
    if (!(["application.catalog", "application.call", "application.resource.read", "application.prompt.get"] as unknown[]).includes(op) || typeof applicationId !== "string")
      throw new FactoryError("CROSSDESK_APPLICATION_PROVIDER_INVALID", "CrossDesk 应用 provider 请求无效");
    const local = this.applicationProviders.get(applicationId);
    if (!local || local.generation !== this.generation || this.mode !== "watch" || this.handoff || this.token || this.agent)
      throw new FactoryError("CROSSDESK_APPLICATION_PROVIDER_UNAVAILABLE", "CrossDesk 应用 provider 不可用");
    if (op === "application.catalog") return this.localApplicationCatalog(applicationId, local);
    if (op === "application.resource.read") {
      if (typeof request.uri !== "string" || request.applicationRevision !== local.revision || request.applicationGeneration !== local.generation
        || !local.provider.resources?.some(resource => resource.uri === request.uri) || typeof local.provider.readResource !== "function")
        throw new FactoryError("CROSSDESK_APPLICATION_CALL_FAILED", "CrossDesk 应用资源读取代次或资源无效");
      const result = await local.provider.readResource(request.uri);
      const serialized = JSON.stringify(result);
      if (serialized === undefined || serialized.length > 256 * 1024)
        throw new FactoryError("CROSSDESK_APPLICATION_CALL_FAILED", "CrossDesk 应用资源结果超出限制");
      return {result};
    }
    if (op === "application.prompt.get") {
      if (typeof request.name !== "string" || request.applicationRevision !== local.revision || request.applicationGeneration !== local.generation
        || !local.provider.prompts?.some(prompt => prompt.name === request.name) || typeof local.provider.getPrompt !== "function"
        || !request.arguments || typeof request.arguments !== "object" || Array.isArray(request.arguments))
        throw new FactoryError("CROSSDESK_APPLICATION_CALL_FAILED", "CrossDesk 应用提示词读取代次或提示词无效");
      const result = await local.provider.getPrompt(request.name, request.arguments as Obj);
      const serialized = JSON.stringify(result);
      if (serialized === undefined || serialized.length > 256 * 1024)
        throw new FactoryError("CROSSDESK_APPLICATION_CALL_FAILED", "CrossDesk 应用提示词结果超出限制");
      return {result};
    }
    if (typeof request.tool !== "string" || !request.input || typeof request.input !== "object" || Array.isArray(request.input)
      || request.applicationRevision !== local.revision || request.applicationGeneration !== local.generation)
      throw new FactoryError("CROSSDESK_APPLICATION_CALL_FAILED", "CrossDesk 应用调用代次或修订无效");
    const action = local.provider.actions.find(item => item.name === request.tool);
    if (!action) throw new FactoryError("CROSSDESK_APPLICATION_CALL_FAILED", "CrossDesk 应用工具未登记");
    const result = await action.invoke(request.input as Obj,
      typeof request.requestId === "string" ? request.requestId : undefined,
      {revision:local.revision,sourceGeneration:local.generation});
    const serialized = JSON.stringify(result);
    if (serialized === undefined || serialized.length > 256 * 1024)
      throw new FactoryError("CROSSDESK_APPLICATION_CALL_FAILED", "CrossDesk 应用结果超出限制");
    return {result};
  }

  private localApplicationCatalog(applicationId:string, local:{provider:Provider;revision:string;generation:string}) {
    return {
      applicationId,
      revision:local.revision,
      generation:local.generation,
      tools:local.provider.actions.map((action:Action)=>({
        name:action.name,
        description:action.description,
        inputSchema:action.input,
        ...(action.binding && typeof action.binding === "object" && !Array.isArray(action.binding)
          && (action.binding as Record<string,unknown>).readOnly===true ? {effect:"read" as const} : {effect:"write" as const}),
        ...(action.binding && typeof action.binding === "object" && !Array.isArray(action.binding)
          ? {binding:action.binding} : {}),
      })),
      ...(local.provider.resources && {resources:local.provider.resources}),
      ...(local.provider.prompts && {prompts:local.provider.prompts}),
    };
  }

  bindRuntime(factory:DesktopRuntimeFactory) {
    return factory(this.applicationBinding());
  }

  private observation(frame:DesktopFrame):DesktopObservation {
    return desktopObservation(frame,++this.sourceSequence);
  }

  applicationBinding():DesktopApplicationBinding {
    this.agentAllowed = true;
    return {
      source: () => this.mode === "watch" && !this.handoff && this.tab() ? {
        surfaceId:`desktop.${this.displayKey}`, sourceGeneration:this.generation, controlDomain:`desktop.${this.displayKey}`, authorityEpoch:this.authority,
      } : undefined,
      observe:(generation,epoch,live)=>this.serial(async()=>{
        const active=()=>this.mode==="watch" && !this.handoff && !this.token && !this.agent &&
          generation===this.generation && epoch===this.authority;
        if (!active() || !await live() || !active()) throw unavailable();
        const frame=await this.read(true);
        if (!active() || !await live() || !active()) throw unavailable();
        return this.observation(frame);
      }),
      open: (generation,epoch,live,revoke)=>this.agentSession(generation,epoch,live,revoke),
      // Drain a dispatched application call before granting human or MCU input.
      // A pending takeover prevents new calls, including calls queued earlier.
      operate: (generation,epoch,action)=>this.serial(async()=>{
        if (this.mode!=="watch" || this.handoff || this.agent || this.token ||
            generation!==this.generation || epoch!==this.authority) throw unavailable();
        const result=await action();
        if (generation!==this.generation || epoch!==this.authority) throw unavailable();
        return result;
      }),
      applicationCatalog:this.applicationCatalog,
      registerApplicationProvider:(applicationId,provider,revision,generation)=>this.registerApplicationProvider(applicationId,provider,revision,generation),
      clearApplicationProvider:(applicationId)=>this.clearApplicationProvider(applicationId),
    };
  }

  private detachAgent() {
    const agent = this.agent;
    this.agent = undefined;
    this.authority++;
    if (agent) {
      clearInterval(this.pulse);
      try { agent.revoke(); } catch { /* Local fencing is independent of the listener. */ }
    }
    return !!agent;
  }

  private async agentSession(generation:string, epoch:number, live:()=>Promise<boolean>, revoke:()=>void) {
    const agent = {id:randomUuid(),generation,epoch,live,revoke};
    let observation: {digest:string; controls:string; width:number; height:number; until:number}|undefined;
    const valid = () => this.agent === agent && generation === this.generation && epoch === this.authority
      && this.mode === "watch" && !this.handoff && !this.token;
    const verify = async () => {
      if (!valid() || !await live() || !valid()) throw unavailable();
    };
    const close = () => this.serial(async () => {
      if (this.agent === agent) {
        this.detachAgent();
        await this.send("pause");
        this.changed();
      }
    });
    await this.serial(async () => {
      if (!this.agentAllowed || this.agent || this.token || this.mode !== "watch" || this.handoff
          || this.generation !== generation || epoch !== this.authority || !await live()) throw unavailable();
      const frame = await this.read();
      if (this.handoff || !await live()) throw unavailable();
      await this.send("grant",{actor:"agent",frame:frame.frame});
      this.seq = 0;
      this.agent = agent;
      this.pulse = setInterval(() => {
        if (!valid()) return;
        void this.serial(async () => {
          await verify();
          await this.send("heartbeat",{actor:"agent",seq:++this.seq});
        }).catch(()=>close().catch(()=>undefined));
      },1500);
      this.changed();
    });
    return {
      read: () => this.serial(async () => {
        await verify();
        const frame = await this.read(true);
        await verify();
        observation = {digest:digestBytes(frame.pixels),controls:JSON.stringify(frame.elements),width:frame.width,height:frame.height,until:this.clock.monotonic()+3};
        return this.observation(frame);
      }),
      dispatch: (input:BrowserInput|CheckboxEnable,beforeInput:()=>void) => this.serial(async () => {
        await verify();
        const action = input.type==="enable_checkbox" ? {op:"enable_checkbox",box:[...input.box] as CheckboxEnable["box"]} :
          {op:"input",packet:wire(input)};
        const proof = observation;
        observation = undefined;
        if (!proof || proof.until <= this.clock.monotonic()) throw unavailable();
        const fresh = await this.read(true);
        if (JSON.stringify(fresh.elements)!==proof.controls || fresh.width!==proof.width || fresh.height!==proof.height) throw unavailable();
        if (action.box ? checkboxState(fresh.elements??[],action.box)!==false : digestBytes(fresh.pixels)!==proof.digest) throw unavailable();
        await verify();
        if (proof.until <= this.clock.monotonic()) throw unavailable();
        beforeInput();
        if (!valid()) throw unavailable();
        const reply=await this.send(action.op,{actor:"agent",seq:++this.seq,frame:fresh.frame,
          ...(action.box?{box:action.box}:{packet:action.packet})});
        if (action.box && reply.status!=="checked") throw unavailable();
        await verify();
        return true;
      }),
      close,
    };
  }

  onChange(callback:()=>void) { this.changeListeners.add(callback); }
  private changed() { for (const listener of this.changeListeners) { try { listener(); } catch { /* observers cannot break desktop control */ } } }
  status() { return this.mode; }
  tab():DesktopTab|undefined {
    return this.generation && this.displayKey && (this.mode === "watch" || this.mode === "paused")
      ? {accountId:desktopAccountId,id:this.generation,title:this.displayLabel || desktopPlatformTitle(),
        // This is a MAO-local address used only to keep desktop surfaces
        // visually consistent with ordinary browser tabs. It is never sent
        // to a browser or treated as a navigable external URL.
        url:`mao://desktop/${encodeURIComponent(this.displayKey)}`,desktop:true} : undefined;
  }
  matches(account:string,tab:string) { return account === desktopAccountId && this.tab()?.id === tab; }
  controlStatus(_account?:string,_tab?:string) { return this.token ? "human" : this.agent ? "agent" : this.mode === "paused" ? "paused" : "free"; }

  enable() {
    if (this.connecting) return this.connecting;
    if (this.tab()) return Promise.resolve();
    const generation = this.generation = randomUuid();
    this.mode = "connecting";
    this.authority++;
    this.changed();
    const work = this.start(generation).catch(async (error) => {
      if (this.generation === generation) await this.disable(true);
      // Keep the controlled FactoryError code so the workbench can explain
      // the actionable setup failure without exposing release or transport
      // diagnostics. Unknown failures remain the generic unavailable error.
      throw error instanceof FactoryError ? error : unavailable();
    }).finally(() => { if (this.connecting === work) this.connecting = undefined; });
    return this.connecting = work;
  }

  private async start(generation:string) {
    const lifecycleHook = this.runtimeLifecycleHook;
    if (!lifecycleHook) throw new FactoryError("MACHINE_RUNTIME_LIFECYCLE_REQUIRED", "本机桌面必须绑定 Machine 生命周期监管器");
    this.runtimeLifecycleStarted = true;
    try {
      await lifecycleHook("start");
      const path = await this.release.enable();
      if (this.generation !== generation) throw unavailable();
      const pipe = this.pipe = this.release.kind?.() === "library"
        ? startCrossDeskLibrary(path, this.sessionKey) as unknown as Pipe
        : this.launch(path, this.sessionKey);
      pipe.setApplicationProvider?.((request) => this.applicationProviderRequest(request));
      void pipe.exited.finally(() => { if (this.pipe === pipe) void this.disable(true); });
      const bound = await pipe.send("bind",{protocol:crossDeskProtocol,human:true,agent:this.agentAllowed});
      if (this.pipe !== pipe || bound.epoch !== 1) throw unavailable();
      this.requireDisplayEvents = process.platform === "win32" && this.release.kind?.() === "library" && bound.displayEvents !== true;
      this.epoch = 1;
      this.seq = 0;
      if (bound.mode === "display_inventory" && bound.targetScope === "display") {
        this.displayInventory = displayInventory(bound);
      } else if (bound.displayRevision === undefined && bound.displays === undefined && bound.targetScope === undefined && bound.mode === undefined) {
        // Keep older in-process test/relay adapters usable while all production
        // Hosts use the display inventory contract above. They receive a
        // private compatibility surface and never participates in display authorization.
        this.displayInventory = {revision:"legacy",displays:[{key:"legacy",label:desktopPlatformTitle(),kind:"physical"}]};
        this.displayKey = "legacy";
        this.displayLabel = desktopPlatformTitle();
      } else {
        throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "桌面 Host 未返回显示器能力");
      }
      this.mode = "watch";
      if (this.displayKey) await this.frame();
      if (this.pipe !== pipe) throw unavailable();
      await this.deviceLease?.start();
      if (this.runtimeLifecycleStarted) await lifecycleHook("ready");
      this.changed();
    } catch (error) {
      if (this.runtimeLifecycleStarted) {
        await lifecycleHook("degrade", { reason: error instanceof Error ? error.message : "CrossDesk startup failed" }).catch(() => undefined);
      }
      this.runtimeLifecycleStarted = false;
      throw error;
    }
  }

  async disable(failed = false) {
    const pipe = this.pipe;
    this.pipe = undefined;
    this.generation = "";
    this.mode = failed ? "failed" : "off";
    this.detachAgent();
    this.token = undefined;
    this.last = undefined;
    this.connecting = undefined;
    this.capture = undefined;
    this.displayInventory = undefined;
    this.displayKey = undefined;
    this.displayLabel = undefined;
    this.previewActive = false;
    this.applicationProviders.clear();
    clearInterval(this.pulse);
    this.deviceLease?.stop();
    this.release.disable();
    this.changed();
    await pipe?.close();
    if (this.runtimeLifecycleStarted && this.runtimeLifecycleHook) {
      await this.runtimeLifecycleHook("stop").catch(() => undefined);
      await this.runtimeLifecycleHook("stopped").catch(() => undefined);
    }
    this.runtimeLifecycleStarted = false;
  }

  private serial<T>(work:()=>Promise<T>):Promise<T> {
    const generation = this.generation;
    const next = this.tail.catch(() => undefined).then(() => {
      if (!this.pipe || generation !== this.generation) throw unavailable();
      return work();
    });
    this.tail = next;
    return next;
  }

  private async send(op:string, args:Record<string,unknown> = {}) {
    const pipe = this.pipe;
    if (!pipe) throw unavailable();
    // Older DLLs promote synthetic touch into the system mouse. Keep their
    // read-only projection available without granting a virtual input writer.
    if (op === "grant" && this.requireDisplayEvents &&
        this.displayInventory?.displays.find(display=>display.key===this.displayKey)?.kind !== "physical") {
      throw new FactoryError("CROSSDESK_DISPLAY_EVENTS_REQUIRED","请更新桌面组件后再接管虚拟显示器");
    }
    try {
      const reply = await pipe.send(op,{...args,epoch:this.epoch});
      if (this.pipe !== pipe || !reply.ok || reply.epoch !== this.epoch + (op === "grant" || op === "pause" ? 1 : 0)) throw unavailable();
      this.epoch = reply.epoch;
      return reply;
    } catch (error) {
      const displayFailure = error instanceof FactoryError &&
        (error.code.startsWith("CROSSDESK_DISPLAY_") || error.code.startsWith("CROSSDESK_VIRTUAL_DISPLAY_") ||
          error.code.startsWith("CROSSDESK_VDD_") || error.code === "CROSSDESK_CAPTURE_TIMEOUT" ||
          error.code === "CROSSDESK_CAPTURE_DISPLAY_MISMATCH" || error.code === "CROSSDESK_INPUT_TARGET_UNAVAILABLE");
      if (pipe === this.pipe && !displayFailure) void this.disable(true);
      throw error instanceof FactoryError ? error : unavailable();
    }
  }

  /** Return the Host-owned display inventory without exposing native handles. */
  displays():Promise<DesktopDisplayInventory> {
    return this.serial(() => this.refreshDisplays());
  }

  previewInventory() { return this.displayInventory ?? this.displays(); }

  previewDisplay(key:string, revision:string):Promise<DesktopPreview> {
    return this.serial(async () => {
      const inventory = this.displayInventory ?? await this.refreshDisplays();
      if (inventory.revision !== revision) throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
      if (!inventory.displays.some(item => item.key === key)) throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "显示器已不可用，请刷新显示器权限后重试");
      this.previewActive = true;
      const reply = await this.send("preview_display",{displayKey:key,displayRevision:revision});
      const width = reply.width, height = reply.height;
      if (reply.mode !== "display_preview" || reply.targetScope !== "display" || typeof reply.displayKey !== "string"
        || reply.displayKey !== key || typeof reply.displayRevision !== "string" || reply.displayRevision !== revision
        || reply.format !== "bgrx32" || typeof width !== "number" || !Number.isSafeInteger(width)
        || typeof height !== "number" || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 16_777_216
        || typeof reply.pixels !== "string") throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器预览无效");
      const pixels = Buffer.from(reply.pixels,"base64");
      if (pixels.length !== width * height * 4) throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器预览无效");
      return {width,height,pixels,generation:this.generation,displayKey:key,displayRevision:revision};
    });
  }

  private async refreshDisplays():Promise<DesktopDisplayInventory> {
    const reply = await this.send("list_displays");
    const inventory = displayInventory(reply);
    this.displayInventory = inventory;
    if (this.displayKey && !inventory.displays.some(item => item.key === this.displayKey)) {
      this.displayKey = undefined;
      this.displayLabel = undefined;
      this.last = undefined;
      this.changed();
    }
    return inventory;
  }

  /** Attach an allowed display to this Host surface. Exclusion itself remains
   * MAO policy state, while the Host only receives an opaque key and revision. */
  setDisplayExcluded(key:string, excluded:boolean, revision:string):Promise<DesktopDisplayInventory> {
    return this.serial(async () => {
      const inventory = this.displayInventory ?? await this.refreshDisplays();
      if (inventory.revision !== revision) throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
      const display = inventory.displays.find(item => item.key === key);
      if (!display) throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "显示器已不可用，请刷新显示器权限后重试");
      if (excluded) {
        if (this.displayKey === key) {
          await this.send("pause");
          this.displayKey = undefined;
          this.displayLabel = undefined;
          this.last = undefined;
          this.changed();
        }
        return inventory;
      }
      const reply = await this.send("select_display",{displayKey:key,displayRevision:revision});
      if (reply.targetScope !== "display" || typeof reply.displayKey !== "string" || reply.displayKey !== key
        || typeof reply.displayRevision !== "string" || reply.displayRevision !== revision)
        throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
      this.displayKey = key;
      this.displayLabel = display.label;
      this.mode = "watch";
      this.authority++;
      this.last = undefined;
      this.changed();
      return this.displayInventory ?? inventory;
    });
  }

  createVirtualDisplay(width:number, height:number):Promise<DesktopDisplayInventory> {
    return this.serial(async () => {
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 640 || width > 7680 || height < 480 || height > 4320)
        throw new FactoryError("CROSSDESK_VIRTUAL_DISPLAY_SIZE_INVALID", "虚拟显示器尺寸无效");
      const inventory = displayInventory(await this.send("create_virtual_display", {width, height}));
      this.displayInventory = inventory;
      return inventory;
    });
  }

  destroyVirtualDisplay(key:string, revision:string):Promise<DesktopDisplayInventory> {
    return this.serial(async () => {
      const inventory = this.displayInventory ?? await this.refreshDisplays();
      if (inventory.revision !== revision) throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
      const display = inventory.displays.find(item => item.key === key);
      if (!display) throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "显示器已不可用，请刷新显示器权限后重试");
      if (display.kind !== "virtual") throw new FactoryError("CROSSDESK_VIRTUAL_DISPLAY_REQUIRED", "只能关闭虚拟显示器");
      const reply = await this.send("destroy_virtual_display", {displayKey:key,displayRevision:revision});
      const refreshed = displayInventory(reply);
      this.displayInventory = refreshed;
      if (this.displayKey === key && !refreshed.displays.some(item => item.key === key)) {
        this.displayKey = undefined;
        this.displayLabel = undefined;
        this.last = undefined;
        this.changed();
      }
      return refreshed;
    });
  }

  nativeSize():DesktopFrameSize|undefined {
    const display = this.displayInventory?.displays.find(item => item.key === this.displayKey);
    return display?.width && display.height ? {width:display.width,height:display.height} : undefined;
  }

  private async read(structure=false, size?:DesktopFrameSize) {
    if (!this.displayKey) throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "尚未附加可用显示器");
    const display = this.nativeSize();
    let capture:Record<string,unknown> = structure ? {structure:true,checkboxes:true} : {};
    if (!structure && size && display?.width && display.height) {
      const scale = Math.min(1, size.width / display.width, size.height / display.height);
      capture = {width:Math.max(1, Math.floor(display.width * scale)),height:Math.max(1, Math.floor(display.height * scale))};
    }
    return this.last = decodeDesktopFrame(await this.send("capture",capture),this.generation,structure);
  }

  frame(size?:DesktopFrameSize) {
    if (!this.capture || this.captureSize?.width !== size?.width || this.captureSize?.height !== size?.height) {
      this.captureSize = size;
      const next = this.serial(() => this.read(false,size)).finally(() => { if (this.capture === next) this.capture = undefined; });
      this.capture = next;
    }
    return this.capture;
  }

  /** Stop a read-only preview before another Host attaches the same display.
   * Windows capture backends allow only one active duplication per output. A
   * preview that remains warm can therefore make the newly authorized surface
   * fail its first capture even though the display itself is healthy.
   */
  async suspendCapture() {
    const generation = this.generation;
    if (!this.pipe || !generation || !this.previewActive) return;
    await this.serial(async () => {
      if (!this.pipe || this.generation !== generation || !this.previewActive) return;
      await this.send("pause");
      this.previewActive = false;
    });
  }

  checkHumanControl(account:string,tab:string,token:string) {
    if (!this.matches(account,tab) || !token || this.token !== token || this.clock.monotonic() >= this.until) throw unavailable();
  }

  claim(account:string,tab:string,current:()=>Promise<boolean>) {
    if (this.handoff || this.token || !this.matches(account,tab)) return Promise.reject(unavailable());
    this.handoff = true;
    return this.serial(async () => {
      if (!this.matches(account,tab) || this.token || !await current()) throw unavailable();
      if (this.detachAgent()) {
        this.mode = "paused";
        await this.send("pause");
      }
      const frame = await this.read(false,{width:1280,height:720});
      if (!await current()) throw unavailable();
      await this.send("grant",{actor:"human",frame:frame.frame});
      this.seq = 0;
      this.last = undefined;
      await this.read(false,{width:1280,height:720});
      if (!await current()) {
        await this.send("pause");
        throw unavailable();
      }
      const token = this.token = randomUuid();
      this.until = this.clock.monotonic()+30;
      this.mode = "paused";
      clearInterval(this.pulse);
      this.pulse = setInterval(() => {
        if (this.token !== token) return;
        if (this.clock.monotonic() >= this.until) {
          void this.finishControl(account,tab,token,"pause").catch(()=>undefined);
          return;
        }
        void this.serial(async () => {
          if (this.token === token) await this.send("heartbeat",{actor:"human",seq:++this.seq});
        }).catch(()=>undefined);
      },1500);
      this.changed();
      return {token};
    }).finally(()=>{this.handoff=false;});
  }

  renew(account:string,tab:string,token:string) {
    this.checkHumanControl(account,tab,token);
    this.until = this.clock.monotonic()+30;
  }

  finishControl(account:string,tab:string,token:string,mode:"pause"|"clear"|"handback",current?:()=>Promise<boolean>) {
    return this.serial(async () => {
      if (!this.matches(account,tab) || this.token!==token) throw unavailable();
      clearInterval(this.pulse);
      this.token = undefined;
      this.mode = "paused";
      await this.send("pause");
      this.last = undefined;
      if (mode === "handback") {
        // The human lease is already fenced by the successful pause. A cold
        // capture or a transient frame read must not turn that completed
        // handback into a stale browser lease. The next Agent read can warm
        // the capture path again and establish its own fresh frame.
        this.authority++;
        this.mode = "watch";
        try {
          if (current && await current()) await this.read(false,{width:1280,height:720});
        } catch {
          this.last = undefined;
        }
      }
      this.changed();
    });
  }

  input(account:string,tab:string,token:string,value:BrowserInput,current:()=>Promise<boolean>) {
    const packet = wire(value);
    return this.serial(async () => {
      this.checkHumanControl(account,tab,token);
      if (!this.last || !await current()) throw unavailable();
      return this.send("input",{actor:"human",seq:++this.seq,frame:this.last.frame,packet});
    });
  }
}

/**
 * Owns one lazy CrossDesk Host surface per allowed display. The inventory
 * owner stays display-less, so discovery and exclusion updates do not expose a
 * desktop tab. Each allowed display gets an independent LocalDesktop child and
 * therefore an independent generation, lease and takeover state.
 */
export class LocalDesktopGroup implements DesktopControl {
  private readonly inventoryOwner: LocalDesktop;
  private readonly surfaces = new Map<string,LocalDesktop>();
  private activeKey?: string;
  private topologyMutation = false;
  private readonly previews = new Map<string,Promise<DesktopPreview>>();
  private listener = () => {};
  private runtimeHook?: RuntimeLifecycleHook;
  private tail:Promise<unknown> = Promise.resolve();
  private readonly sessionKey = randomUuid();
  readonly applicationCatalog = new CrossDeskApplicationCatalog(async (op,args) => {
    const catalog = this.target()?.applicationCatalog;
    if (!catalog) throw unavailable();
    if (op === "application.catalog") return await catalog.discover(String(args.applicationId));
    if (op === "application.resource.read") return {result:await catalog.readResource(String(args.applicationId),String(args.uri),String(args.applicationRevision),String(args.applicationGeneration))};
    if (op === "application.prompt.get") return {result:await catalog.getPrompt(String(args.applicationId),String(args.name),args.arguments as Obj,
      String(args.applicationRevision),String(args.applicationGeneration))};
    return {result:await catalog.callTool(String(args.applicationId),String(args.tool),args.input as Obj,String(args.applicationRevision),
      String(args.applicationGeneration),typeof args.requestId === "string" ? args.requestId : undefined)};
  });

  constructor(private readonly release: Pick<CrossDeskRelease,"enable"|"disable"> & { kind?:()=>"host"|"library" },
    private readonly launch = startCrossDesk, private readonly clock: Clock = new SystemClock()) {
    this.inventoryOwner = new LocalDesktop(release,launch,clock,this.sessionKey);
    this.inventoryOwner.onChange(() => this.changed());
  }

  setRuntimeLifecycleHook(hook: RuntimeLifecycleHook) {
    this.runtimeHook = hook;
    this.inventoryOwner.setRuntimeLifecycleHook(hook);
  }

  setDeviceLease(lease?: DeviceLease) {
    this.inventoryOwner.setDeviceLease(lease);
  }

  onChange(callback:()=>void) { this.listener = callback; }
  private changed() { try { this.listener(); } catch { /* observers cannot break desktop control */ } }
  topologyPending() { return this.topologyMutation; }
  private serial<T>(work:()=>Promise<T>):Promise<T> {
    const next = this.tail.catch(() => undefined).then(work);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  status() {
    const active = [...this.surfaces.values()].find(surface => surface.status() === "watch" || surface.status() === "paused");
    return active ? active.status() : this.inventoryOwner.status();
  }

  private target(account?:string, tab?:string) {
    if (account && tab) {
      for (const [key,surface] of this.surfaces) if (surface.matches(account,tab)) {
        this.activeKey = key;
        return surface;
      }
      return undefined;
    }
    return this.activeKey ? this.surfaces.get(this.activeKey) : [...this.surfaces.values()][0];
  }

  tabs():DesktopTab[] { return [...this.surfaces.values()].flatMap(surface => surface.tab() ? [surface.tab()!] : []); }
  tab():DesktopTab|undefined { return this.target()?.tab(); }
  matches(account:string, tab:string) { return !!this.target(account,tab); }
  selectTab(account:string, tab:string):DesktopControl {
    const target = this.target(account,tab);
    if (!target) throw new Error("桌面目标不存在");
    return target;
  }
  controlStatus(account?:string, tab?:string) { return this.target(account,tab)?.controlStatus() ?? "free"; }
  currentFrame() { return this.target()?.currentFrame?.(); }
  frame(size?:DesktopFrameSize) { const target = this.target(); return target ? target.frame(size) : Promise.reject(unavailable()); }
  checkHumanControl(account:string,tab:string,token:string) { return this.selectTab(account,tab).checkHumanControl(account,tab,token); }
  claim(account:string,tab:string,current:()=>Promise<boolean>) { return this.selectTab(account,tab).claim(account,tab,current); }
  renew(account:string,tab:string,token:string) { return this.selectTab(account,tab).renew(account,tab,token); }
  finishControl(account:string,tab:string,token:string,mode:"pause"|"clear"|"handback",current?:()=>Promise<boolean>) {
    return this.selectTab(account,tab).finishControl(account,tab,token,mode,current);
  }
  input(account:string,tab:string,token:string,value:BrowserInput,current:()=>Promise<boolean>) {
    return this.selectTab(account,tab).input(account,tab,token,value,current);
  }

  async enable() { await this.serial(async () => { await this.inventoryOwner.enable(); this.changed(); }); }

  async disable(failed = false) {
    await this.serial(async () => {
      await Promise.allSettled([...this.surfaces.values()].map(surface => surface.disable(failed)));
      this.surfaces.clear();
      this.activeKey = undefined;
      await this.inventoryOwner.disable(failed);
      this.changed();
    });
  }

  displays() { return this.serial(() => this.inventoryOwner.displays()); }
  async previewDisplay(key:string, revision:string):Promise<DesktopPreview> {
    const id = JSON.stringify([key,revision]);
    const pending = this.previews.get(id);
    if (pending) return pending;
    const preview = this.readPreview(key,revision).finally(() => this.previews.delete(id));
    this.previews.set(id,preview);
    return preview;
  }
  private readPreview(key:string, revision:string):Promise<DesktopPreview> {
    // Serialize preview with display authorization and topology mutations.
    // Otherwise a 500ms Web preview poll can start the inventory Host's DXGI
    // duplication while applyDisplayExcluded is starting a dedicated surface
    // for the same output. DXGI permits only one duplication per output, so
    // that race surfaced as DISPLAY_UNAVAILABLE/409.
    return this.serial(async () => {
      // An allowed display has its own Host surface. Reuse that surface for
      // the read-only preview so the inventory Host never opens a second DXGI
      // duplication for an output already owned by the MCU surface.
      const inventory = await this.inventoryOwner.previewInventory();
      if (inventory.revision !== revision)
        throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
      if (!inventory.displays.some(item => item.key === key))
        throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "显示器已不可用，请刷新显示器权限后重试");
      const surface = this.surfaces.get(key);
      if (surface && surface.status() !== "failed" && surface.status() !== "off") {
        const frame = await surface.frame({width:480,height:270});
        return {width:frame.width, height:frame.height, pixels:frame.pixels,
          generation:frame.generation, displayKey:key, displayRevision:revision};
      }
      return this.inventoryOwner.previewDisplay(key,revision);
    });
  }
  supportsVirtualDisplay() { return this.inventoryOwner.supportsVirtualDisplay(); }

  async setDisplayExcluded(key:string, excluded:boolean, revision:string):Promise<DesktopDisplayInventory> {
    return this.serial(async () => {
      this.topologyMutation = true;
      try { return await this.applyDisplayExcluded(key, excluded, revision); }
      finally { this.topologyMutation = false; this.changed(); }
    });
  }

  createVirtualDisplay(width:number, height:number) {
    return this.serial(async () => {
      this.topologyMutation = true;
      try { return await this.inventoryOwner.createVirtualDisplay(width,height); }
      finally { this.topologyMutation = false; this.changed(); }
    });
  }

  async destroyVirtualDisplay(key:string, revision:string):Promise<DesktopDisplayInventory> {
    return this.serial(async () => {
      this.topologyMutation = true;
      try {
        const inventory = await this.inventoryOwner.displays();
        if (inventory.revision !== revision) throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
        const display = inventory.displays.find(item => item.key === key);
        if (!display) throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "显示器已不可用，请刷新显示器权限后重试");
        if (display.kind !== "virtual") throw new FactoryError("CROSSDESK_VIRTUAL_DISPLAY_REQUIRED", "只能关闭虚拟显示器");
        await this.removeSurface(key, true);
        if (!this.inventoryOwner.destroyVirtualDisplay) throw new Error("本机不支持关闭虚拟显示器");
        return await this.inventoryOwner.destroyVirtualDisplay(key, revision);
      } finally { this.topologyMutation = false; this.changed(); }
    });
  }

  private async removeSurface(key:string, failed = false) {
    const surface = this.surfaces.get(key);
    if (!surface) return false;
    this.surfaces.delete(key);
    if (this.activeKey === key) this.activeKey = this.surfaces.keys().next().value;
    await surface.disable(failed).catch(() => undefined);
    return true;
  }

  private async applyDisplayExcluded(key:string, excluded:boolean, revision:string):Promise<DesktopDisplayInventory> {
    const inventory = await this.inventoryOwner.displays();
    if (inventory.revision !== revision) throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
    const display = inventory.displays.find(item => item.key === key);
    if (!display) throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "显示器已不可用，请刷新显示器权限后重试");
    let existing = this.surfaces.get(key);
    if (existing?.status() === "failed") {
      await this.removeSurface(key, true);
      existing = undefined;
    }
    if (excluded) {
      if (existing) {
        await this.removeSurface(key);
        this.changed();
      }
      return inventory;
    }
    if (existing) return inventory;
    // Release any warm read-only capture before a dedicated MCU surface
    // attaches the same output. Without this handoff the first child capture
    // can fail with a transient timeout and strand the browser tab in a
    // reconnect loop.
    await this.inventoryOwner.suspendCapture();
    const surface = new LocalDesktop(this.release,this.launch,this.clock,this.sessionKey);
    // The inventory owner emits lifecycle events. Child Host processes use a
    // no-op hook so one display toggle cannot duplicate Machine lifecycle
    // transitions. They still require a hook to satisfy LocalDesktop's guard.
    surface.setRuntimeLifecycleHook(async () => {});
    surface.applicationBinding();
    surface.onChange(() => {
      if (surface.status() !== "failed") {
        this.changed();
        return;
      }
      // A child Host can exit independently of MAO. Remove its tab, while
      // retaining the session-owned VDD until the explicit close operation.
      void this.serial(async () => {
        if (this.surfaces.get(key) !== surface) return;
        const removed = await this.removeSurface(key, true);
        if (!removed) return;
        this.changed();
      });
    });
    await surface.enable();
    try {
      // The independent Host may observe a fresh topology revision while it
      // starts. Resolve the same opaque key in that Host and use its revision
      // for the attach, instead of replaying the inventory owner's revision
      // into a separate process.
      const surfaceInventory = await surface.displays();
      if (!surfaceInventory.displays.some(item => item.key === key))
        throw new FactoryError("CROSSDESK_DISPLAY_NOT_FOUND", "显示器已不可用，请刷新显示器权限后重试");
      await surface.setDisplayExcluded(key,false,surfaceInventory.revision);
    } catch (error) {
      await surface.disable(true).catch(() => undefined);
      throw error;
    }
    this.surfaces.set(key,surface);
    this.activeKey ??= key;
    this.changed();
    return inventory;
  }

  async syncDisplayExclusions(excludedKeys:ReadonlySet<string>, revision:string):Promise<void> {
    await this.serial(async () => {
      this.topologyMutation = true;
      try {
        const inventory = await this.inventoryOwner.displays();
        if (inventory.revision !== revision) throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", "显示器列表已变化，请刷新显示器权限后重试");
        const excluded = new Set(excludedKeys);
        let removed = false;
        for (const key of [...this.surfaces.keys()]) {
          const missing = !inventory.displays.some(item => item.key === key);
          if (excluded.has(key) || missing) {
            removed = await this.removeSurface(key, missing) || removed;
          }
        }
        for (const display of inventory.displays) {
          if (!excluded.has(display.key)) {
            try { await this.applyDisplayExcluded(display.key, false, revision); }
            catch { this.changed(); }
          }
        }
        if (removed) this.changed();
      } finally {
        this.topologyMutation = false;
        this.changed();
      }
    });
  }

  applicationBinding():DesktopApplicationBinding {
    const binding = () => this.target()?.applicationBinding?.();
    return {
      source:() => binding()?.source(),
      observe:(generation,epoch,live) => {
        const value = binding();
        return value ? value.observe(generation,epoch,live) : Promise.reject(unavailable());
      },
      open:(generation,epoch,live,revoke) => {
        const value = binding();
        return value ? value.open(generation,epoch,live,revoke) : Promise.reject(unavailable());
      },
      operate:(generation,epoch,action) => {
        const value = binding();
        return value ? value.operate(generation,epoch,action) : Promise.reject(unavailable());
      },
      applicationCatalog:this.applicationCatalog,
      registerApplicationProvider:(applicationId,provider,revision,generation) => binding()?.registerApplicationProvider?.(applicationId,provider,revision,generation),
      clearApplicationProvider:(applicationId) => binding()?.clearApplicationProvider?.(applicationId),
    };
  }

  bindRuntime(factory:DesktopRuntimeFactory) { return factory(this.applicationBinding()); }
}
