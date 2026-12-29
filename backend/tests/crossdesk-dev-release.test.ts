import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { canonicalBytes, digestBytes, SystemClock } from "../src/legacy/foundation";
import { CrossDeskRelease, crossDeskProtocol, type HostRelease } from "../src/crossdesk-release";
import { crossDeskDevArtifactKind, prepareLocalCrossDeskRelease } from "../src/crossdesk-dev-release";

const testMcu = {
  version: "test-static-ort",
  ortSha256: `sha256:${"1".repeat(64)}`,
  modelSha256: `sha256:${"2".repeat(64)}`,
  providers: ["CPUExecutionProvider"],
} as const;

test("local development defaults to the combined library and requires an explicit host adapter", () => {
  expect(crossDeskDevArtifactKind({})).toBe("library");
  expect(crossDeskDevArtifactKind({ MAO_CROSSDESK_DEV_HOST: "host-adapter.exe" })).toBe("host");
  expect(crossDeskDevArtifactKind({ MAO_CROSSDESK_DEV_LIBRARY: "runtime.dll" })).toBe("library");
  expect(crossDeskDevArtifactKind({
    MAO_CROSSDESK_DEV_LIBRARY: "runtime.dll",
    MAO_CROSSDESK_DEV_HOST: "host-adapter.exe",
  })).toBe("library");
  expect(crossDeskDevArtifactKind({ MAO_CROSSDESK_DEV_LIBRARY: "  ", MAO_CROSSDESK_DEV_HOST: "host-adapter.exe" })).toBe("host");
});

test("a release starts in the library mode before any artifact is loaded", () => {
  const release = new CrossDeskRelease(() => {
    throw new Error("not loaded in this assertion");
  });
  expect(release.kind()).toBe("library");
});

test("local development release is signed from the detected host and remains stable", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-crossdesk-dev-release-"));
  try {
    const host = join(root, "mao-crossdesk-host.exe");
    writeFileSync(host, Buffer.from("real host build"));
    const env = { MAO_CROSSDESK_DEV_HOST: host, MAO_CROSSDESK_DEV_SOURCE: "0123456789012345678901234567890123456789" };
    const first = prepareLocalCrossDeskRelease(join(root, "state"), env);
    expect(first).toMatchObject({ requireChannel: true, allowLocalFiles: true });
    const envelope = JSON.parse(readFileSync(fileURLToPath(first!.manifest), "utf8")) as { manifest: HostRelease; signature: string; url: string };
    expect(envelope.url).toBe(pathToFileURL(host).href);
    expect(envelope.manifest).toMatchObject({ component: "host", protocol: crossDeskProtocol, digest: digestBytes(Buffer.from("real host build")) });
    expect(verify(null, canonicalBytes(envelope.manifest), createPublicKey(first!.publicKey), Buffer.from(envelope.signature, "base64"))).toBe(true);
    const second = prepareLocalCrossDeskRelease(join(root, "state"), env);
    const repeat = JSON.parse(readFileSync(fileURLToPath(second!.manifest), "utf8")) as { signature: string };
    expect(repeat.signature).toBe(envelope.signature);
    const cache = JSON.parse(readFileSync(join(root, "state", "crossdesk", "dev-release", "artifact-digests.json"), "utf8")) as { path: string; sha1: string; sha256: string };
    expect(cache).toMatchObject({ path: host, sha256: envelope.manifest.digest });
    writeFileSync(host, Buffer.from("changed host build with a new size"));
    const third = prepareLocalCrossDeskRelease(join(root, "state"), env);
    const changed = JSON.parse(readFileSync(fileURLToPath(third!.manifest), "utf8")) as { manifest: HostRelease };
    expect(changed.manifest.digest).toBe(digestBytes(Buffer.from("changed host build with a new size")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local development auto-config is disabled for production and refreshes a moved host URL", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-crossdesk-dev-release-policy-"));
  try {
    const host = join(root, "host-a.exe"), moved = join(root, "host-b.exe");
    writeFileSync(host, Buffer.from("same host bytes"));
    writeFileSync(moved, Buffer.from("same host bytes"));
    const source = "0123456789012345678901234567890123456789";
    expect(prepareLocalCrossDeskRelease(join(root, "state"), { MAO_CROSSDESK_DEV_HOST: host, MAO_CROSSDESK_DEV_SOURCE: source, MAO_STORAGE_MODE: "production" })).toBeUndefined();
    const first = prepareLocalCrossDeskRelease(join(root, "state"), { MAO_CROSSDESK_DEV_HOST: host, MAO_CROSSDESK_DEV_SOURCE: source });
    const second = prepareLocalCrossDeskRelease(join(root, "state"), { MAO_CROSSDESK_DEV_HOST: moved, MAO_CROSSDESK_DEV_SOURCE: source });
    const envelope = JSON.parse(readFileSync(fileURLToPath(second!.manifest), "utf8")) as { url: string };
    expect(first).toBeDefined();
    expect(envelope.url).toBe(pathToFileURL(moved).href);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local development release prefers the dynamic library ABI", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-crossdesk-dev-library-"));
  try {
    const library = join(root, process.platform === "win32" ? "mao-computer-use-runtime.dll" : process.platform === "darwin" ? "mao-computer-use-runtime.dylib" : "libmao-computer-use-runtime.so");
    writeFileSync(library, Buffer.from("library artifact"));
    const env = { MAO_CROSSDESK_DEV_LIBRARY: library, MAO_CROSSDESK_DEV_SOURCE: "0123456789012345678901234567890123456789" };
    const config = prepareLocalCrossDeskRelease(join(root, "state"), env);
    expect(config).toBeDefined();
    const envelope = JSON.parse(readFileSync(fileURLToPath(config!.manifest), "utf8")) as { manifest: HostRelease; url: string };
    expect(envelope.url).toBe(pathToFileURL(library).href);
    expect(envelope.manifest).toMatchObject({ component: "library", abi: "mao-computer-use-runtime/1", protocol: crossDeskProtocol });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local development library manifests sign runtime sidecars without changing the DLL entrypoint", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-crossdesk-dev-runtime-metadata-"));
  try {
    const library = join(root, "mao-computer-use-runtime.dll"), runtime = join(root, "runtime", "vdd");
    mkdirSync(join(runtime, "x64"), {recursive:true});
    writeFileSync(library, Buffer.from("library artifact"));
    writeFileSync(join(runtime, "LICENSE.txt"), Buffer.from("license"));
    writeFileSync(join(runtime, "x64", "MttVDD.inf"), Buffer.from("inf"));
    const config = prepareLocalCrossDeskRelease(join(root, "state"), {
      MAO_CROSSDESK_DEV_LIBRARY: library,
      MAO_CROSSDESK_DEV_RUNTIME: join(root, "runtime"),
      MAO_CROSSDESK_DEV_SOURCE: "0123456789012345678901234567890123456789",
    });
    const envelope = JSON.parse(readFileSync(fileURLToPath(config!.manifest), "utf8")) as { manifest: HostRelease; url: string };
    expect(envelope.url).toBe(pathToFileURL(library).href);
    expect(envelope.manifest.runtime?.map(item => item.name)).toEqual(["runtime/vdd/LICENSE.txt", "runtime/vdd/x64/MttVDD.inf"]);
    expect(envelope.manifest.component).toBe("library");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CrossDesk release can stage an explicitly trusted local file envelope", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-crossdesk-local-file-"));
  try {
    const host = join(root, "host.exe");
    const bytes = Buffer.from("signed local host");
    writeFileSync(host, bytes);
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const manifest: HostRelease = {
      component: "host", platform: process.platform, arch: process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "ia32" : "x64",
      version: "local-test", source: "0123456789012345678901234567890123456789", protocol: crossDeskProtocol,
      digest: digestBytes(bytes), size: bytes.length, channel: { sequence: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
    };
    const envelope = join(root, "manifest.json");
    writeFileSync(envelope, JSON.stringify({ manifest, signature: sign(null, canonicalBytes(manifest), keys.privateKey).toString("base64"), url: pathToFileURL(host).href }));
    let resolved = 0;
    const installedRelease = new CrossDeskRelease(() => {
      resolved++;
      return { key: keys.publicKey, manifest: pathToFileURL(envelope).href,
        cache: join(root, "cache"), requireChannel: true, allowLocalFiles: true };
    }, async () => {});
    expect(resolved).toBe(0);
    const installed = await installedRelease.enable();
    expect(resolved).toBeGreaterThan(0);
    expect(readFileSync(installed)).toEqual(bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CrossDesk release stages signed runtime sidecars beside the main artifact", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-crossdesk-runtime-sidecars-"));
  try {
    const library = join(root, "mao-computer-use-runtime.dll"), runtime = join(root, "runtime", "vdd", "x64");
    mkdirSync(runtime, {recursive:true});
    const mainBytes = Buffer.from("signed local library"), infBytes = Buffer.from("vdd inf sidecar"), dllBytes = Buffer.from("vdd dll sidecar");
    writeFileSync(library, mainBytes);
    writeFileSync(join(runtime, "MttVDD.inf"), infBytes);
    writeFileSync(join(runtime, "MttVDD.dll"), dllBytes);
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const manifest: HostRelease = {
      component: "library", abi: "mao-computer-use-runtime/1", mcu: testMcu, platform: process.platform, arch: process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "ia32" : "x64",
      version: "local-runtime", source: "0123456789012345678901234567890123456789", protocol: crossDeskProtocol,
      digest: digestBytes(mainBytes), size: mainBytes.length,
      runtime: [
        {name:"runtime/vdd/x64/MttVDD.inf",url:pathToFileURL(join(runtime,"MttVDD.inf")).href,digest:digestBytes(infBytes),size:infBytes.length},
        {name:"runtime/vdd/x64/MttVDD.dll",url:pathToFileURL(join(runtime,"MttVDD.dll")).href,digest:digestBytes(dllBytes),size:dllBytes.length},
      ],
      channel: { sequence: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
    };
    const envelope = join(root, "manifest.json");
    writeFileSync(envelope, JSON.stringify({ manifest, signature: sign(null, canonicalBytes(manifest), keys.privateKey).toString("base64"), url: pathToFileURL(library).href }));
    const release = new CrossDeskRelease(() => ({ key: keys.publicKey, manifest: pathToFileURL(envelope).href,
      cache: join(root, "cache"), requireChannel: true, allowLocalFiles: true }), async () => {}, new SystemClock(), async () => {});
    const installed = await release.enable();
    expect(readFileSync(installed)).toEqual(mainBytes);
    expect(readFileSync(join(installed, "..", "runtime", "vdd", "x64", "MttVDD.inf"))).toEqual(infBytes);
    expect(readFileSync(join(installed, "..", "runtime", "vdd", "x64", "MttVDD.dll"))).toEqual(dllBytes);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CrossDesk release rejects runtime sidecars on the executable host component", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-crossdesk-runtime-host-rejected-"));
  try {
    const host = join(root, "host.exe"), vdd = join(root, "MttVDD.dll"), bytes = Buffer.from("host"), vddBytes = Buffer.from("vdd");
    writeFileSync(host, bytes);
    writeFileSync(vdd, vddBytes);
    const keys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const manifest: HostRelease = {
      component: "host", platform: process.platform, arch: process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "ia32" : "x64",
      version: "host-runtime", source: "0123456789012345678901234567890123456789", protocol: crossDeskProtocol,
      digest: digestBytes(bytes), size: bytes.length,
      runtime: [{name:"runtime/vdd/MttVDD.dll",url:pathToFileURL(vdd).href,digest:digestBytes(vddBytes),size:vddBytes.length}],
      channel: { sequence: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
    };
    const envelope = join(root, "manifest.json");
    writeFileSync(envelope, JSON.stringify({ manifest, signature: sign(null, canonicalBytes(manifest), keys.privateKey).toString("base64"), url: pathToFileURL(host).href }));
    const release = new CrossDeskRelease(() => ({ key: keys.publicKey, manifest: pathToFileURL(envelope).href,
      cache: join(root, "cache"), requireChannel: true, allowLocalFiles: true }), async () => {});
    await expect(release.enable()).rejects.toMatchObject({code:"CROSSDESK_RELEASE_INVALID"});
  } finally { rmSync(root, { recursive: true, force: true }); }
});
