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

test("Web TAR archives preserve business data and replace occurrences of Vault values without starting a reviewer", { timeout: 90_000 }, () => expectOriginalWebArchive("tar"));
test("Web ZIP archives preserve business data and replace occurrences of Vault values without starting a reviewer", { timeout: 90_000 }, () => expectOriginalWebArchive("zip"));

for (const format of ["tar", "zip"] as const) {
  const attachment = format === "zip";
  test("Web " + format + " reopens only the earlier credential that causes a key collision in " + (attachment ? "a JSON file" : "metadata"), { timeout: 90_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "mao-web-key-conflict-"));
    const seller = createAsyncApp({ root: join(root, "seller"), dispatchers: {} });
    const buyer = createAsyncApp({ root: join(root, "buyer"), dispatchers: {} });
    const base = "http://localhost/api/v1/business-bundles";
    const old = "seller-first-fixture";
    const other = "seller-second-fixture";
    const collision = "buyer-existing-field";
    const corrected = "buyer-corrected-first";
    const retained = "buyer-retained-second";
    const fields = { [old]: "first record", [collision]: "second record" };
    try {
      const source = await seller.store;
      const system = await source.createBusinessSystem({
        name: "Key conflicts", metadata: { note: other, ...(!attachment && { fields }) },
      });
      const project = await source.createProject({ businessSystemId: system.id, name: "Fixture" });
      if (attachment) {
        const digest = await seller.storage.blob.put(new TextEncoder().encode(JSON.stringify(fields)));
        await source.createArtifact({
          projectId: project.id, recordType: "artifact", kind: "binary", ref: "artifact://json", summary: "Field fixture", status: "sealed",
          files: [{ ref: "cas://" + digest, digest, path: "fixture.json", mediaType: "application/json" }], metadata: {},
        });
      }
      for (const [name, value] of [["FIRST", old], ["SECOND", other]]) {
        const request = await source.createSecretRequest({ projectId: project.id, name, vaultRef: "vault://secret/" + source.uuid() });
        await seller.storage.secret.put(request.vaultRef, value);
        await source.markSecretAvailable(request.id);
      }
      const exported = await seller.fetch(format === "zip"
        ? new Request(base + "/export", { method: "POST", body: JSON.stringify({ targets: [{ id: system.id }] }) })
        : new Request("http://localhost/api/v1/business-systems/" + system.id + "/package"));
      expect(exported.status).toBe(200);
      const upload = await startWebBundleUpload(buyer, base, await exported.arrayBuffer(), format);
      const staged = await upload.complete();
      expect(staged.status).toBe(202);
      const { credentials } = await staged.json() as { credentials: Array<{ name: string; id: string }> };
      expect(credentials).toHaveLength(2);
      const first = credentials.find(entry => entry.name === "FIRST")!;
      const second = credentials.find(entry => entry.name === "SECOND")!;
      const provide = (id: string, value: string) => buyer.fetch(new Request(base + "/" + upload.id + "/credentials", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, value }),
      }));
      expect((await provide(first.id, collision)).status).toBe(202);
      const conflict = await provide(second.id, retained);
      expect(conflict.status).toBe(202);
      const retry = await conflict.json() as { message: string; credentials: unknown[] };
      expect(retry).toMatchObject({ pendingCredentials: true, installationId: upload.id, code: "ARCHIVE_CREDENTIAL_KEY_CONFLICT" });
      expect(retry.message).toContain(attachment ? "JSON 附件" : "正文");
      expect(retry.credentials).toEqual([first]);
      const stage = await Bun.file(join(root, "buyer", "archive-transfers", "pending-credentials", upload.id, "stage.json")).text();
      for (const secret of [collision, retained]) {
        expect(JSON.stringify(retry)).not.toContain(secret);
        expect(stage).not.toContain(secret);
      }
      const target = await buyer.store;
      expect(await target.listBusinessSystems()).toEqual([]);
      expect(await (await upload.complete()).json()).toEqual(retry);
      expect(await (await provide(second.id, "ignored")).json()).toEqual(retry);
      expect((await provide(first.id, "invalid\u0000value")).status).toBe(422);
      expect(await (await upload.complete()).json()).toEqual(retry);
      const installed = await provide(first.id, corrected);
      expect(installed.status).toBe(201);
      expect(await (await upload.complete()).json()).toEqual(await installed.json());
      const [restored] = await target.listBusinessSystems();
      expect(restored.metadata.note).toBe(retained);
      const expected = { [corrected]: "first record", [collision]: "second record" };
      if (attachment) {
        const artifact = (await target.listBusinessSystemArtifacts(restored.id)).find(entry => entry.summary === "Field fixture")!;
        const digest = artifact.files?.[0]?.digest;
        if (!digest) throw new Error("missing imported JSON attachment digest");
        const file = await buyer.storage.blob.get(digest);
        expect(JSON.parse(new TextDecoder().decode(file))).toEqual(expected);
      } else expect(restored.metadata.fields).toEqual(expected);
      const [imported] = await target.listProjects(restored.id);
      const requests = await target.listSecretRequests(imported.id);
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(await buyer.storage.secret.get(request.vaultRef)).toBe(request.name === "FIRST" ? corrected : retained);
      }
    } finally {
      await Promise.all([seller.shutdown(), buyer.shutdown()]);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
}

test("Web ZIP import labels and validates same-name Vault credential cards per business and project", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-web-project-credential-cards-"));
  const seller = createAsyncApp({ root: join(root, "seller"), dispatchers: {} });
  const buyer = createAsyncApp({ root: join(root, "buyer"), dispatchers: {} });
  const base = "http://localhost/api/v1/business-bundles";
  const name = "SERVICE_API_KEY";
  const owners = [["Unit A", "Sales"], ["Unit A", "Accounting"], ["Unit B", "Sales"]];
  try {
    const source = await seller.store;
    const systems = new Map<string, string>();
    for (const [systemName, projectName] of owners) {
      let systemId = systems.get(systemName);
      if (!systemId) {
        systemId = (await source.createBusinessSystem({ name: systemName })).id;
        systems.set(systemName, systemId);
      }
      const project = await source.createProject({ businessSystemId: systemId, name: projectName });
      const request = await source.createSecretRequest({ projectId: project.id, name, vaultRef: "vault://secret/" + source.uuid() });
      await seller.storage.secret.put(request.vaultRef, `seller-only-${source.uuid()}`);
      await source.markSecretAvailable(request.id);
    }
    const exported = await seller.fetch(new Request(base + "/export", {
      method: "POST", body: JSON.stringify({ targets: [...systems.values()].map(id => ({ id })) }),
    }));
    expect(exported.status).toBe(200);
    const upload = await startWebBundleUpload(buyer, base, await exported.arrayBuffer());
    expect((await upload.complete()).status).toBe(201);
    const boot = await buyer.fetch(new Request("http://localhost/api/web/bootstrap"));
    expect(boot.status).toBe(200);
    const cards = ((await boot.json()) as { human_action_cards: HumanActionCard[] }).human_action_cards
      .filter(card => card.kind === "secret_request");
    expect(cards).toHaveLength(owners.length);
    const target = await buyer.store;
    for (const [index, [systemName, projectName]] of owners.entries()) {
      const installed = (await target.listBusinessSystems()).find(system => system.name === systemName)!;
      const project = (await target.listProjects(installed.id)).find(project => project.name === projectName)!;
      const card = cards.find(card => card.projectId === project.id)!;
      const [request] = await target.listSecretRequests(project.id);
      expect(request).toMatchObject({ name, status: "requested" });
      expect(card).toMatchObject({
        title: "补充导入凭据", summary: `请为 ${systemName} 下的 ${projectName} 项目配置 ${name}`,
        status: "open", priority: "blocking", presentation: "modal", businessSystemId: installed.id,
        projectId: project.id, payload: { request_id: request.id, name },
      });
      const post = (action: string, body: unknown) => buyer.fetch(new Request(`http://localhost/api/v1/human-actions/${card.id}/${action}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }));
      const answer = async (value: string) => {
        const claimed = await post("claim", {});
        expect(claimed.status).toBe(200);
        const { claimToken } = (await claimed.json()) as { claimToken: string };
        return post("answer", { claim_token: claimToken, answer: { value } });
      };
      if (index === 0) {
        const rejected = await answer("invalid\u0000value");
        expect(rejected.status).toBe(422);
        expect(await rejected.json()).toMatchObject({ code: "SECRET_VALIDATION_FAILED", reason: "SECRET_CONTROL_CHARACTER" });
        expect((await target.getSecretRequest(request.id))?.status).toBe("requested");
        expect(await buyer.storage.secret.has(request.vaultRef)).toBe(false);
      }
      const value = `buyer-credential-${index}`;
      expect((await answer(value)).status).toBe(200);
      expect((await target.getSecretRequest(request.id))?.status).toBe("available");
      expect(await buyer.storage.secret.get(request.vaultRef)).toBe(value);
    }
  } finally {
    await Promise.all([seller.shutdown(), buyer.shutdown()]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Web ZIP fills owned and cross-business unit grants once and re-exports their buyer bindings", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-web-linked-grants-"));
  const seller = createAsyncApp({ root: join(root, "seller"), dispatchers: {} });
  const buyer = createAsyncApp({ root: join(root, "buyer"), dispatchers: {} });
  const base = "http://localhost/api/v1/business-bundles";
  const sellerValue = "synthetic-shared-source-credential";
  const buyerValue = "synthetic-shared-buyer-credential";
  const exportZip = (app: ReturnType<typeof createAsyncApp>, ids: string[]) => app.fetch(new Request(base + "/export", {
    method: "POST", body: JSON.stringify({ targets: ids.map(id => ({ id })) }),
  }));
  const unpack = async (response: Response, name: string) => {
    expect(response.status).toBe(200);
    const file = join(root, name + ".zip");
    await Bun.write(file, await response.arrayBuffer());
    const directory = join(root, name);
    mkdirSync(directory);
    await extractBusinessZip(file, directory);
    return readBusinessBundleDirectory(directory);
  };
  try {
    const source = await seller.store;
    const first = await source.createBusinessSystem({
      name: "Selected owned grant", metadata: { description: "Uses [" + sellerValue + "]" },
    });
    const second = await source.createBusinessSystem({ name: "Selected foreign grant consumer" });
    const textOnly = await source.createBusinessSystem({ name: "Copied content", metadata: { note: "Used " + sellerValue } });
    const foreign = await source.createBusinessSystem({ name: "Unselected foreign owner" });
    const firstProject = await source.createProject({ businessSystemId: first.id, name: "Owned project" });
    const secondProject = await source.createProject({ businessSystemId: second.id, name: "Consumer project" });
    const foreignProject = await source.createProject({ businessSystemId: foreign.id, name: "Unselected foreign project" });
    const createUnit = (id: string, businessSystemId: string, projectId: string) =>
      source.createBusinessUnit({ id, businessSystemId, projectId, name: id, kind: "operator", status: "ready", metadata: {} });
    const [firstUnit, secondUnit] = await Promise.all([
      createUnit("owned-grant-operator", first.id, firstProject.id),
      createUnit("foreign-grant-operator", second.id, secondProject.id),
    ]);
    const createRequest = async (projectId: string, name: string) => {
      const request = await source.createSecretRequest({ projectId, name, vaultRef: "vault://secret/" + source.uuid() });
      await seller.storage.secret.put(request.vaultRef, sellerValue);
      await source.markSecretAvailable(request.id);
      return request;
    };
    const owned = await createRequest(firstProject.id, "OWNED_SERVICE_KEY");
    const cross = await createRequest(foreignProject.id, "UNSELECTED_FOREIGN_SERVICE_KEY");
    expect(owned.vaultRef).not.toBe(cross.vaultRef);
    await grantFixtureSecret(source, firstUnit.id, "OWNED_ALIAS", owned.id);
    await grantFixtureSecret(source, secondUnit.id, "CROSS_BUSINESS_ALIAS", cross.id);

    const exported = await exportZip(seller, [first.id, second.id, textOnly.id]);
    const archive = await unpack(exported.clone(), "seller-export");
    expect(archive.documents).toHaveLength(3);
    expect(archive.documents[0].credentialLinks).toHaveLength(1);
    expect(archive.documents[0].credentialBindings).toMatchObject([{ unitId: firstUnit.id, name: "OWNED_ALIAS", requestId: owned.id }]);
    expect(archive.documents[1].credentialBindings).toMatchObject([{ unitId: secondUnit.id, name: "CROSS_BUSINESS_ALIAS" }]);
    const exportedJson = JSON.stringify(archive);
    for (const omitted of [sellerValue, owned.vaultRef, cross.vaultRef, cross.id, foreign.id, foreignProject.id, cross.name, foreignProject.name]) {
      expect(exportedJson).not.toContain(omitted);
    }

    const upload = await startWebBundleUpload(buyer, base, await exported.arrayBuffer());
    const awaiting = await upload.complete();
    expect(awaiting.status).toBe(202);
    const pending = await awaiting.json() as { pendingCredentials: boolean; installationId: string; credentials: Array<{ id: string }> };
    expect(pending).toMatchObject({ pendingCredentials: true, installationId: upload.id });
    expect(pending.credentials).toHaveLength(1);
    const target = await buyer.store;
    expect(await target.listBusinessSystems()).toEqual([]);
    const provide = (value: string) => buyer.fetch(new Request(base + "/" + pending.installationId + "/credentials", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: pending.credentials[0].id, value }),
    }));
    const finished = await provide(buyerValue);
    expect(finished.status).toBe(201);
    const receipt = await finished.json();
    const credentialReplay = await provide("synthetic-value-must-not-overwrite-receipt");
    const uploadReplay = await upload.complete();
    expect(credentialReplay.status).toBe(201);
    expect(uploadReplay.status).toBe(201);
    expect(await credentialReplay.json()).toEqual(receipt);
    expect(await uploadReplay.json()).toEqual(receipt);

    const systems = await target.listBusinessSystems();
    expect(systems).toHaveLength(3);
    const installedText = systems.find(system => system.name === textOnly.name)!;
    expect(installedText.metadata.note).toBe("Used " + buyerValue);
    const single = await unpack(await exportZip(buyer, [installedText.id]), "content-only-reexport");
    expect(single.documents[0].credentialLinks).toHaveLength(1);
    expect(JSON.stringify(single)).not.toContain(buyerValue);
    const installedFirst = systems.find(system => system.name === first.name)!;
    const installedSecond = systems.find(system => system.name === second.name)!;
    expect(installedFirst.metadata.description).toBe("Uses [" + buyerValue + "]");
    const [targetFirstUnit] = await target.listBusinessUnits(installedFirst.id);
    const [targetSecondUnit] = await target.listBusinessUnits(installedSecond.id);
    const [firstGrant] = await listBusinessResourceGrants(target.db, targetFirstUnit.id);
    const [secondGrant] = await listBusinessResourceGrants(target.db, targetSecondUnit.id);
    expect(firstGrant).toMatchObject({ name: "OWNED_ALIAS", kind: "secret" });
    expect(secondGrant).toMatchObject({ name: "CROSS_BUSINESS_ALIAS", kind: "secret" });
    const [firstRequest, secondRequest] = await Promise.all([
      target.getSecretRequest(firstGrant.resourceId),
      target.getSecretRequest(secondGrant.resourceId),
    ]);
    expect(firstRequest).toMatchObject({ name: owned.name, status: "available", projectId: targetFirstUnit.projectId });
    const requirements = (await target.listProjects(installedSecond.id)).find(project => project.metadata.archiveCredentialRequirements === true);
    expect(requirements).toBeDefined();
    expect(secondRequest).toMatchObject({ name: "CROSS_BUSINESS_ALIAS", status: "available", projectId: requirements!.id });
    expect(firstRequest!.id).not.toBe(secondRequest!.id);
    expect(firstRequest!.vaultRef).toBe(secondRequest!.vaultRef);
    for (const request of [firstRequest!, secondRequest!]) {
      expect([owned.vaultRef, cross.vaultRef]).not.toContain(request.vaultRef);
      expect(await buyer.storage.secret.get(request.vaultRef)).toBe(buyerValue);
    }

    const reexported = await unpack(await exportZip(buyer, [installedFirst.id, installedSecond.id]), "buyer-reexport");
    expect(reexported.documents[0].credentialLinks).toHaveLength(1);
    expect(reexported.documents[0].credentialBindings).toMatchObject([{ unitId: targetFirstUnit.id, name: "OWNED_ALIAS", requestId: firstRequest!.id }]);
    expect(reexported.documents[1].credentialBindings).toMatchObject([{ unitId: targetSecondUnit.id, name: "CROSS_BUSINESS_ALIAS", requestId: secondRequest!.id }]);
    const [reexportedLink] = reexported.documents[0].credentialLinks as Array<{ id: string }>;
    for (const [document, request] of [[reexported.documents[0], firstRequest!], [reexported.documents[1], secondRequest!]] as const) {
      const projects = document.projects as Array<{ secretRequests: Array<{ id: string; credentialId?: string }> }>;
      expect(projects.flatMap(project => project.secretRequests).find(item => item.id === request.id))
        .toMatchObject({ credentialId: reexportedLink.id });
    }
    for (const omitted of [sellerValue, buyerValue, firstRequest!.vaultRef, secondRequest!.vaultRef]) {
      expect(JSON.stringify(reexported)).not.toContain(omitted);
    }
  } finally {
    await Promise.all([seller.shutdown(), buyer.shutdown()]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Web package transfer verifies CAS files and gates buyer runs on acceptance", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-web-package-"));
  const seller = createAsyncApp({ root: join(root, "seller"), dispatchers: {} });
  let operatorStarts = 0;
  const buyer = createAsyncApp({ root: join(root, "buyer"), spawn: async () => {
    operatorStarts++;
    const records = operatorStarts === 1 ? [{ type: "error", text: "fixture failure" }] : [];
    return {
      stdout: new Blob([...records, { type: "result", result: "done" }].map((value) => JSON.stringify(value) + "\n")).stream(),
      exited: Promise.resolve(0), kill() {},
    };
  } });
  const request = (path: string, init?: RequestInit) => new Request("http://localhost/api/v1/business-systems" + path, init);
  try {
    const source = await seller.store;
    const selected = await source.createBusinessSystem({ name: "Portable web factory" });
    const file = new TextEncoder().encode("portable web project bytes\n");
    const digest = await seller.storage.blob.put(file);
    await source.onboardProject({ businessSystemId: selected.id, name: "Source", fileRef: `cas://${digest}` }, false);
    const downloaded = await seller.fetch(request(`/${selected.id}/package`));
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("content-disposition")).toContain(".mao.tar");
    const archive = await downloaded.arrayBuffer();
    const importPackage = (body: ArrayBuffer) => buyer.fetch(request("/import-package", {
      method: "POST", headers: { "content-type": "application/x-tar" }, body,
    }));
    expect((await importPackage(archive.slice(0, 512))).status).toBe(400);
    expect(await buyer.storage.blob.head(digest)).toBeUndefined();
    const imported = await importPackage(archive);
    expect(imported.status).toBe(201);
    const result = await imported.json() as { system: { id: string; name: string }; acceptance: string };
    expect(result.system.id).not.toBe(selected.id);
    expect(result.system.name).toBe(selected.name);
    expect(result.acceptance).toBe("needs_acceptance");
    expect(await buyer.storage.blob.get(digest)).toEqual(file);
    const createRun = () => buyer.fetch(request(`/${result.system.id}/runs`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    }));
    expect(await (await createRun()).json()).toMatchObject({ code: "BUSINESS_ACCEPTANCE_REQUIRED" });
    const target = await buyer.store;
    const accept = (runKey?: string) => buyer.fetch(request(`/${result.system.id}/accept`, {
      method: "POST", body: JSON.stringify(runKey ? { run_key: runKey } : {}),
    }));
    expect(await (await accept()).json()).toEqual({ state: "needs_acceptance", runStatus: "not_started" });
    expect(await target.listBusinessRuns(result.system.id)).toEqual([]);
    const operator = (await target.listBusinessUnits(result.system.id)).find(({ kind }) => kind === "operator")!;
    await target.saveHarnessProfile({ role: "operator", runtime: "claude-code", model: "fixture" });
    await target.updateOperatorBinding(result.system.id, operator.id, { harnessRuntime: "claude-code", model: "fixture" });
    const first = await accept("first-attempt");
    expect(first.status).toBe(202);
    const failure = await first.json() as { runId: string };
    expect((await waitForAcceptanceRun(target, failure.runId)).status).toBe("failed");
    expect(await (await accept("first-attempt")).json()).toMatchObject({ state: "needs_acceptance", runStatus: "failed", runId: failure.runId });
    expect(await (await createRun()).json()).toMatchObject({ code: "BUSINESS_ACCEPTANCE_REQUIRED" });
    const [start, duplicate] = await Promise.all([accept("second-attempt"), accept("second-attempt")]);
    const second = await start.json() as { runId: string };
    expect(await duplicate.json()).toMatchObject({ runId: second.runId });
    expect(second.runId).not.toBe(failure.runId);
    expect((await waitForAcceptanceRun(target, second.runId)).status).toBe("completed");
    await target.updateOperatorBinding(result.system.id, operator.id, { harnessRuntime: "claude-code", model: "different-model" });
    expect(await (await accept()).json()).toMatchObject({ code: "PACKAGE_ACCEPTANCE_CHANGED" });
    expect(await (await createRun()).json()).toMatchObject({ code: "BUSINESS_ACCEPTANCE_REQUIRED" });
    await target.updateOperatorBinding(result.system.id, operator.id, { harnessRuntime: "claude-code", model: "fixture" });
    const accepted = await accept();
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ state: "accepted", admitted: 0, acceptanceRunId: second.runId });
    expect(await (await accept("second-attempt")).json()).toMatchObject({ state: "accepted", acceptanceRunId: second.runId });
    expect(operatorStarts).toBe(2);
    expect((await target.listUnitRuns(second.runId)).find(({ unitId }) => unitId === operator.id)?.outputs).toEqual([]);
    const queued = await createRun();
    expect(queued.status).toBe(202);
    expect(await queued.json()).toMatchObject({ businessSystemId: result.system.id });
  } finally {
    await Promise.all([seller.shutdown(), buyer.shutdown()]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("sync Web archives carry executable contracts and verify with the buyer's local Harness", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-portable-local-harness-"));
  const app = (name: string, operator?: NonNullable<Parameters<typeof createApp>[0]>["operator"]) => {
    const storageRoot = join(root, name);
    mkdirSync(storageRoot);
    return createApp({ storageRoot, dbPath: join(storageRoot, "factory.db"), legacyPath: ":memory:", dispatchWork: false, operator });
  };
  const seller = app("seller");
  const buyer = app("buyer", { spawn: async () => ({
    stdout: new Blob([
      JSON.stringify({ type: "result", result: "done" }) + "\n",
    ]).stream(), exited: Promise.resolve(0), kill() {},
  }) });
  const path = "http://localhost/api/v1/business-systems";
  try {
    const system = seller.store.createBusinessSystem({ name: "Report production" });
    const project = seller.store.createIntake({ name: "Report project", requirements: "Format a report", business_system_id: system.id });
    const units = seller.store.listBusinessUnits(system.id);
    const machine = units.find(({ kind }) => kind === "machine")!;
    const operator = units.find(({ kind }) => kind === "operator")!;
    const profileId = "operator:claude-code:seller";
    seller.store.saveHarnessProfile({ id: profileId, role: "operator", runtime: "claude-code", model: "report-model",
      mode: "session", baseUrl: "https://private-provider.example.invalid", secretRef: "vault://secret/seller-profile" });
    seller.store.updateOperatorBinding(system.id, operator.id, { harnessRuntime: "claude-code", profileId });
    const oldFile = new TextEncoder().encode("previous report");
    const previousDigest = await seller.storage.blob.put(oldFile);
    const previousReport = seller.store.addArtifact({
      projectId: project.id, kind: "report", recordType: "artifact", ref: "material://formatted-report",
      summary: "Archived report", producer: { operator: operator.id }, metadata: {},
      files: [{ ref: `cas://${previousDigest}`, path: "report.txt", mediaType: "text/plain", digest: previousDigest }],
    });
    seller.store.addArtifact({
      projectId: project.id, kind: "report", recordType: "artifact", ref: "report-summary.html",
      summary: "Archived report summary", producer: { operator: operator.id }, metadata: {}, files: [],
    });
    seller.store.createBusinessConversion({ businessSystemId: system.id, kind: "record-production", summary: "Archived production",
      status: "completed", inputs: [], outputs: [previousReport.ref], metadata: {} });
    seller.store.db.query("UPDATE business_units SET metadata=? WHERE id=?").run(JSON.stringify({ output_gate: { kind: "report" } }), operator.id);
    const inputSchema = { type: "object", required: ["caption"], properties: { caption: { type: "string", minLength: 2 } } };
    seller.store.updateBusinessSystemMetadata(system.id, { graph: {
      nodes: [{ id: machine.id, type: "machine" }, { id: operator.id, type: "operator" }],
      edges: [{ source: machine.id, target: operator.id }], inputSchema,
    } });
    const bundlePath = "http://localhost/api/v1/business-bundles";
    const downloaded = await seller.fetch(new Request(bundlePath + "/export", {
      method: "POST", body: JSON.stringify({ targets: [{ id: system.id }] }),
    }));
    expect(downloaded.status).toBe(200);
    const imported = await buyer.fetch(new Request(bundlePath + "/import", { method: "POST",
      headers: { "content-type": "application/zip" }, body: await downloaded.arrayBuffer() }));
    expect(imported.status).toBe(201);
    const { members: [installed] } = await imported.json() as { members: { id: string }[] };
    const [restoredProject] = buyer.store.listProjects(installed.id);
    expect(restoredProject.id).not.toBe(project.id);
    expect(restoredProject.metadata.requirements).toBe("Format a report");
    const restored = buyer.store.listBusinessUnits(installed.id);
    const restoredOperator = restored.find(({ kind }) => kind === "operator")!;
    const restoredMachine = restored.find(({ kind }) => kind === "machine")!;
    expect(restoredOperator).toMatchObject({ projectId: restoredProject.id, harnessRuntime: "claude-code", model: "report-model",
      metadata: { output_gate: { kind: "report" } } });
    expect(restoredOperator.profileId).toBeUndefined();
    expect(JSON.stringify(restored)).not.toContain("private-provider.example.invalid");
    expect(buyer.store.getBusinessSystem(installed.id)?.metadata.graph).toMatchObject({
      edges: [{ source: restoredMachine.id, target: restoredOperator.id }], inputSchema,
    });
    const previous = buyer.store.listBusinessSystemArtifacts(installed.id).find(record => record.summary === "Archived report")!;
    expect(previous.ref).toBe(`artifact://${previous.id}`);
    const restoredSummary = buyer.store.listBusinessSystemArtifacts(installed.id).find(record => record.summary === "Archived report summary")!;
    expect(restoredSummary.ref).toBe(`artifact://${restoredSummary.id}`);
    expect(await buyer.storage.blob.get(previousDigest)).toEqual(oldFile);
    expect(buyer.store.listBusinessConversions(installed.id).find(item => item.summary === "Archived production")?.outputs).toEqual([previous.ref]);
    buyer.store.saveHarnessProfile({ role: "operator", runtime: "claude-code", model: "report-model", mode: "session", baseUrl: "" });
    const bindings = { run_key: "report-acceptance", parameters: { caption: "Quarterly report" } };
    const accept = (value: typeof bindings) => buyer.fetch(new Request(`${path}/${installed.id}/accept`, { method: "POST", body: JSON.stringify(value) }));
    const invalid = await accept({ ...bindings, parameters: { caption: "Q" } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "BUSINESS_RUN_PARAMETERS_INVALID", field: "caption" });
    const started = await accept(bindings);
    expect(started.status).toBe(202);
    const { runId } = await started.json() as { runId: string };
    for (let attempt = 0; attempt < 200 && !["completed", "failed"].includes(buyer.store.getBusinessRun(runId)?.status ?? ""); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const executed = buyer.store.listUnitRuns(runId).find(({ unitId }) => unitId === restoredOperator.id);
    expect(executed?.inputs).toContain("caption=Quarterly report");
    expect(executed).toMatchObject({ status: "completed", outputs: [] });
    expect(await (await accept(bindings)).json()).toMatchObject({ state: "accepted", acceptanceRunId: runId });
  } finally {
    await Promise.all([seller.shutdown(), buyer.shutdown()]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
