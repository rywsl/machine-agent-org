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
import { openAsyncBusinessStore } from "../src/async-db";
import { closeAsyncStorage, createAsyncStorageProviders } from "../src/storage-factory";
import { LocalProvider } from "../src/legacy/sandbox";
import type { AsyncBusinessStore } from "../src/async-db";
import type { HumanActionCard } from "../src/human-action-cards";
export const bundleEndpoint = "http://localhost/api/v1/business-bundles/installation";

export async function legacyBundleFixture(app: ReturnType<typeof createAsyncApp>) {
  const store = await app.store;
  await store.saveHarnessProfile({ role: "operator", runtime: "claude-code", model: "fixture" });
  const members = [];
  for (const name of ["first", "second"]) {
    const system = await store.createBusinessSystem({ name, metadata: {
      bundleInstallationId: "installation", portability: { state: "needs_acceptance" },
      graph: { nodes: [{ id: name }], edges: [], inputSchema: {
        type: "object", required: ["count"], properties: { count: { type: "integer" } },
      } },
    } });
    const project = await store.createProject({ businessSystemId: system.id, name });
    await store.createBusinessUnit({ id: name, businessSystemId: system.id, projectId: project.id,
      kind: "operator", name, status: "ready", metadata: {} });
    await store.updateOperatorBinding(system.id, name, { harnessRuntime: "claude-code", model: "fixture" });
    const vaultRef = "vault://secret/" + name;
    const route = await store.createIngressRoute({ businessSystemId: system.id, projectId: project.id, route: name, sourceKind: "external",
      authKind: "bearer", secretRef: vaultRef, bodyLimit: 1024, rateLimit: 10, replayWindowSeconds: 60, enabled: false });
    const secret = await store.createSecretRequest({ projectId: project.id, vaultRef, name: "API_KEY",
      metadata: { connector: { kind: "ingress", id: route.id, enabled: true } } });
    await app.storage.secret.put(vaultRef, "synthetic-credential-" + name);
    await store.markSecretAvailable(secret.id);
    members.push({ id: system.id, name, route: route.id });
  }
  const bindings = { run_key: "offline", members: Object.fromEntries(members.map(item => [item.id, { parameters: { count: 3 } }])) };
  const accept = () => app.fetch(new Request(bundleEndpoint + "/accept", { method: "POST", body: JSON.stringify(bindings) }));
  const rollback = () => app.fetch(new Request(bundleEndpoint + "/rollback", { method: "POST" }));
  return { members, store, accept, rollback, bindings };
}

export async function ordinaryQueuedRun(store: AsyncBusinessStore) {
  const system = await store.createBusinessSystem({ name: "ordinary" });
  await store.createBusinessUnit({ id: "unrelated", businessSystemId: system.id, kind: "operator", name: "ordinary", status: "ready", metadata: {} });
  return store.createBusinessRun({ businessSystemId: system.id });
}

export async function waitForAcceptanceRun(store: AsyncBusinessStore | ReturnType<typeof createApp>["store"], id: string) {
  // Acceptance workers can be delayed by parallel package and archive tests on Windows.
  // Poll at a bounded cadence for the same 90s default used by the Bun test runner.
  for (let tick = 0; tick < 900; tick++) {
    const run = await store.getBusinessRun(id);
    if (run && ["completed", "failed", "cancelled"].includes(run.status)) return run;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("buyer acceptance Run did not finish");
}

export function factory(root: string) {
  const database = join(root, "factory.db");
  return createApp({ storageRoot: root, dbPath: database, legacyPath: database, dispatchWork: false,
    vault: new VaultStore(join(root, "vault.json"), join(root, "vault.key")) });
}
export async function startWebBundleUpload(buyer: ReturnType<typeof createAsyncApp>, base: string, archive: ArrayBuffer, type: "zip" | "tar" = "zip") {
  const started = await buyer.fetch(new Request(base + "/uploads", {
    method: "POST", body: JSON.stringify({ type, size: archive.byteLength }),
  }));
  expect(started.status).toBe(201);
  const { id, token } = await started.json() as { id: string; token: string };
  const endpoint = base + "/uploads/" + id;
  const headers = { "x-mao-upload-token": token };
  const received = await buyer.fetch(new Request(endpoint, {
    method: "PUT",
    headers: { ...headers, "x-mao-upload-offset": "0", "x-mao-chunk-size": String(archive.byteLength), "x-mao-chunk-sha256": digestBytes(new Uint8Array(archive)).slice(7) },
    body: archive,
  }));
  expect(received.status).toBe(200);
  return { id, complete: () => buyer.fetch(new Request(endpoint + "/complete", { method: "POST", headers })) };
}

export function grantFixtureSecret(store: AsyncBusinessStore, unitId: string, alias: string, requestId: string) {
  return store.db.query("INSERT INTO business_resource_grants(unit_id,binding_name,kind,resource_id,revoked_at,updated_at) VALUES (?,?,'secret',?,NULL,?)")
    .run(unitId, alias, requestId, store.timestamp());
}

export async function expectOriginalWebArchive(format: "tar" | "zip") {
  const root = mkdtempSync(join(tmpdir(), "mao-web-archive-original-"));
  let sellerStarts = 0;
  const seller = createAsyncApp({
    root: join(root, "seller"), dispatchers: {},
    spawn: async () => { sellerStarts++; throw new Error("the seller must not start a reviewer"); },
  });
  const buyer = createAsyncApp({ root: join(root, "buyer"), dispatchers: {} });
  const path = "http://localhost/api/v1/business-systems";
  const bundle = "http://localhost/api/v1/business-bundles";
  try {
    const source = await seller.store;
    const vaultRef = "vault://secret/archive-seller-fixture";
    const vaultValue = "synthetic-seller-only-credential";
    const metadata = {
      owner: "Synthetic private customer",
      reference: {
        apiKey: "Example column heading",
        url: "https://docs.example.invalid/list?token=example-label",
        path: "C:\\documentation\\blueprint.md",
      },
    };
    const system = await source.createBusinessSystem({
      name: "Synthetic private headline", metadata: { ...metadata, memo: "Example field begins [" + vaultValue + "] here." },
    });
    const makeFile = (value: string) => Uint8Array.of(0x00, 0xff, ...new TextEncoder().encode(value), 0xff, 0x01);
    const file = makeFile(vaultValue);
    const digest = await seller.storage.blob.put(file);
    const intake = await source.onboardProject({ businessSystemId: system.id, name: "Private source", fileRef: `cas://${digest}` }, false);
    const project = intake!.project;
    const [uploaded] = project.sources;
    await source.db.query("UPDATE projects SET metadata=? WHERE id=?")
      .run(JSON.stringify({ ...project.metadata, referenceValue: vaultValue }), project.id);
    await source.db.query("UPDATE project_sources SET metadata=? WHERE id=?")
      .run(JSON.stringify({ ...metadata.reference, referenceValue: vaultValue }), uploaded.id);
    await source.createArtifact({
      projectId: project.id, recordType: "artifact", kind: "binary", ref: "artifact://binary", summary: "Private binary attachment", status: "sealed",
      files: [{ ref: `cas://${digest}`, digest, path: "binary.dat", mediaType: "application/octet-stream" }], metadata: {},
    });
    const originalSecret = await source.createSecretRequest({ projectId: project.id, name: "SERVICE_KEY", vaultRef, metadata: { purpose: "Authorize the service" } });
    const requestMetadata = { ...originalSecret.metadata, passwordColumn: "ordinary column", example: vaultValue };
    await source.db.query("UPDATE secret_requests SET metadata=? WHERE id=?").run(JSON.stringify(requestMetadata), originalSecret.id);
    await seller.storage.secret.put(vaultRef, vaultValue);
    await source.markSecretAvailable(originalSecret.id);
    const sourceOperator = (await source.listBusinessUnits(system.id)).find(({ kind }) => kind === "operator")!;
    await grantFixtureSecret(source, sourceOperator.id, "OPERATOR_SERVICE_KEY", originalSecret.id);
    await source.saveHarnessProfile({ role: "foreman", runtime: "claude-code", model: "review-fixture" });

    const downloadRequest = format === "zip"
      ? new Request(bundle + "/export", { method: "POST", body: JSON.stringify({ targets: [{ id: system.id }] }) })
      : new Request(`${path}/${system.id}/package`);
    const downloaded = await seller.fetch(downloadRequest);
    expect(downloaded.status).toBe(200);
    expect(sellerStarts).toBe(0);
    const archive = await downloaded.arrayBuffer();
    const archivePath = join(root, "archive." + format);
    await Bun.write(archivePath, archive);
    const extracted = join(root, "extracted");
    mkdirSync(extracted);
    let document: unknown;
    let blobs: { digest: string }[];
    if (format === "tar") {
      await extractBusinessTar(archivePath, extracted);
      ({ document, blobs } = await readBusinessPackage(extracted));
    } else {
      await extractBusinessZip(archivePath, extracted);
      const verified = await readBusinessBundleDirectory(extracted);
      [document] = verified.documents;
      blobs = verified.manifest.blobs;
    }
    expect(document).not.toHaveProperty("archiveReview");
    expect(document).toMatchObject({
      system: { name: system.name, metadata },
      projects: [{
        name: project.name,
        sources: [{ metadata: metadata.reference }],
        secretRequests: [{ name: originalSecret.name, metadata: { ...originalSecret.metadata, passwordColumn: "ordinary column" }, status: "requested" }],
      }],
      credentialBindings: [{ unitId: sourceOperator.id, name: "OPERATOR_SERVICE_KEY", requestId: originalSecret.id }],
    });
    expect(JSON.stringify(document)).not.toContain(vaultRef);
    expect(JSON.stringify(document)).not.toContain(vaultValue);
    expect(blobs).toHaveLength(1);
    expect(blobs[0].digest).not.toBe(digest);
    expect(await Bun.file(businessPackageBlob(extracted, blobs[0].digest)).text()).not.toContain(vaultValue);

    const imported = format === "zip"
      ? await (await startWebBundleUpload(buyer, bundle, archive)).complete()
      : await buyer.fetch(new Request(path + "/import-package", {
        method: "POST", headers: { "content-type": "application/x-tar" }, body: archive,
      }));
    expect(imported.status).toBe(202);
    const pending = await imported.json() as { pendingCredentials: boolean; installationId: string; credentials: Array<{ id: string; name: string }> };
    expect(pending.pendingCredentials).toBe(true);
    expect(pending.credentials).toHaveLength(1);
    const [credential] = pending.credentials;
    expect(credential.name).toBe(originalSecret.name);
    const target = await buyer.store;
    expect(await target.listBusinessSystems()).toEqual([]);
    const provide = (value: string) => buyer.fetch(new Request(bundle + "/" + pending.installationId + "/credentials", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: credential.id, value }),
    }));
    expect((await provide("bad\u0000value")).status).toBe(422);
    expect(await target.listBusinessSystems()).toEqual([]);
    const buyerValue = "receiver-key-v2";
    expect((await provide(buyerValue)).status).toBe(201);

    const restoredFile = makeFile(buyerValue);
    const restoredDigest = digestBytes(restoredFile);
    const [installed] = await target.listBusinessSystems();
    expect(installed.id).not.toBe(system.id);
    expect(installed).toMatchObject({
      name: system.name, metadata: { ...metadata, memo: "Example field begins [" + buyerValue + "] here." },
    });
    const [restored] = await target.listProjects(installed.id);
    expect(restored).toMatchObject({ name: project.name, metadata: { referenceValue: buyerValue } });
    expect(await target.listProjectSources(restored.id)).toMatchObject([{
      fileRef: `cas://${restoredDigest}`, metadata: { ...metadata.reference, referenceValue: buyerValue },
    }]);
    const attachment = (await target.listBusinessSystemArtifacts(installed.id)).find(({ summary }) => summary === "Private binary attachment");
    expect(attachment?.files).toMatchObject([{
      ref: `cas://${restoredDigest}`, digest: restoredDigest, path: "binary.dat", mediaType: "application/octet-stream",
    }]);
    expect(await buyer.storage.blob.get(restoredDigest)).toEqual(restoredFile);
    expect(await buyer.storage.blob.exists(digest)).toBe(false);
    const requests = await target.listSecretRequests(restored.id);
    expect(requests).toHaveLength(1);
    const [required] = requests;
    expect(required).toMatchObject({ name: originalSecret.name, status: "available", metadata: originalSecret.metadata });
    expect(required.id).not.toBe(originalSecret.id);
    expect(required.vaultRef).not.toBe(vaultRef);
    expect((await target.listSecretRequests(restored.id, "composition"))[0].metadata).toEqual({ ...requestMetadata, example: buyerValue });
    expect(await buyer.storage.secret.get(required.vaultRef)).toBe(buyerValue);
    expect(await target.db.query("SELECT validator_id,status,verification_digest FROM validator_runs WHERE request_id=?").get(required.id))
      .toEqual({ validator_id: "project-secret-structure@1", status: "passed", verification_digest: digestBytes(new TextEncoder().encode(buyerValue)) });
    const buyerOperator = (await target.listBusinessUnits(installed.id)).find(({ kind }) => kind === "operator")!;
    expect(buyerOperator.projectId).toBe(restored.id);
    expect(await listBusinessResourceGrants(target.db, buyerOperator.id)).toEqual([
      { name: "OPERATOR_SERVICE_KEY", kind: "secret", resourceId: required.id },
    ]);
  } finally {
    await Promise.all([seller.shutdown(), buyer.shutdown()]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export async function cli(root: string, ...arguments_: string[]) {
  const bun = Bun as unknown as { spawn(argv: string[], options: object): { exited: Promise<number>; stdout: ReadableStream; stderr: ReadableStream } };
  const child = bun.spawn([Bun.argv[0], "run", "backend/src/cli.ts", "business", ...arguments_], {
    env: { ...process.env, FACTORY_ROOT: root, FACTORY_DB_PATH: join(root, "factory.db"), BUSINESS_DB_PATH: join(root, "factory.db"),
      MAO_VAULT_PATH: join(root, "vault.json"), MAO_VAULT_KEY_PATH: join(root, "vault.key") },
    stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

export async function productionCli(root: string, ...arguments_: string[]) {
  return providerCli(root, false, ["business", ...arguments_]);
}

export const asyncEnv = (root: string) => ({
  MAO_STORAGE_MODE: "production", MAO_STATE_PROVIDER: "sqlite", MAO_BLOB_PROVIDER: "local", MAO_SECRET_PROVIDER: "local",
  MAO_ASYNC_SQL: "1", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://" + join(root, "factory.db"),
});

export async function providerCli(root: string, asynchronous: boolean, arguments_: string[]) {
  const bun = Bun as unknown as { spawn(argv: string[], options: object): { exited: Promise<number>; stdout: ReadableStream; stderr: ReadableStream } };
  const environment = {
    ...process.env,
    MAO_STORAGE_MODE: "production",
    MAO_STATE_PROVIDER: "sqlite",
    MAO_BLOB_PROVIDER: "local",
    MAO_SECRET_PROVIDER: "local",
    FACTORY_ROOT: root,
    FACTORY_DB_PATH: join(root, "factory.db"),
    BUSINESS_DB_PATH: join(root, "factory.db"),
    MAO_VAULT_PATH: join(root, "vault.json"),
    MAO_VAULT_KEY_PATH: join(root, "vault.key"),
    MAO_ASYNC_SQL: asynchronous ? "1" : "0",
    ...(asynchronous ? { MAO_SQLITE_DSN: asyncEnv(root).MAO_SQLITE_DSN } : {}),
  };
  const child = bun.spawn([Bun.argv[0], "run", "backend/src/cli.ts", ...arguments_], { env: environment, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

export async function intake(app: ReturnType<typeof factory>, system: string, name: string, contents: string) {
  const body = new FormData();
  body.set("name", name);
  body.set("business_system_id", system);
  body.append("files", new File([contents], `${name}.txt`));
  const response = await app.fetch(new Request("http://localhost/api/v1/projects/intake", { method: "POST", body }));
  expect(response.status).toBe(201);
  return await response.json() as { id: string; sources: Array<{ fileRef: string }> };
}
