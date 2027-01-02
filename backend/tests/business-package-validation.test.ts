import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../src/server";
import { businessPackageBlob, createBusinessPackage, readBusinessPackage } from "../src/business-package";
import { readBusinessBundleDirectory } from "../src/business-bundle";
import { extractBusinessTar, extractBusinessZip } from "../src/business-archive-files";
import { listBusinessResourceGrants } from "../src/business-resource-grants";
import { digestBytes } from "../src/legacy/foundation";
import { Warehouse } from "../src/legacy/warehouse";
import { createMaterialFileStage } from "../src/material-files";
import { VaultStore } from "../src/vault";
import { LocalBlobProvider } from "../src/providers";
import { createAsyncApp } from "../src/async-server";
import { AsyncOperatorCoordinator } from "../src/async-coordinators";
import { openAsyncBusinessStore } from "../src/async-db";
import { closeAsyncStorage, createAsyncStorageProviders } from "../src/storage-factory";
import { LocalProvider } from "../src/legacy/sandbox";
import type { AsyncBusinessStore } from "../src/async-db";
import type { HumanActionCard } from "../src/human-action-cards";
import { bundleEndpoint, legacyBundleFixture, ordinaryQueuedRun, waitForAcceptanceRun, factory, startWebBundleUpload, grantFixtureSecret, expectOriginalWebArchive, cli, productionCli, asyncEnv, providerCli, intake } from "./business-package.fixtures";

test("rejects extra bytes, unsafe manifest paths and changed bytes before installing", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-corrupt-"));
  const packageRoot = join(root, "package");
  const target = join(root, "new-factory");
  try {
    await createBusinessPackage(packageRoot, { schema: "mao.business-system/1", system: { name: "Portable" } }, root, []);
    const manifestPath = join(packageRoot, "manifest.json");
    const manifest = JSON.parse(await Bun.file(manifestPath).text());
    await Bun.write(join(packageRoot, "extra.txt"), "extra payload");
    const extra = await cli(root, "verify", packageRoot);
    expect(extra.code).toBe(1);
    expect(JSON.parse(extra.stdout)).toMatchObject({ ok: false, acceptance: "not_run" });
    rmSync(join(packageRoot, "extra.txt"));
    await Bun.write(manifestPath, JSON.stringify({ ...manifest, blobs: [{ digest: `sha256:${"0".repeat(64)}`, size: 0, path: "../outside" }] }));
    expect((await cli(root, "verify", packageRoot)).code).toBe(1);
    await Bun.write(manifestPath, JSON.stringify(manifest));
    await Bun.write(join(packageRoot, "business.json"), "tampered");
    expect((await cli(root, "import", packageRoot, "--root", target)).code).toBe(1);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(root, "outside"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("rejects external CAS directories when exporting a closed business package", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-cas-"));
  try {
    const payload = new TextEncoder().encode("fixture bytes outside the selected warehouse");
    const digest = digestBytes(payload);
    const hex = digest.slice(7);
    const outside = join(root, "external");
    const parts = ["cas", "sha256", hex.slice(0, 2)];
    const externalBucket = join(outside, ...parts);
    mkdirSync(externalBucket, { recursive: true });
    await Bun.write(join(externalBucket, hex.slice(2)), payload);
    const document = { schema: "mao.business-system/1", system: { name: "Portable" }, ref: `cas://${digest}` };

    for (const [index, directory] of parts.entries()) {
      const warehouse = join(root, `warehouse-${index}`);
      const parents = parts.slice(0, index);
      mkdirSync(join(warehouse, ...parents), { recursive: true });
      symlinkSync(join(outside, ...parents, directory), join(warehouse, ...parents, directory), "junction");
      const destination = join(root, `package-${index}`);
      await expect(createBusinessPackage(destination, document, warehouse, []))
        .rejects.toMatchObject({ code: "PACKAGE_CORRUPT", detail: { reason: index === 2 ? "invalid CAS bucket" : "invalid CAS directory" } });
      expect(existsSync(destination)).toBe(false);
      expect(readdirSync(root).some((name) => name.startsWith(`.package-${index}-`))).toBe(false);
    }

    const valid = join(root, "valid");
    await createBusinessPackage(valid, document, outside, []);
    expect((await readBusinessPackage(valid)).blobs).toEqual([{ digest, size: payload.byteLength }]);
    expect(new Uint8Array(await Bun.file(businessPackageBlob(valid, digest)).arrayBuffer())).toEqual(payload);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("rejects known configured secret bytes inside a selected binary payload", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-secret-"));
  const path = join(root, "package");
  try {
    const source = join(root, "source.bin");
    const secret = "known-test-credential";
    const bytes = new Uint8Array(200_000);
    bytes.set(new TextEncoder().encode(secret), 65_532);
    await Bun.write(source, bytes);
    const digest = digestBytes(bytes);
    const hex = digest.slice(7);
    mkdirSync(join(root, "cas", "sha256", hex.slice(0, 2)), { recursive: true });
    await Bun.write(join(root, "cas", "sha256", hex.slice(0, 2), hex.slice(2)), Bun.file(source));
    await expect(createBusinessPackage(path, { schema: "mao.business-system/1", system: { name: "Portable" }, ref: `cas://${digest}` }, root, [secret]))
      .rejects.toMatchObject({ code: "ASSET_SECRET" });
    expect(existsSync(path)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("exports a business package from an injected blob provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-remote-"));
  try {
    const blobRoot = join(root, "remote-cache");
    const provider = new LocalBlobProvider(blobRoot);
    const payload = new TextEncoder().encode("provider-backed bytes");
    const digest = await provider.put(payload);
    const packageRoot = join(root, "package");
    await createBusinessPackage(packageRoot, { schema: "mao.business-system/1", system: { name: "Remote source" }, ref: `cas://${digest}` }, join(root, "no-local-cas"), [], provider);
    expect((await readBusinessPackage(packageRoot)).blobs).toEqual([{ digest, size: payload.byteLength }]);
    expect(new TextDecoder().decode(await Bun.file(businessPackageBlob(packageRoot, digest)).arrayBuffer())).toBe("provider-backed bytes");
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("exports and imports a business package through the production-mode provider path", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-production-"));
  const packageRoot = join(root, "package");
  const targetRoot = join(root, "target");
  try {
    await createBusinessPackage(packageRoot, { schema: "mao.business-system/1", system: { name: "Production import" } }, root, []);
    const imported = await productionCli(targetRoot, "import", packageRoot, "--root", targetRoot);
    expect(imported.code).toBe(0);
    const document = JSON.parse(imported.stdout);
    expect(document.system.name).toBe("Production import");
    const exported = await productionCli(targetRoot, "export", document.system.id, "--package", join(root, "exported"), "--include-sensitive", "platform");
    expect(exported.code).toBe(0);
    expect((await readBusinessPackage(join(root, "exported"))).document).toBeDefined();
    const localRoot = join(root, "local-roundtrip");
    const roundTrip = await cli(join(root, "isolated"), "import", join(root, "exported"), "--root", localRoot);
    expect(roundTrip.code).toBe(0);
    expect(JSON.parse(roundTrip.stdout).system.name).toBe("Production import");
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("rejects an invalid production graph before publishing CAS objects", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-production-rollback-"));
  const packageRoot = join(root, "package");
  const targetRoot = join(root, "target");
  try {
    const payload = new TextEncoder().encode("rollback payload\n");
    const digest = digestBytes(payload);
    const hex = digest.slice(7);
    mkdirSync(join(root, "cas", "sha256", hex.slice(0, 2)), { recursive: true });
    await Bun.write(join(root, "cas", "sha256", hex.slice(0, 2), hex.slice(2)), payload);
    await createBusinessPackage(packageRoot, {
      schema: "mao.business-system/1",
      system: { name: "Rejected production import" },
      ref: `cas://${digest}`,
      graph: { invalid: true },
    }, root, []);
    const rejected = await productionCli(targetRoot, "import", packageRoot, "--root", targetRoot);
    expect(rejected.code).toBe(1);
    expect(existsSync(join(targetRoot, "cas", "sha256", hex.slice(0, 2), hex.slice(2)))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("production export scans secrets from the configured SecretProvider", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-production-secret-"));
  const packageRoot = join(root, "package");
  const app = factory(root);
  try {
    const system = app.store.createBusinessSystem({ name: "Production secret scan" });
    const project = app.store.createIntake({ business_system_id: system.id, name: "Selected project" });
    const secret = "production-export-secret";
    const request = app.store.createSecretRequest({
      projectId: project.id,
      name: "PUBLISH_TOKEN",
      vaultRef: "vault://production-export-secret",
    });
    app.vault.put(request.vaultRef, secret);
    app.store.markSecretAvailable(request.id);

    const payload = new Uint8Array(128 * 1024);
    payload.set(new TextEncoder().encode(secret), 65_531);
    const payloadPath = join(root, "payload.bin");
    await Bun.write(payloadPath, payload);
    const warehouse = new Warehouse(root, app.store.db, app.store.clock);
    const digest = await warehouse.putFile(payloadPath);
    const artifact = app.store.addArtifact({
      projectId: project.id,
      recordType: "material",
      kind: "binary-output",
      ref: "material://binary-output",
      files: [{ ref: "cas://" + digest, path: "payload.bin", digest, mediaType: "application/octet-stream" }],
      metadata: {},
    });
    app.store.registerArtifactFiles(artifact.id, [{ position: 0, digest, size: payload.byteLength }]);

    const exported = await productionCli(root, "export", system.id, "--package", packageRoot, "--include-sensitive", "platform");
    expect(exported.code).toBe(1);
    expect(exported.stdout).toBe("");
    expect(exported.stderr).not.toContain(secret);
    expect(existsSync(packageRoot)).toBe(false);
  } finally {
    app.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("accepts legacy business package manifests without protection metadata", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-legacy-manifest-"));
  try {
    const packageRoot = join(root, "package");
    await createBusinessPackage(packageRoot, { schema: "mao.business-system/1", system: { name: "Legacy package" } }, root, []);
    const manifestPath = join(packageRoot, "manifest.json");
    const manifest = JSON.parse(await Bun.file(manifestPath).text());
    delete manifest.protection;
    await Bun.write(manifestPath, `${JSON.stringify(manifest)}\n`);
    expect((await readBusinessPackage(packageRoot)).protection).toEqual({ mode: "plaintext", envelope: "portable" });
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("accepts legacy manifests without isolation and restores the fixed portable contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-legacy-isolation-"));
  try {
    const packageRoot = join(root, "package");
    await createBusinessPackage(packageRoot, { schema: "mao.business-system/1", system: { name: "Legacy package" } }, root, []);
    const manifestPath = join(packageRoot, "manifest.json");
    const manifest = JSON.parse(await Bun.file(manifestPath).text());
    delete manifest.isolation;
    await Bun.write(manifestPath, `${JSON.stringify(manifest)}\n`);
    expect((await readBusinessPackage(packageRoot)).isolation).toEqual({
      scope: "business", identities: "remapped", secrets: "references-only", runtime: "reset", host: "omitted",
    });
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("rejects a package that weakens platform isolation", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-isolation-"));
  try {
    const packageRoot = join(root, "package");
    await createBusinessPackage(packageRoot, { schema: "mao.business-system/1", system: { name: "Portable package" } }, root, []);
    const manifestPath = join(packageRoot, "manifest.json");
    const manifest = JSON.parse(await Bun.file(manifestPath).text());
    manifest.isolation = { scope: "factory", identities: "preserved", secrets: "included", runtime: "resumed", host: "included" };
    await Bun.write(manifestPath, `${JSON.stringify(manifest)}\n`);
    await expect(readBusinessPackage(packageRoot)).rejects.toMatchObject({ code: "PACKAGE_CORRUPT", detail: { reason: "manifest" } });
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("rejects an unsupported encrypted package envelope instead of treating it as plaintext", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-protection-"));
  try {
    const packageRoot = join(root, "package");
    await createBusinessPackage(packageRoot, { schema: "mao.business-system/1", system: { name: "Protected package" } }, root, []);
    const manifestPath = join(packageRoot, "manifest.json");
    const manifest = JSON.parse(await Bun.file(manifestPath).text());
    manifest.protection = { mode: "public-key", envelope: "future" };
    await Bun.write(manifestPath, `${JSON.stringify(manifest)}\n`);
    await expect(readBusinessPackage(packageRoot)).rejects.toMatchObject({ code: "PACKAGE_CORRUPT", detail: { reason: "manifest" } });
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});
