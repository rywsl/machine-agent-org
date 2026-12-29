import { createPublicKey, verify } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { canonicalBytes, digestBytes, digestFileSync, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { FactoryError } from "./legacy/errors";
import { ManagedDatabase } from "./sqlite";

export const crossDeskProtocol = "mao.crossdesk.local/1";
export type HostRuntimeArtifact = {name:string; url:string; digest:string; size:number};
export type McuBundle = {version:string; ortSha256:string; modelSha256:string; providers:readonly string[]};
export type HostRelease = {
  component: "host" | "library"; platform: string; arch: string; version: string; source: string;
  protocol: string; digest: string; size: number;
  abi?: "mao-computer-use-runtime/1";
  mcu?: McuBundle;
  runtime?: HostRuntimeArtifact[];
  channel?:{sequence:number;expiresAt:string;fallbackDigest?:string};
};
export type CrossDeskArtifactKind = HostRelease["component"];
export type CrossDeskReleaseConfig = {
  publicKey: string;
  manifest: string;
  requireChannel?: boolean;
  cache?: string;
  allowLocalFiles?: boolean;
};
export type CrossDeskReleaseConfigSource = CrossDeskReleaseConfig | (() => CrossDeskReleaseConfig | undefined);
type Settings = { key: string; manifest: string; cache: string; requireChannel?:boolean; allowLocalFiles?:boolean };
type Signed = {manifest:HostRelease;signature:string};
type Health = (path:string,signal:AbortSignal)=>Promise<void>;
export async function preflightHost(path:string,signal:AbortSignal) {
  signal.throwIfAborted();
  const env:Record<string,string>={};
  for (const k of ["SystemRoot","WINDIR"]) if(process.env[k])env[k]=process.env[k]!;
  const child=Bun.spawn([path,"--self-test"],{stdin:"ignore",stdout:"pipe",stderr:"ignore",env,timeout:5000,
    ...(process.platform==="win32" && {windowsHide:true})});
  const cancel=()=>{if(child.exitCode===null)child.kill(9);};
  signal.addEventListener("abort",cancel,{once:true});
  try {
    const read=child.stdout.getReader();
    let output="";
    for(;;) {
      const part=await read.read();
      if(part.done)break;
      output+=new TextDecoder().decode(part.value);
      if(output.length>1024)throw invalid();
    }
    signal.throwIfAborted();
    if(await child.exited!==0)throw invalid();
    const reply=JSON.parse(output);
    if(reply?.component!=="host" || reply.protocol!==crossDeskProtocol || reply.probe!==1 || reply.input!==false)throw invalid();
  } finally {
    signal.removeEventListener("abort",cancel);
    cancel();
    await child.exited;
  }
}
export async function preflightLibrary(path:string, signal:AbortSignal) {
  signal.throwIfAborted();
  try {
    const ffi = await import("bun:ffi");
    signal.throwIfAborted();
    const library = ffi.dlopen(path, {
      mao_computer_use_runtime_create: { args: ["cstring"], returns: "ptr" },
      mao_computer_use_runtime_request: { args: ["ptr", "cstring"], returns: "ptr" },
      mao_computer_use_runtime_free_response: { args: ["ptr"], returns: "void" },
      mao_computer_use_runtime_destroy: { args: ["ptr"], returns: "void" },
    });
    try {
      for (const name of ["mao_computer_use_runtime_create", "mao_computer_use_runtime_request", "mao_computer_use_runtime_free_response", "mao_computer_use_runtime_destroy"])
        if (typeof (library.symbols as Record<string, unknown>)[name] !== "function") throw invalid();
    } finally { library.close(); }
  } catch { throw invalid(); }
}
const invalid = () => new FactoryError("CROSSDESK_RELEASE_INVALID", "无法验证桌面组件，请检查发行配置");

function approved(manifest: HostRelease, signature: string, key: string) {
  const publicKey = createPublicKey(key);
  if (typeof signature!=="string" || signature!==Buffer.from(signature,"base64").toString("base64") ||
      Object.keys(manifest).some(field=>!["component","platform","arch","version","source","protocol","digest","size","abi","mcu","runtime","channel"].includes(field))) throw invalid();
  if (manifest.mcu !== undefined) {
    if (manifest.component !== "library" || !manifest.mcu || typeof manifest.mcu !== "object" || Array.isArray(manifest.mcu)
      || Object.keys(manifest.mcu).some(field=>!["version","ortSha256","modelSha256","providers"].includes(field))
      || typeof manifest.mcu.version !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(manifest.mcu.version)
      || typeof manifest.mcu.ortSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(manifest.mcu.ortSha256)
      || typeof manifest.mcu.modelSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(manifest.mcu.modelSha256)
      || !Array.isArray(manifest.mcu.providers) || manifest.mcu.providers.length < 1 || manifest.mcu.providers.length > 8
      || manifest.mcu.providers.some(provider=>typeof provider !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(provider))) throw invalid();
  }
  if (manifest.runtime !== undefined) {
    if (!Array.isArray(manifest.runtime) || manifest.runtime.length > 16) throw invalid();
    const names = new Set<string>();
    for (const item of manifest.runtime) {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(field=>!["name","url","digest","size"].includes(field))
        || typeof item.name !== "string" || item.name.length < 10 || item.name.length > 192 || !/^runtime\/vdd\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(item.name)
        || names.has(item.name) || typeof item.url !== "string" || item.url.length < 1 || item.url.length > 2048 || /[\r\n]/.test(item.url)
        || typeof item.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(item.digest)
        || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > 128 * 1024 * 1024) throw invalid();
      names.add(item.name);
    }
  }
  if (publicKey.asymmetricKeyType !== "ed25519" || !verify(null, canonicalBytes(manifest), publicKey, Buffer.from(signature,"base64"))
      || !["host", "library"].includes(manifest.component) || manifest.component === "library" && manifest.abi !== "mao-computer-use-runtime/1"
      || manifest.component === "library" && !manifest.mcu
      || manifest.runtime !== undefined && manifest.component !== "library"
      || manifest.component === "host" && manifest.abi !== undefined
      || manifest.platform !== process.platform || manifest.arch !== process.arch
      || manifest.protocol !== crossDeskProtocol || !/^[0-9a-f]{40}$/.test(manifest.source)
      || !/^[a-zA-Z0-9._-]{1,64}$/.test(manifest.version) || !/^sha256:[0-9a-f]{64}$/.test(manifest.digest)
      || !Number.isSafeInteger(manifest.size) || manifest.size <= 0 || manifest.size > 128 * 1024 * 1024) throw invalid();
}

async function download(value: string, limit: number, signal: AbortSignal, allowLocalFiles = false) {
  const url = new URL(value);
  if (url.protocol === "file:") {
    if (!allowLocalFiles || url.username || url.host && url.host !== "localhost" || url.search || url.hash) throw invalid();
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
      if (process.platform === "win32" && /^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
      if (!path) throw new Error("empty file URL");
    } catch { throw invalid(); }
    const bytes = readFileSync(path);
    if (bytes.length > limit) throw invalid();
    return bytes as Uint8Array;
  }
  if (url.username || url.password || url.hash || (url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) throw invalid();
  const response = await fetch(url, { redirect:"error", signal:AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw invalid();
  }
  const reader = response.body.getReader();
  let length = 0;
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > limit) throw invalid();
      parts.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(parts) as Uint8Array;
}

/** No network, identity, cache or host work happens until enable() is called. */
export class CrossDeskRelease {
  private loading?: { cancel: AbortController; result: Promise<string> };
  // The combined runtime is the only implicit artifact. The executable host
  // remains available only after an explicitly signed host manifest is loaded.
  private activeKind: CrossDeskArtifactKind = "library";
  constructor(private settings: () => Settings,private readonly probe:Health=preflightHost,
    private readonly clock:Clock=new SystemClock(), private readonly libraryProbe:Health=preflightLibrary) {}

  enable(): Promise<string> {
    if (this.loading) return this.loading.result;
    const cancel = new AbortController();
    const result = this.install(cancel.signal).catch(() => { throw invalid(); }).finally(() => {
      if (this.loading?.cancel === cancel) this.loading = undefined;
    });
    this.loading = { cancel, result };
    return result;
  }

  disable() {
    this.loading?.cancel.abort();
    this.loading = undefined;
  }

  /** The signed artifact kind selected by the most recent enable operation. */
  kind(): CrossDeskArtifactKind { return this.activeKind; }

  private async install(signal: AbortSignal) {
    const settings = this.settings();
    const { key, manifest: address, cache,requireChannel,allowLocalFiles } = settings;
    const raw = await download(address, 32 * 1024, signal, allowLocalFiles);
    const { manifest, signature, url } = JSON.parse(new TextDecoder().decode(raw)) as {manifest:HostRelease;signature:string;url:string};
    approved(manifest, signature, key);
    signal.throwIfAborted();
    const channel=manifest.channel;
    const selected=join(cache,"channel.sqlite");
    if(!channel){
      if(requireChannel || existsSync(selected))throw invalid();
      const path = await this.stage(manifest,cache,url,signal,allowLocalFiles);
      if (manifest.component === "library") await this.libraryProbe(path,signal);
      this.activeKind = manifest.component;
      return path;
    }
    if(Object.keys(channel).some(field=>!["sequence","expiresAt","fallbackDigest"].includes(field)) ||
      !Number.isSafeInteger(channel.sequence) || channel.sequence<1 || typeof channel.expiresAt!=="string" ||
      !Number.isFinite(Date.parse(channel.expiresAt)) || Date.parse(channel.expiresAt)<=this.clock.now().getTime() ||
      (channel.fallbackDigest!==undefined && !/^sha256:[0-9a-f]{64}$/.test(channel.fallbackDigest))) throw invalid();
    mkdirSync(cache,{recursive:true,mode:0o700});
    if(!lstatSync(cache).isDirectory())throw invalid();
    const stat=lstatSync(selected,{throwIfNoEntry:false});
    if(stat && (!stat.isFile() || stat.nlink!==1))throw invalid();
    const db=new ManagedDatabase(selected,{create:true});
    try {
      db.exec("CREATE TABLE IF NOT EXISTS host_channel (slot INTEGER PRIMARY KEY, document TEXT NOT NULL)");
      const load=()=>{
        const row=db.query<{document:string}>("SELECT document FROM host_channel WHERE slot=1").get();
        if(!row)return;
        if(Buffer.byteLength(row.document)>65536)throw invalid();
        const prior=JSON.parse(row.document) as {latest:Signed;active?:Signed};
        approved(prior.latest.manifest,prior.latest.signature,key);
        const last=prior.latest.manifest.channel?.sequence;
        if(!last || last>channel.sequence || last===channel.sequence && signature!==prior.latest.signature)throw invalid();
        if(prior.active)approved(prior.active.manifest,prior.active.signature,key);
        return prior.active;
      };
      const save=(active?:Signed)=>{
        signal.throwIfAborted();
        if(Date.parse(channel.expiresAt)<=this.clock.now().getTime())throw invalid();
        db.transaction(()=>{
          const latest=load();
          if(latest?.manifest.digest===manifest.digest && active?.manifest.digest!==manifest.digest) {
            if (active) throw invalid();
            active=latest;
          }
          const document=JSON.stringify({latest:{manifest,signature},active});
          if(Buffer.byteLength(document)>65536)throw invalid();
          db.query("DELETE FROM host_channel WHERE slot=1").run();
          db.query("INSERT INTO host_channel(slot,document) VALUES(1,?)").run(document);
        }).immediate();
      };
      const prior=load();
      const allowed=prior && prior.manifest.digest===channel.fallbackDigest ? prior:undefined;
      save(allowed);
      const verifyCached=async (item:HostRelease,link?:string)=>{
        const path=await this.stage(item,cache,link,signal,allowLocalFiles);
        await (item.component === "library" ? this.libraryProbe(path,signal) : this.probe(path,signal));
        if(!this.valid(path,item))throw invalid();
        return path;
      };
      try {
        const path=await verifyCached(manifest,url);
        this.activeKind = manifest.component;
        save({manifest,signature});
        return path;
      } catch(error) {
        signal.throwIfAborted();
        if(!allowed || allowed.manifest.digest===manifest.digest)throw error;
        const path=await verifyCached(allowed.manifest);
        this.activeKind = allowed.manifest.component;
        save(allowed);
        return path;
      }
    } finally { db.close(); }
  }

  private valid(path:string,manifest:HostRelease) {
    if (!existsSync(path)) return false;
    const info = lstatSync(path);
    return info.isFile() && info.nlink === 1 && info.size === manifest.size && digestFileSync(path) === manifest.digest;
  }

  private async stage(manifest:HostRelease,cache:string,url:string|undefined,signal:AbortSignal,allowLocalFiles = false) {
    const directory = join(cache, manifest.digest.slice(7));
    const path = join(directory, artifactName(manifest.component));
    if (existsSync(directory) && !lstatSync(directory).isDirectory())throw invalid();
    const valid = () => this.valid(path,manifest);
    if (!valid()) {
      if (!url) throw invalid();
      const bytes = await download(url, manifest.size, signal, allowLocalFiles);
      signal.throwIfAborted();
      if (bytes.length !== manifest.size || digestBytes(bytes) !== manifest.digest) throw invalid();
      mkdirSync(directory, {recursive:true, mode:0o700});
      if (!lstatSync(directory).isDirectory()) throw invalid();
      this.stageFile(path, bytes, manifest.digest, directory, signal);
      if (!valid()) throw invalid();
    }
    for (const item of manifest.runtime ?? []) {
      const sidecarPath = runtimePath(directory,item.name);
      if (this.validRuntime(sidecarPath,item)) continue;
      const bytes = await download(item.url,item.size,signal,allowLocalFiles);
      signal.throwIfAborted();
      if (bytes.length !== item.size || digestBytes(bytes) !== item.digest) throw invalid();
      const parent = dirname(sidecarPath);
      ensureDirectory(directory,parent);
      this.stageFile(sidecarPath,bytes,item.digest,parent,signal);
      if (!this.validRuntime(sidecarPath,item)) throw invalid();
    }
    return path;
  }

  private stageFile(path:string, bytes:Uint8Array, digest:string, directory:string, signal:AbortSignal) {
    const staged = join(directory, "." + randomUuid());
    try {
      writeFileSync(staged, bytes, {flag:"wx",mode:0o700});
      chmodSync(staged,0o700);
      if (digestFileSync(staged) !== digest) throw invalid();
      signal.throwIfAborted();
      try { renameSync(staged,path); }
      catch (error) { if (!existsSync(path) || digestFileSync(path) !== digest) throw error; }
    } finally { rmSync(staged,{force:true}); }
  }

  private validRuntime(path:string, item:HostRuntimeArtifact) {
    if (!existsSync(path)) return false;
    const info = lstatSync(path);
    return info.isFile() && info.nlink === 1 && info.size === item.size && digestFileSync(path) === item.digest;
  }
}

function runtimePath(directory:string, name:string) {
  const path = join(directory,...name.split("/"));
  const relativePath = relative(directory,path);
  const normalized = relativePath.replaceAll("\\","/");
  if (isAbsolute(relativePath) || normalized.startsWith("../") ||
      !(normalized === "runtime/vdd" || normalized.startsWith("runtime/vdd/"))) throw invalid();
  return path;
}

function ensureDirectory(root:string, target:string) {
  const relativePath = relative(root,target).replaceAll("\\", "/");
  if (isAbsolute(relativePath) || relativePath.startsWith("../")) throw invalid();
  let current = root;
  for (const part of relativePath.split("/").filter(Boolean)) {
    current = join(current,part);
    const stat = lstatSync(current,{throwIfNoEntry:false});
    if (!stat) mkdirSync(current,{mode:0o700});
    else if (!stat.isDirectory() || stat.nlink !== 1) throw invalid();
  }
}

function artifactName(component: CrossDeskArtifactKind) {
  if (component === "library") return process.platform === "win32" ? "mao-computer-use-runtime.dll" :
    process.platform === "darwin" ? "mao-computer-use-runtime.dylib" : "libmao-computer-use-runtime.so";
  return process.platform === "win32" ? "mao-crossdesk-host.exe" : "mao-crossdesk-host";
}

export function hostRelease(root: string, env: NodeJS.ProcessEnv, configured?: CrossDeskReleaseConfigSource) {
  return new CrossDeskRelease(() => {
    const resolved = typeof configured === "function" ? configured() : configured;
    const keyPath = resolved?.publicKey ?? env.MAO_CROSSDESK_PUBLIC_KEY;
    const manifest = resolved?.manifest ?? env.MAO_CROSSDESK_MANIFEST;
    if (!keyPath || !manifest) throw invalid();
    return { key: resolved ? keyPath : readFileSync(keyPath,"utf8"), manifest,
      cache:resolved?.cache ?? join(root,"crossdesk","releases"),
      requireChannel:resolved?.requireChannel ?? true,
      allowLocalFiles:resolved?.allowLocalFiles === true };
  });
}
