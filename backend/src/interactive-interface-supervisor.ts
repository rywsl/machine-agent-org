import { createServer, type AddressInfo } from "node:net";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { extractAuthoredProjectSource, readAuthoredProjectSourceArchive } from "./authored-project-source";
import {
  getInteractiveInterfaceProjectionAsync,
  getInteractiveInterfaceProjectionSync,
  setInteractiveInterfaceRuntimeAsync,
  setInteractiveInterfaceRuntimeSync,
  type InteractiveInterfaceProjection,
  type InteractiveInterfaceRelease,
  type InteractiveInterfaceRuntime,
  type SetInteractiveInterfaceRuntimeInput,
} from "./interactive-interface";
import { AsyncBusinessStore } from "./async-db";
import type { SqliteStore } from "./db";
import { FactoryError } from "./legacy/errors";
import { canonicalBytes, digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import type { ContainerProvider } from "../runtime/podman";
import { startOwnedLocal, type OwnedProcess } from "../runtime/local-supervision";
import type { BlobProvider } from "./providers";

type Store = SqliteStore | AsyncBusinessStore;

export type InteractiveInterfaceInstance = {
  instanceRef: string;
  releaseId: string;
  generation: number;
  endpoint: string;
  port: number;
  publicEndpoint?: string;
  alive(): Promise<boolean>;
  close(): Promise<void>;
};

export type InteractiveInterfaceStartInput = {
  interfaceId: string;
  release: InteractiveInterfaceRelease;
  generation: number;
  root: string;
};

export type InteractiveInterfaceStart = (input: InteractiveInterfaceStartInput) => Promise<InteractiveInterfaceInstance>;

export type InteractiveInterfaceSupervisorOptions = {
  store: Store;
  root: string;
  blob?: BlobProvider;
  provider?: () => ContainerProvider;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  start?: InteractiveInterfaceStart;
};

type Managed = {
  releaseId: string;
  generation: number;
  instance: InteractiveInterfaceInstance;
};

const casReference = /^cas:\/\/sha256:[0-9a-f]{64}$/;
const imageReference = /^(?:[A-Za-z0-9][A-Za-z0-9._:/-]*@)?sha256:[0-9a-f]{64}$/;
const entrypointReference = /^(?![\\/])(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const healthPathReference = /^\/(?:[A-Za-z0-9._~!$&'()*+,;=:@%\/-]*)$/;
const portValue = (value: unknown, fallback: number): number =>
  Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 65535 ? Number(value) : fallback;

function manifestString(manifest: Record<string, unknown>, key: string): string | undefined {
  const value = manifest[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function fail(code: string, message: string, detail: Record<string, unknown> = {}): never {
  throw new FactoryError(code, message, detail);
}

function validatePublicEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "交互界面用户访问地址无效"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname === "") {
    fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "交互界面用户访问地址必须是无凭据的 HTTP(S) URL");
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "非本机交互界面用户访问地址必须使用 HTTPS");
  }
  return url.href;
}

function validateRelease(release: InteractiveInterfaceRelease): { entrypoint?: string; healthPath: string; port: number; image?: string; publicEndpoint?: string } {
  const entrypoint = manifestString(release.manifest, "entrypoint");
  if (entrypoint !== undefined && !entrypointReference.test(entrypoint)) {
    fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "交互界面入口必须是源码归档内的相对路径");
  }
  const healthPath = manifestString(release.manifest, "healthPath") ?? "/";
  if (!healthPathReference.test(healthPath)) fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "交互界面健康检查路径无效");
  const image = manifestString(release.manifest, "image") ?? release.imageDigest;
  if (release.runtime === "container" && (!image || !imageReference.test(image))) {
    fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "容器交互界面必须固定镜像摘要");
  }
  if (release.runtime === "container" && release.imageDigest && image && image.split("@").at(-1) !== release.imageDigest) {
    fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "交互界面清单镜像摘要与发布摘要不一致");
  }
  const publicEndpoint = manifestString(release.manifest, "publicEndpoint");
  return { ...(entrypoint && { entrypoint }), healthPath, port: portValue(release.manifest.port, 3000), ...(image && { image }), ...(publicEndpoint && { publicEndpoint: validatePublicEndpoint(publicEndpoint) }) };
}

async function allocateLocalPort(): Promise<number> {
  const server = createServer(() => undefined);
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => resolvePromise());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? (address as AddressInfo).port : 0;
  await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
  if (!port) fail("INTERACTIVE_INTERFACE_RUNTIME_UNAVAILABLE", "无法分配交互界面本地端口");
  return port;
}

async function healthy(endpoint: string, healthPath: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const response = await fetch(endpoint + healthPath, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), proxy: "" } as RequestInit);
    await response.body?.cancel();
    return response.ok;
  } catch { return false; }
}

async function waitForHealth(clock: Clock, alive: () => boolean | Promise<boolean>, endpoint: string, healthPath: string, timeoutMs = 15_000): Promise<void> {
  const elapsedMs = () => clock.monotonic() * 1000;
  const deadline = elapsedMs() + timeoutMs;
  while (elapsedMs() < deadline) {
    if (!await alive()) fail("INTERACTIVE_INTERFACE_RUNTIME_DIED", "交互界面进程在健康检查前退出");
    if (await healthy(endpoint, healthPath, Math.min(1500, Math.max(100, deadline - elapsedMs())))) return;
    await clock.sleep(Math.min(100, Math.max(0, deadline - elapsedMs())) / 1000);
  }
  fail("INTERACTIVE_INTERFACE_HEALTH_FAILED", "交互界面未通过健康检查", { endpoint, healthPath });
}

function localInstanceRef(interfaceId: string, releaseId: string, generation: number): string {
  return digestBytes(canonicalBytes(["mao.interactive-interface-instance/1", interfaceId, releaseId, generation, randomUuid()]));
}

function controlPlaneEnvironment(options: InteractiveInterfaceSupervisorOptions): Record<string, string> {
  const source = options.env ?? process.env;
  const allowed = ["MAO_CONTROL_PLANE_URL", "MAO_CONTROL_PLANE_TOKEN", "MAO_INTERFACE_ACTOR_JSON", "MAO_INTERFACE_FORWARD_AUTH"] as const;
  return Object.fromEntries(allowed.flatMap(key => typeof source[key] === "string" && source[key]!.trim() ? [[key, source[key]!.trim()]] : []));
}

function ownedProcessInstance(process: OwnedProcess, source: string, endpoint: string, healthPath: string, port: number, ref: string, releaseId: string, generation: number): InteractiveInterfaceInstance {
  let closing: Promise<void> | undefined;
  return {
    instanceRef: ref, releaseId, generation, endpoint, port,
    alive: async () => process.alive() && await healthy(endpoint, healthPath),
    close: () => closing ??= (async () => {
      process.stop();
      await process.wait();
      await rm(source, { recursive: true, force: true });
    })(),
  };
}

async function startLocalBunInteractiveInterface(options: InteractiveInterfaceSupervisorOptions, input: InteractiveInterfaceStartInput): Promise<InteractiveInterfaceInstance> {
  if (!options.blob) fail("INTERACTIVE_INTERFACE_SOURCE_UNAVAILABLE", "交互界面源码存储不可用");
  const manifest = validateRelease(input.release);
  if (!manifest.entrypoint) fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "Bun 交互界面必须声明 entrypoint");
  const sourceRef = input.release.sourceRef;
  if (!casReference.test(sourceRef)) fail("INTERACTIVE_INTERFACE_SOURCE_INVALID", "交互界面源码引用必须是 CAS 摘要");
  const bytes = await options.blob.get(sourceRef.slice(6));
  if (digestBytes(bytes) !== sourceRef.slice(6)) fail("INTERACTIVE_INTERFACE_SOURCE_INVALID", "交互界面源码摘要不一致");
  const files = await readAuthoredProjectSourceArchive(bytes);
  const directory = resolve(options.root, "interactive-interface-instances", input.interfaceId, String(input.generation));
  const source = join(directory, "source");
  await mkdir(source, { recursive: true, mode: 0o700 });
  await extractAuthoredProjectSource(files, source);
  const entry = resolve(source, manifest.entrypoint);
  const root = resolve(source);
  if (entry !== root && !entry.startsWith(root + sep)) {
    await rm(directory, { recursive: true, force: true });
    fail("INTERACTIVE_INTERFACE_MANIFEST_INVALID", "交互界面入口必须位于源码归档内");
  }
  const port = await allocateLocalPort();
  const launchDirectory = join(directory, "supervisor");
  const outputDirectory = join(directory, "logs");
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const child = startOwnedLocal({
    directory: launchDirectory,
    generation: `${input.interfaceId}:${input.release.id}:${input.generation}`,
    cwd: source,
    command: ["bun", "--no-env-file", "run", manifest.entrypoint],
    env: { PATH: options.env?.PATH ?? process.env.PATH ?? "", ...controlPlaneEnvironment(options), PORT: String(port), HOST: "127.0.0.1", HOSTNAME: "127.0.0.1",
      MAO_INTERFACE_ID: input.interfaceId, MAO_INTERFACE_RELEASE_ID: input.release.id, MAO_INTERFACE_GENERATION: String(input.generation) },
    stdout: join(outputDirectory, "stdout.log"), stderr: join(outputDirectory, "stderr.log"), timeoutMs: 20_000,
  });
  const endpoint = `http://127.0.0.1:${port}`;
  const clock = options.clock ?? new SystemClock();
  try {
    await child.ready();
    await waitForHealth(clock, () => child.alive(), endpoint, manifest.healthPath);
    return { ...ownedProcessInstance(child, directory, endpoint, manifest.healthPath, port, localInstanceRef(input.interfaceId, input.release.id, input.generation), input.release.id, input.generation), ...(manifest.publicEndpoint ? { publicEndpoint: manifest.publicEndpoint } : {}) };
  } catch (error) {
    child.stop();
    await child.wait().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function startContainerInteractiveInterface(options: InteractiveInterfaceSupervisorOptions, input: InteractiveInterfaceStartInput): Promise<InteractiveInterfaceInstance> {
  if (!options.provider) fail("INTERACTIVE_INTERFACE_RUNTIME_UNAVAILABLE", "容器运行时不可用");
  const provider = options.provider();
  const manifest = validateRelease(input.release);
  const image = manifest.image!;
  const health = await provider.ensureReady().catch(error => fail("INTERACTIVE_INTERFACE_RUNTIME_UNAVAILABLE", "容器运行时不可用", { cause: error instanceof Error ? error.message : String(error) }));
  if (!health.available) fail("INTERACTIVE_INTERFACE_RUNTIME_UNAVAILABLE", "容器运行时不可用", { reason: health.reason });
  const name = `mao-interface-${digestBytes(canonicalBytes([input.interfaceId, input.release.id, input.generation])).slice(7, 51)}`;
  const sandbox = await provider.open({ name, image, network: "none", mounts: [], workdir: "/app", env: { ...controlPlaneEnvironment(options),
    PORT: String(manifest.port), HOST: "0.0.0.0", MAO_INTERFACE_ID: input.interfaceId, MAO_INTERFACE_RELEASE_ID: input.release.id,
    MAO_INTERFACE_GENERATION: String(input.generation),
  }, servicePort: manifest.port, useImageCommand: !manifest.entrypoint,
    ...(manifest.entrypoint ? { command: ["bun", "--no-env-file", "run", manifest.entrypoint] } : {}),
  });
  const port = sandbox.upstreamPort;
  if (!port) { await sandbox.close().catch(() => undefined); fail("INTERACTIVE_INTERFACE_RUNTIME_UNAVAILABLE", "容器运行时未提供交互界面端口"); }
  const endpoint = `http://127.0.0.1:${port}`;
  const clock = options.clock ?? new SystemClock();
  try {
    await waitForHealth(clock, () => sandbox.alive ? sandbox.alive() : true, endpoint, manifest.healthPath);
    return { instanceRef: localInstanceRef(input.interfaceId, input.release.id, input.generation), releaseId: input.release.id, generation: input.generation, endpoint, port,
      ...(manifest.publicEndpoint ? { publicEndpoint: manifest.publicEndpoint } : {}),
      alive: async () => Boolean((!sandbox.alive || await sandbox.alive()) && await healthy(endpoint, manifest.healthPath)), close: () => sandbox.close() };
  } catch (error) {
    await sandbox.close().catch(() => undefined);
    throw error;
  }
}

function isAsyncStore(store: Store): store is AsyncBusinessStore {
  return store instanceof AsyncBusinessStore;
}

export class InteractiveInterfaceSupervisor {
  private readonly instances = new Map<string, Managed>();
  private readonly operations = new Map<string, Promise<InteractiveInterfaceRuntime | undefined>>();
  private readonly clock: Clock;
  private readonly startAdapter: InteractiveInterfaceStart;
  private closing = false;

  constructor(private readonly options: InteractiveInterfaceSupervisorOptions) {
    this.clock = options.clock ?? new SystemClock();
    this.startAdapter = options.start ?? (async input => input.release.runtime === "bun"
      ? startLocalBunInteractiveInterface(options, input)
      : startContainerInteractiveInterface(options, input));
  }

  private async projection(id: string): Promise<InteractiveInterfaceProjection | undefined> {
    if (isAsyncStore(this.options.store)) return getInteractiveInterfaceProjectionAsync(this.options.store.db, id);
    return getInteractiveInterfaceProjectionSync(this.options.store.db, id);
  }

  private async setRuntime(input: SetInteractiveInterfaceRuntimeInput): Promise<InteractiveInterfaceRuntime> {
    if (isAsyncStore(this.options.store)) return setInteractiveInterfaceRuntimeAsync(this.options.store.db, input, this.clock.now().toISOString());
    return setInteractiveInterfaceRuntimeSync(this.options.store.db, input, this.clock.now().toISOString());
  }

  private async run(id: string): Promise<InteractiveInterfaceRuntime | undefined> {
    const previous = this.operations.get(id);
    if (previous) return previous;
    const operation = this.reconcileOne(id).finally(() => this.operations.delete(id));
    this.operations.set(id, operation);
    return operation;
  }

  private async reconcileOne(id: string): Promise<InteractiveInterfaceRuntime | undefined> {
    if (this.closing) return undefined;
    const projection = await this.projection(id);
    if (!projection) return undefined;
    const current = this.instances.get(id);
    const persisted = projection.runtime;
    const release = projection.release;
    if (projection.desiredStatus === "stopped") {
      if (current) {
        await this.setRuntime({ interfaceId: id, generation: current.generation, releaseId: current.releaseId, observedStatus: "stopping" });
        await current.instance.close().catch(() => undefined);
        this.instances.delete(id);
      }
      return this.setRuntime({ interfaceId: id, generation: persisted?.generation ?? current?.generation ?? 0, releaseId: release?.id, observedStatus: "stopped" });
    }
    if (!release) {
      return this.setRuntime({ interfaceId: id, generation: persisted?.generation ?? 0, observedStatus: "blocked", runtimeError: "INTERACTIVE_INTERFACE_RELEASE_MISSING" });
    }
    if (current && current.releaseId === release.id && current.generation === persisted?.generation && await current.instance.alive()) {
      return this.setRuntime({ interfaceId: id, generation: current.generation, releaseId: current.releaseId, instanceRef: current.instance.instanceRef,
        observedStatus: "ready", endpoint: current.instance.endpoint, port: current.instance.port, ...(current.instance.publicEndpoint ? { publicEndpoint: current.instance.publicEndpoint } : {}) });
    }
    if (current) {
      await this.setRuntime({ interfaceId: id, generation: current.generation, releaseId: current.releaseId, observedStatus: "stopping" });
      await current.instance.close().catch(() => undefined);
      this.instances.delete(id);
    }
    const generation = Math.max(persisted?.generation ?? 0, current?.generation ?? 0) + 1;
    await this.setRuntime({ interfaceId: id, generation, releaseId: release.id, observedStatus: "starting" });
    try {
      const instance = await this.startAdapter({ interfaceId: id, release, generation, root: this.options.root });
      if (this.closing) { await instance.close().catch(() => undefined); return undefined; }
      const latest = await this.projection(id);
      if (!latest || latest.desiredStatus !== "running" || latest.activeReleaseId !== release.id) {
        await instance.close().catch(() => undefined);
        return latest?.runtime;
      }
      this.instances.set(id, { releaseId: release.id, generation, instance });
      return this.setRuntime({ interfaceId: id, generation, releaseId: release.id, instanceRef: instance.instanceRef, observedStatus: "ready", endpoint: instance.endpoint, port: instance.port, ...(instance.publicEndpoint ? { publicEndpoint: instance.publicEndpoint } : {}) });
    } catch (error) {
      const runtimeError = error instanceof FactoryError ? error.code : "INTERACTIVE_INTERFACE_RUNTIME_FAILED";
      return this.setRuntime({ interfaceId: id, generation, releaseId: release.id, observedStatus: "blocked", runtimeError });
    }
  }

  async reconcile(interfaceId?: string): Promise<void> {
    if (interfaceId) { await this.run(interfaceId); return; }
    const ids = await this.options.store.listInteractiveInterfaces();
    for (const item of ids) await this.run(item.id);
  }

  async start(interfaceId: string): Promise<InteractiveInterfaceRuntime> {
    const projection = await this.projection(interfaceId);
    if (!projection) fail("INTERACTIVE_INTERFACE_NOT_FOUND", "找不到交互界面");
    if (projection.desiredStatus !== "running") fail("INTERACTIVE_INTERFACE_STOPPED", "交互界面尚未声明运行");
    const runtime = await this.run(interfaceId);
    if (!runtime) fail("INTERACTIVE_INTERFACE_RUNTIME_UNAVAILABLE", "交互界面未能启动");
    return runtime;
  }

  async stop(interfaceId: string): Promise<InteractiveInterfaceRuntime> {
    const projection = await this.projection(interfaceId);
    if (!projection) fail("INTERACTIVE_INTERFACE_NOT_FOUND", "找不到交互界面");
    const current = this.instances.get(interfaceId);
    if (current) {
      await this.setRuntime({ interfaceId, generation: current.generation, releaseId: current.releaseId, observedStatus: "stopping" });
      await current.instance.close().catch(() => undefined);
      this.instances.delete(interfaceId);
    }
    return this.setRuntime({ interfaceId, generation: projection.runtime?.generation ?? current?.generation ?? 0, releaseId: projection.release?.id, observedStatus: "stopped" });
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const [id, managed] of this.instances) {
      await this.setRuntime({ interfaceId: id, generation: managed.generation, releaseId: managed.releaseId, observedStatus: "stopping" }).catch(() => undefined);
      await managed.instance.close().catch(() => undefined);
      this.instances.delete(id);
      await this.setRuntime({ interfaceId: id, generation: managed.generation, releaseId: managed.releaseId, observedStatus: "stopped" }).catch(() => undefined);
    }
  }
}

export { startLocalBunInteractiveInterface, startContainerInteractiveInterface };
