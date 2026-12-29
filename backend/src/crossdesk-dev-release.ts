import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalBytes, digestFileSync, SystemClock, type Clock } from "./legacy/foundation";
import { crossDeskProtocol, type CrossDeskReleaseConfig, type HostRelease, type HostRuntimeArtifact } from "./crossdesk-release";

type Envelope = { manifest: HostRelease; signature: string; url: string };

export type CrossDeskDevArtifactKind = "host" | "library";

/**
 * Select the local development artifact without allowing the executable
 * adapter to become an implicit fallback. The combined runtime library is
 * the default and remains authoritative when both variables are present.
 */
export function crossDeskDevArtifactKind(env: NodeJS.ProcessEnv = process.env): CrossDeskDevArtifactKind {
  return env.MAO_CROSSDESK_DEV_LIBRARY?.trim()
    ? "library"
    : env.MAO_CROSSDESK_DEV_HOST?.trim()
      ? "host"
      : "library";
}

function platformName() {
  if (process.platform === "win32") return "win32";
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "linux") return "linux";
  return process.platform;
}

function hostArch() {
  if (process.arch === "ia32") return "ia32";
  return process.arch === "arm64" ? "arm64" : "x64";
}

function artifactFileName(kind: "host" | "library") {
  if (kind === "library") return process.platform === "win32" ? "mao-computer-use-runtime.dll" :
    process.platform === "darwin" ? "mao-computer-use-runtime.dylib" : "libmao-computer-use-runtime.so";
  return process.platform === "win32" ? "mao-crossdesk-host.exe" : "mao-crossdesk-host";
}

function candidateArtifactPaths(workspaceRoot: string, env: NodeJS.ProcessEnv, kind: "host" | "library") {
  const explicit = (kind === "library" ? env.MAO_CROSSDESK_DEV_LIBRARY : env.MAO_CROSSDESK_DEV_HOST)?.trim();
  if (explicit) return [resolve(explicit)];
  const crossdeskRoot = resolve(workspaceRoot, "..", "crossdesk-mao");
  const name = artifactFileName(kind);
  return [
    join(crossdeskRoot, "build", "mao", name),
    join(crossdeskRoot, "build", "mao", "candidate", name),
    join(crossdeskRoot, "build", "mao", "source-control", name),
    join(crossdeskRoot, "build", hostArch(), "release", name),
    join(crossdeskRoot, "build", platformName(), hostArch(), "release", name),
    join(crossdeskRoot, "build", "windows", hostArch(), "release", name),
    join(crossdeskRoot, "build", "macosx", hostArch(), "release", name),
    join(crossdeskRoot, "build", "linux", hostArch(), "release", name),
    ...(process.platform === "linux" ? [join(crossdeskRoot, "build", "linux", "x86_64", "release", name)] : []),
    ...(process.platform === "darwin" ? [join(crossdeskRoot, "build", "macosx", hostArch(), "release", name)] : []),
  ];
}

function findArtifact(workspaceRoot: string, env: NodeJS.ProcessEnv, kind: "host" | "library") {
  return candidateArtifactPaths(workspaceRoot, env, kind).find(path => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat?.isFile() === true && stat.nlink === 1;
  });
}

function findRuntimeSidecars(host:string, env:NodeJS.ProcessEnv, workspaceRoot:string):HostRuntimeArtifact[] {
  const configuredRoot = env.MAO_CROSSDESK_DEV_RUNTIME?.trim()
    ? resolve(env.MAO_CROSSDESK_DEV_RUNTIME)
    : undefined;
  const localRoot = join(dirname(host), "runtime");
  const checkoutRoot = resolve(workspaceRoot, "..", "crossdesk-mao", "apps", "desktop", "resources", "windows");
  const root = configuredRoot
    ?? ([localRoot, ...(process.platform === "win32" ? [checkoutRoot] : [])]
      .find(candidate => lstatSync(join(candidate, "vdd"), {throwIfNoEntry:false}) !== undefined));
  if (!root) return [];
  const artifacts:HostRuntimeArtifact[] = [];
  const vdd = join(root, "vdd");
  const visit = (path:string, name:string) => {
    const stat = lstatSync(path, {throwIfNoEntry:false});
    if (!stat) return;
    if (stat.nlink !== 1) throw new Error(`invalid CrossDesk runtime sidecar: ${name}`);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) {
        if (!/^[A-Za-z0-9_.-]+$/.test(entry)) throw new Error(`invalid CrossDesk runtime sidecar: ${name}/${entry}`);
        visit(join(path, entry), `${name}/${entry}`);
      }
      return;
    }
    if (!stat.isFile() || stat.size <= 0) throw new Error(`invalid CrossDesk runtime sidecar: ${name}`);
    artifacts.push({name:`runtime/${name}`,url:pathToFileURL(path).href,digest:digestFileSync(path),size:stat.size});
    if (artifacts.length > 16) throw new Error("too many CrossDesk runtime sidecars");
  };
  visit(vdd, "vdd");
  return artifacts;
}

function writePrivateKey(path: string) {
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  writeFileSync(path, keys.privateKey, { mode: 0o600, encoding: "utf8" });
  return { privateKey: keys.privateKey, publicKey: keys.publicKey };
}

function loadKeyPair(directory: string) {
  const privatePath = join(directory, "private.pem");
  const publicPath = join(directory, "public.pem");
  if (!existsSync(privatePath)) return writePrivateKey(privatePath);
  const privateKey = readFileSync(privatePath, "utf8");
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  if (!existsSync(publicPath) || readFileSync(publicPath, "utf8") !== publicKey) writeFileSync(publicPath, publicKey, { mode: 0o600, encoding: "utf8" });
  return { privateKey, publicKey };
}

function previousEnvelope(path: string, publicKey: string) {
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Envelope;
    if (!value || typeof value !== "object" || !value.manifest || typeof value.signature !== "string" || typeof value.url !== "string") return undefined;
    if (!verify(null, canonicalBytes(value.manifest), createPublicKey(publicKey), Buffer.from(value.signature, "base64"))) return undefined;
    return value;
  } catch { return undefined; }
}

type ArtifactDigestCache = { path: string; size: number; mtimeMs: number; sha1: string; sha256: string };

function artifactDigests(path: string, cachePath: string): { sha1: string; sha256: string } {
  const stat = statSync(path);
  try {
    const cached = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<ArtifactDigestCache>;
    if (cached.path === path && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs
      && typeof cached.sha1 === "string" && typeof cached.sha256 === "string") {
      return { sha1: cached.sha1, sha256: cached.sha256 };
    }
  } catch { /* The cache is only an optimization. Re-hash when it is absent or invalid. */ }
  const bytes = readFileSync(path);
  const sha1 = createHash("sha1").update(bytes).digest("hex");
  const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  try {
    writeFileSync(cachePath, JSON.stringify({ path, size: stat.size, mtimeMs: stat.mtimeMs, sha1, sha256 }), { mode: 0o600, encoding: "utf8" });
  } catch { /* A read-only state root must still be able to prepare the release. */ }
  return { sha1, sha256 };
}

/**
 * Prepare a signed, local-only development release from a real CrossDesk Host
 * build. This is deliberately outside createApp so unit tests and production
 * callers still require explicit release configuration.
 */
export function prepareLocalCrossDeskRelease(storageRoot: string, env: NodeJS.ProcessEnv = process.env, clock: Clock = new SystemClock()): CrossDeskReleaseConfig | undefined {
  const production = env.MAO_STORAGE_MODE === "production" || env.NODE_ENV === "production";
  if (env.MAO_CROSSDESK_AUTO_CONFIG === "0" || production && env.MAO_CROSSDESK_AUTO_CONFIG !== "1"
    || env.MAO_CROSSDESK_MANIFEST || env.MAO_CROSSDESK_PUBLIC_KEY) return undefined;
  const workspaceRoot = resolve(dirname(import.meta.dir), "..");
  // Prefer the dynamic library. The executable remains an explicit adapter.
  const kind = crossDeskDevArtifactKind(env);
  const host = findArtifact(workspaceRoot, env, kind);
  if (!host) return undefined;
  const directory = join(resolve(storageRoot), "crossdesk", "dev-release");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const artifact = artifactDigests(host, join(directory, "artifact-digests.json"));
  const configuredSource = env.MAO_CROSSDESK_DEV_SOURCE?.trim();
  // Development release metadata must remain usable in a source checkout that
  // has no Git executable. An explicitly supplied commit remains authoritative.
  // Otherwise use a deterministic source fingerprint derived from the signed
  // host artifact instead of probing a process-wide Git installation.
  const source = configuredSource && /^[0-9a-f]{40}$/.test(configuredSource)
    ? configuredSource
    : artifact.sha1;
  if (!source) return undefined;
  const { privateKey, publicKey } = loadKeyPair(directory);
  const envelopePath = join(directory, "manifest-envelope.json");
  const digest = artifact.sha256;
  const runtime = kind === "library" ? findRuntimeSidecars(host,env,workspaceRoot) : [];
  const prior = previousEnvelope(envelopePath, publicKey);
  const hostUrl = pathToFileURL(host).href;
  const runtimeFingerprint = (value:HostRuntimeArtifact[]|undefined) => JSON.stringify(value ?? []);
  const mcuFingerprint = (value:HostRelease["mcu"]|undefined) => JSON.stringify(value ?? null);
  const devMcu: NonNullable<HostRelease["mcu"]> = {
    version: "dev-unverified",
    ortSha256: `sha256:${"0".repeat(64)}`,
    modelSha256: `sha256:${"0".repeat(64)}`,
    providers: ["CPUExecutionProvider"],
  };
  const sameHost = prior?.manifest.digest === digest && prior.manifest.platform === platformName() && prior.manifest.arch === hostArch()
    && prior.manifest.channel !== undefined && Date.parse(prior.manifest.channel.expiresAt) > clock.now().getTime() && prior.url === hostUrl
    && runtimeFingerprint(prior.manifest.runtime) === runtimeFingerprint(runtime)
    && mcuFingerprint(prior.manifest.mcu) === mcuFingerprint(kind === "library" ? devMcu : undefined);
  const sequence = sameHost ? prior!.manifest.channel!.sequence : (prior?.manifest.channel?.sequence ?? 0) + 1;
  const manifest: HostRelease = sameHost ? prior!.manifest : {
    component: kind,
    platform: platformName(),
    arch: hostArch(),
    version: `dev-${digest.slice(7, 19)}`,
    source,
    protocol: crossDeskProtocol,
    digest,
    size: lstatSync(host).size,
    ...(kind === "library" && { mcu: devMcu }),
    ...(runtime.length > 0 && {runtime}),
    ...(kind === "library" && { abi: "mao-computer-use-runtime/1" as const }),
    channel: { sequence, expiresAt: new Date(clock.now().getTime() + 365 * 24 * 60 * 60 * 1000).toISOString() },
  };
  const signature = sameHost ? prior!.signature : sign(null, canonicalBytes(manifest), createPrivateKey(privateKey)).toString("base64");
  const envelope: Envelope = { manifest, signature, url: hostUrl };
  if (!sameHost || !existsSync(envelopePath)) writeFileSync(envelopePath, JSON.stringify(envelope, null, 2) + "\n", { mode: 0o600, encoding: "utf8" });
  return {
    publicKey,
    manifest: pathToFileURL(envelopePath).href,
    cache: join(directory, "releases"),
    requireChannel: true,
    allowLocalFiles: true,
  };
}

