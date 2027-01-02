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

test("CLI business import and acceptance stop at a frozen authority", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-package-frozen-"));
  const source = join(root, "package");
  const app = createAsyncApp({ root, env: asyncEnv(root), dispatchers: {} });
  try {
    const { ledger } = await app.management.start();
    const { epoch } = await ledger.status();
    await ledger.freeze(epoch);
    await createBusinessPackage(source, { schema: "mao.business-system/1", system: { name: "Frozen import" } }, root, []);
    for (const asynchronous of [false, true]) {
      const blocked = await providerCli(root, asynchronous, ["business", "import", source, "--root", root]);
      expect(blocked.stderr).toContain("MANAGEMENT_FENCED");
      expect(blocked.code).not.toBe(0);
    }
    const acceptance = await providerCli(root, true, ["business", "accept", "blocked"]);
    expect(acceptance.stderr).toContain("MANAGEMENT_FENCED");
    expect(acceptance.code).not.toBe(0);
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("CLI business packages preserve the graph and runtime of a projectless developer system", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-projectless-package-"));
  const sellerRoot = join(root, "seller");
  const buyerRoot = join(root, "buyer");
  const packageRoot = join(root, "package");
  let systemId: string;
  try {
    const sellerStorage = createAsyncStorageProviders({ root: sellerRoot, env: asyncEnv(sellerRoot) });
    const seller = await openAsyncBusinessStore(sellerStorage);
    try {
      const system = await seller.createBusinessSystem({ name: "Independent development" });
      systemId = system.id;
      await seller.createBusinessUnit({ id: "developer", businessSystemId: system.id, kind: "operator", name: "Reviewer", status: "pending",
        harnessRuntime: "claude-code", model: "fixture-developer", metadata: { operator_role: "developer" } });
      await seller.updateBusinessSystemMetadata(system.id, { graph: { nodes: [{ id: "developer", type: "operator" }], edges: [] } });
    } finally {
      await seller.close();
      await closeAsyncStorage(sellerStorage);
    }
    const exported = await providerCli(sellerRoot, true, ["business", "export", systemId, "--package", packageRoot, "--include-sensitive", "platform"]);
    expect(exported.code).toBe(0);
    const imported = await providerCli(buyerRoot, true, ["business", "import", packageRoot, "--root", buyerRoot]);
    expect(imported.code).toBe(0);
    const restoredId = JSON.parse(imported.stdout).system.id;
    const buyer = createAsyncApp({ root: buyerRoot, env: asyncEnv(buyerRoot), spawn: async (argv) => {
      expect(argv).toContain("fixture-developer");
      return { stdout: new Blob(['{"type":"result","result":"Review completed"}\n']).stream(), exited: Promise.resolve(0), kill() {} };
    } });
    try {
      const store = await buyer.store;
      const system = (await store.getBusinessSystem(restoredId))!;
      const [unit] = await store.listBusinessUnits(restoredId);
      expect(unit.id).not.toBe("developer");
      expect(unit.projectId).toBeUndefined();
      expect(await store.listProjects(restoredId)).toEqual([]);
      expect(system.metadata.graph).toEqual({ nodes: [{ id: unit.id, type: "operator" }], edges: [] });
      await store.saveHarnessProfile({ role: "operator", runtime: "claude-code", model: "fixture-profile" });
      const response = await buyer.fetch(new Request(`http://localhost/api/v1/business-systems/${restoredId}/accept`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run_key: "test-developer" }),
      }));
      expect(response.status).toBe(202);
      const { runId } = await response.json() as { runId: string };
      const acceptanceRun = await waitForAcceptanceRun(store, runId);
      if (acceptanceRun.status !== "completed") throw new Error(JSON.stringify(await store.listUnitRuns(runId)));
      expect(await store.listUnitRuns(runId)).toMatchObject([{ unitId: unit.id, status: "completed", outputs: [] }]);
    } finally { await buyer.shutdown(); }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("moves selected business data and file bytes into a fresh factory root", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-business-package-"));
  const sellerRoot = join(root, "seller");
  const packageRoot = join(root, "public");
  const buyerRoot = join(root, "buyer");
  const seller = factory(sellerRoot);
  try {
    const selected = seller.store.createBusinessSystem({ name: "Portable factory" });
    const other = seller.store.createBusinessSystem({ name: "Unselected factory" });
    const project = await intake(seller, selected.id, "Public input", "source document\n");
    await intake(seller, other.id, "PRIVATE-UNRELATED-MARKER", "unselected bytes\n");
    const outputPath = join(sellerRoot, "generated.txt");
    const outputText = "output that a downstream Operator can read\n";
    await Bun.write(outputPath, outputText);
    const sellerWarehouse = new Warehouse(sellerRoot, seller.store.db, seller.store.clock);
    const outputDigest = await sellerWarehouse.putFile(outputPath);
    const outputSize = new TextEncoder().encode(outputText).byteLength;
    const material = seller.store.addArtifact({
      projectId: project.id, recordType: "material", kind: "build.report", ref: "material://report", summary: "Build report",
      files: [{ ref: "cas://" + outputDigest, path: "generated.txt", digest: outputDigest, mediaType: "text/plain" }],
      metadata: {},
    });
    seller.store.registerArtifactFiles(material.id, [{ position: 0, digest: outputDigest, size: outputSize }]);
    seller.store.createBusinessRun(selected.id);
    const exported = await cli(sellerRoot, "export", selected.id, "--package", packageRoot, "--include-sensitive", "platform");
    expect(exported.code).toBe(0);
    expect(readdirSync(packageRoot).sort()).toEqual(["blobs", "business.json", "manifest.json"]);
    expect(JSON.parse(exported.stdout).blobs).toHaveLength(2);
    expect(await Bun.file(join(packageRoot, "business.json")).text()).not.toContain("PRIVATE-UNRELATED-MARKER");

    const verified = await cli(join(root, "isolated"), "verify", packageRoot);
    expect(verified.code).toBe(0);
    expect(JSON.parse(verified.stdout)).toEqual({ ok: true, problems: [], acceptance: "not_run" });
    expect(existsSync(join(root, "isolated"))).toBe(false);
    const imported = await cli(join(root, "isolated"), "import", packageRoot, "--root", buyerRoot);
    expect(imported.code).toBe(0);
    expect(JSON.parse(imported.stdout)).toMatchObject({ root: buyerRoot, system: { name: "Portable factory" }, acceptance: "not_run" });
    const buyer = factory(buyerRoot);
    try {
      const system = buyer.store.listBusinessSystems()[0];
      const [importedProject] = buyer.store.listProjects(system.id);
      expect(system.id).not.toBe(selected.id);
      expect(importedProject.id).not.toBe(project.id);
      expect(buyer.store.listBusinessRunsWithUnits(system.id)).toEqual([]);
      const digest = project.sources[0].fileRef.slice(6);
      const download = await buyer.fetch(new Request(`http://localhost/api/v1/projects/${importedProject.id}/files/${digest}`));
      expect(download.status).toBe(200);
      expect(await download.text()).toBe("source document\n");
      const [importedMaterial] = buyer.store.listArtifacts(importedProject.id);
      expect(importedMaterial.id).not.toBe(material.id);
      expect(importedMaterial.files).toEqual(material.files);
      const grants = buyer.store.artifactFileGrants(system.id, [importedMaterial.id]);
      expect(grants).toEqual([{ artifactId: importedMaterial.id, position: 0, digest: outputDigest, size: outputSize }]);
      const buyerWarehouse = new Warehouse(buyerRoot, buyer.store.db, buyer.store.clock);
      const stage = createMaterialFileStage(buyerWarehouse);
      try {
        const { mounts } = await stage.prepareInputs(grants);
        expect(await Bun.file(mounts[0].source).text()).toBe(outputText);
      } finally { stage.close(); }

      const metadataImport = await buyer.fetch(new Request("http://localhost/api/v1/business-systems/import", {
        method: "POST", headers: { "content-type": "application/json" }, body: await Bun.file(join(packageRoot, "business.json")).text(),
      }));
      expect(metadataImport.status).toBe(201);
      const { system: metadataSystem, records } = await metadataImport.json();
      expect(records[0].files).toEqual(material.files);
      expect(buyer.store.artifactFileGrants(metadataSystem.id, [records[0].id])).toEqual([]);
    } finally { buyer.stop(); }

    await Bun.write(businessPackageBlob(packageRoot, outputDigest), "Changed" + outputText.slice(7));
    const changed = await cli(join(root, "isolated"), "verify", packageRoot);
    expect(changed.code).toBe(1);
    expect(JSON.parse(changed.stdout)).toMatchObject({ ok: false, problems: [{ reason: "blob checksum" }] });
    const rejectedRoot = join(root, "rejected-import");
    expect((await cli(join(root, "isolated"), "import", packageRoot, "--root", rejectedRoot)).code).toBe(1);
    expect(existsSync(rejectedRoot)).toBe(false);
  } finally { seller.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("async CLI roundtrip preserves default scheduling and accepts a Registry without the seller's path", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-package-async-roundtrip-"));
  const sellerRoot = join(root, "seller");
  const buyerRoot = join(root, "buyer");
  const packageRoot = join(root, "package");
  const registry = join(sellerRoot, "registry");
  cpSync(join(import.meta.dir, "../../tests/fixtures/registry-m2"), registry, { recursive: true });
  try {
    const notes = join(buyerRoot, "notes");
    mkdirSync(notes, { recursive: true });
    await Bun.write(join(notes, "input.txt"), "buyer supplied note\n");
    const line = join(registry, "lines", "note-every.yaml");
    await Bun.write(line, (await Bun.file(line).text()).replace("/tmp/notes", JSON.stringify(notes.replaceAll("\\", "/"))));
    const storage = createAsyncStorageProviders({ root: sellerRoot, env: asyncEnv(sellerRoot) });
    const store = await openAsyncBusinessStore(storage);
    let systemId = "";
    try {
      const system = await store.createBusinessSystem({ name: "Portable async", metadata: {
        kernel: { registry_root: registry, line: "note-every@1" },
      } });
      systemId = system.id;
      const project = await store.createProject({ businessSystemId: system.id, name: "Selected" });
      await store.createBusinessUnit({ id: "work-unit", businessSystemId: system.id, projectId: project.id, kind: "machine", name: "Work", status: "ready", metadata: {} });
    } finally { await store.close(); await closeAsyncStorage(storage); }
    const exported = await providerCli(sellerRoot, true, ["business", "export", systemId, "--package", packageRoot, "--include-sensitive", "platform"]);
    expect(exported.stderr).toBe("");
    expect(exported.code).toBe(0);
    const document = JSON.parse(await Bun.file(join(packageRoot, "business.json")).text());
    expect(document.graphMode).toBe("default");
    expect(document.registry?.treeDigest).toMatch(/^sha256:/);
    expect(JSON.stringify(document)).not.toContain(JSON.stringify(registry).slice(1, -1));
    renameSync(registry, registry + "-offline");
    const verify = await providerCli(buyerRoot, true, ["business", "verify", packageRoot]);
    expect(JSON.parse(verify.stdout)).toMatchObject({ ok: true, acceptance: "not_run" });
    const imported = await providerCli(buyerRoot, true, ["business", "import", packageRoot, "--root", buyerRoot]);
    expect(imported.stderr).toBe("");
    const report = JSON.parse(imported.stdout);
    expect(report.acceptance).toBe("needs_acceptance");
    const bindings = join(root, "bindings.json");
    await Bun.write(bindings, JSON.stringify({ run_key: "buyer-registry" }));
    const start = await providerCli(buyerRoot, true, ["business", "accept", report.system.id, "--bindings", bindings]);
    expect(start.stderr).toBe("");
    expect(start.code).toBe(0);
    const pending = JSON.parse(start.stdout);
    expect(pending).toMatchObject({ state: "needs_acceptance", runStatus: "queued" });
    const buyer = createAsyncApp({ root: buyerRoot, env: asyncEnv(buyerRoot), runtime: new LocalProvider({
      "count-text": [Bun.argv[0], resolve("tests/fakes/tools/count_text.ts")],
      "pull-notes": [Bun.argv[0], resolve("tests/fakes/tools/pull_notes.ts")],
    }) });
    try {
      await buyer.recoverQueuedWork();
      expect((await waitForAcceptanceRun(await buyer.store, pending.runId)).status).toBe("completed");
      const accepted = await providerCli(buyerRoot, true, ["business", "accept", report.system.id, "--bindings", bindings]);
      expect(accepted.stderr).toBe("");
      const acceptance = JSON.parse(accepted.stdout);
      expect(acceptance).toMatchObject({ state: "accepted", admitted: 0, acceptanceRunId: pending.runId });
      expect(acceptance.epoch).toMatch(/^e-/);
      const run = await buyer.fetch(new Request("http://localhost/api/v1/business-systems/" + report.system.id + "/runs", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dispatch: false }),
      }));
      expect(run.status).toBe(202);
      const runRecord = await run.json() as { id: string; status: string; metadata: unknown };
      expect(runRecord).toMatchObject({ status: "queued", metadata: { kernel: { line: "Line:note-every@1" } } });
      expect(await (await buyer.store).listUnitRuns(runRecord.id)).toHaveLength(1);
    } finally { await buyer.shutdown(); }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

