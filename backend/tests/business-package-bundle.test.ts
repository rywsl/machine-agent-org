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

test("keyless bundle checks redispatch the same queued acceptance runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-bundle-keyless-"));
  let app = createAsyncApp({ root, dispatchers: {} });
  try {
    const { store, accept, bindings } = await legacyBundleFixture(app);
    expect((await accept()).status).toBe(202);
    const ids = await store.listRecoverableBusinessRunIds();
    expect(ids).toHaveLength(2);
    await app.shutdown();
    const dispatched: string[] = [];
    app = createAsyncApp({ root, dispatchers: { operator: id => { dispatched.push(id); } } });
    const check = await app.fetch(new Request(bundleEndpoint + "/accept", {
      method: "POST", body: JSON.stringify({ members: bindings.members }),
    }));
    expect(check.status).toBe(202);
    expect(dispatched.sort()).toEqual(ids.sort());
    expect((await (await app.store).listRecoverableBusinessRunIds()).sort()).toEqual(ids);
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("slow and failing bundle stops do not block recovery or duplicate an in-flight cancellation", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-bundle-stop-isolation-"));
  const dispatched: string[] = [];
  const attempts: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let failing = true;
  const app = createAsyncApp({ root, dispatchers: {
    operator: id => { dispatched.push(id); },
    cancelRun: async id => {
      attempts.push(id);
      if (id === "slow") await blocked;
      else if (failing) throw new Error("worker unavailable");
    },
  } });
  try {
    const store = await app.store;
    const pending = await ordinaryQueuedRun(store);
    const stops = () => store.db.query("SELECT run_id FROM archive_bundle_stops").all();
    await store.db.exec("INSERT INTO archive_bundle_stops(run_id,installation_id) VALUES ('slow','old'),('failed','old')");
    for (let cycle = 0; cycle < 2; cycle++) {
      await app.recoverQueuedWork();
      expect(dispatched).toContain(pending.id);
      expect(await stops()).toHaveLength(2);
    }
    expect(attempts.filter(id => id === "slow")).toHaveLength(1);
    expect(attempts.filter(id => id === "failed")).toHaveLength(2);
    failing = false;
    release();
    await app.recoverArchiveStops();
    expect(await stops()).toHaveLength(0);
    expect(attempts.filter(id => id === "slow")).toHaveLength(1);
  } finally {
    release();
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("bundle acceptance commits all member events and connectors once across concurrent checks", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-bundle-commit-"));
  const app = createAsyncApp({ root, dispatchers: {} });
  try {
    const { members, store, accept, rollback } = await legacyBundleFixture(app);
    const [a, b] = members;
    const events = async () => (await store.eventsAfter()).filter(event => event.type === "business.system.accepted");
    const finish = async (id: string) => {
      const [run] = await store.listBusinessRuns(id);
      const [unit] = await store.listUnitRuns(run.id);
      expect(unit.inputs).toContain("count=3");
      await store.completeUnitRun(unit.id, "completed");
    };
    expect(await (await app.fetch(new Request("http://localhost/api/web/graph?scope=workarea&workarea=" + a.id))).json())
      .toMatchObject({ metadata: { bundleInstallationId: "installation", portability: { state: "needs_acceptance" } } });
    expect((await accept()).status).toBe(202);
    await finish(a.id);
    expect(await (await app.fetch(new Request("http://localhost/api/v1/business-systems/" + a.id + "/accept", { method: "POST", body: "{}" }))).json())
      .toMatchObject({ code: "BUSINESS_BUNDLE_ACCEPTANCE_REQUIRED" });
    for (const response of [await accept(), await accept(), await app.fetch(new Request(bundleEndpoint))]) {
      const current = await response.json() as { members: { state: string }[] };
      expect(current.members.map(member => member.state)).toEqual(["needs_acceptance", "needs_acceptance"]);
    }
    expect(await events()).toHaveLength(0);
    expect((await store.getIngressRoute(a.route))?.enabled).toBe(false);
    await finish(b.id);
    // Abort the second write inside the commit. The first member must remain untouched.
    await store.db.exec(`CREATE TRIGGER reject_acceptance BEFORE UPDATE ON business_systems
      WHEN NEW.id='${members.map(member => member.id).sort()[1]}' AND NEW.metadata LIKE '%"state":"accepted"%'
      BEGIN SELECT RAISE(ABORT,'fixture'); END`);
    expect((await accept()).status).toBe(409);
    expect(await events()).toHaveLength(0);
    for (const item of members) expect((await store.getIngressRoute(item.route))?.enabled).toBe(false);
    await store.db.exec("DROP TRIGGER reject_acceptance");
    const final = await Promise.all([accept(), accept()]);
    for (const response of final) expect(await response.json()).toMatchObject({ state: "accepted", rollbackAvailable: false });
    for (const item of members) expect((await store.getIngressRoute(item.route))?.enabled).toBe(true);
    expect(await events()).toHaveLength(2);
    expect((await rollback()).status).toBe(409);
    expect(await (await app.fetch(new Request(bundleEndpoint))).json()).toMatchObject({ state: "accepted" });
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("bundle rollback revokes pending and running claims and retries failed worker stops after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-bundle-rollback-"));
  const stopped: string[] = [];
  let app = createAsyncApp({ root, dispatchers: { cancelRun: () => { throw new Error("stop interrupted"); } } });
  try {
    const { members, store, accept, rollback } = await legacyBundleFixture(app);
    expect((await accept()).status).toBe(202);
    const runs = await Promise.all(members.map(async item => (await store.listBusinessRuns(item.id))[0]));
    const claim = await store.claimUnitRun(runs[0].id, members[0].name, "active");
    expect(claim?.status).toBe("running");
    expect((await rollback()).status).toBe(409);
    expect((await accept()).status).toBe(409);
    expect(await store.completeUnitRun(claim!.id, "completed", [], undefined, "active")).toBeUndefined();
    await app.shutdown();
    app = createAsyncApp({ root, dispatchers: { cancelRun: id => { stopped.push(id); } } });
    await app.recoverArchiveStops();
    const reopened = await app.store;
    for (const result of [await app.fetch(new Request(bundleEndpoint)), await app.fetch(new Request(bundleEndpoint + "/rollback", { method: "POST" }))]) {
      expect(await result.json()).toMatchObject({ state: "rolled_back", rollbackAvailable: false });
    }
    expect(stopped.sort()).toEqual(runs.map(run => run.id).sort());
    const cancelled = (await reopened.eventsAfter()).filter(event => event.type === "business.bundle.rolled_back");
    expect(cancelled).toHaveLength(1);
    let spawned = 0;
    const coordinator = new AsyncOperatorCoordinator({ store: reopened, cwd: root, spawn: () => { spawned++; throw new Error("unexpected worker"); } });
    try {
      for (const [index, run] of runs.entries()) {
        expect((await reopened.getBusinessRun(run.id))?.status).toBe("cancelled");
        expect((await reopened.getBusinessRunPlan(run.id)).dispatchAllowed).toBe(false);
        expect(await reopened.claimUnitRun(run.id, members[index].name, "late-worker")).toBeUndefined();
        await coordinator.dispatch(run.id);
      }
      expect(spawned).toBe(0);
      expect(await reopened.listRecoverableBusinessRunIds()).toEqual([]);
    } finally { await coordinator.close(); }
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("bundle acceptance and rollback have one terminal winner and reject incomplete historical receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-accept-rollback-"));
  const app = createAsyncApp({ root, dispatchers: {} });
  try {
    const { members, store, accept, rollback } = await legacyBundleFixture(app);
    await store.db.query("INSERT INTO archive_import_receipts(installation_id,manifest_digest,result) VALUES (?,?,?)")
      .run("installation", digestBytes(new Uint8Array()), JSON.stringify(members));
    const [first, second] = members;
    const original = await store.getBusinessSystem(second.id);
    await store.db.query("UPDATE business_systems SET metadata='{}' WHERE id=?").run(second.id);
    expect(await (await accept()).json()).toMatchObject({ code: "BUNDLE_MEMBERS_CHANGED" });
    expect(await store.listBusinessRuns(first.id)).toEqual([]);
    await store.db.query("UPDATE business_systems SET metadata=? WHERE id=?").run(JSON.stringify(original!.metadata), second.id);
    expect((await accept()).status).toBe(202);
    for (const member of members) {
      const [run] = await store.listBusinessRuns(member.id);
      const [unit] = await store.listUnitRuns(run.id);
      await store.completeUnitRun(unit.id, "completed");
    }
    const outcomes = await Promise.all([accept(), rollback()]);
    expect(outcomes.map(result => result.status).sort()).toEqual([200, 409]);
    const current = await (await app.fetch(new Request(bundleEndpoint))).json() as { state: string };
    expect(current.state).toBe(outcomes[0].ok ? "accepted" : "rolled_back");
    for (const member of members) {
      expect((await store.getBusinessSystem(member.id))?.metadata.portability).toMatchObject({ state: current.state });
      expect((await store.getIngressRoute(member.route))?.enabled).toBe(current.state === "accepted");
    }
    const events = await store.eventsAfter();
    expect(events.filter(event => event.type === "business.system.accepted")).toHaveLength(current.state === "accepted" ? 2 : 0);
    expect(events.filter(event => event.type === "business.bundle.rolled_back")).toHaveLength(current.state === "rolled_back" ? 1 : 0);
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("default Web archive bridge recovers queued and stale acceptance runs without claiming ordinary async work", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-archive-restart-"));
  const database = join(root, "factory.db");
  const initial = factory(root);
  initial.store.saveHarnessProfile({ role: "operator", runtime: "claude-code", model: "fixture", mode: "session", interfaceType: "anthropic", baseUrl: "" });
  const profiles = initial.store.listHarnessProfiles().map(profile => ({
    id: profile.id, role: profile.role, runtime: profile.runtime, model: profile.model, mode: profile.mode,
    interface_type: profile.interfaceType, base_url: profile.baseUrl, execution_mode: profile.executionMode,
    image: profile.image, image_origin: profile.imageOrigin, network: profile.network,
    thinking_effort: profile.thinkingEffort, context: profile.contextTokens, max_turns: profile.maxTurns,
    updated_at: profile.updatedAt, api_key_configured: Boolean(profile.secretRef),
  }));
  await initial.shutdown();
  // Stage a crash before the archive worker could dispatch, with the bridge's buyer profile snapshot.
  const app = createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_DB_PATH: database, MAO_SQLITE_DSN: "sqlite://" + database },
    dispatchers: {}, archiveHarnessProfiles: async () => profiles, archiveHarnessSecretRef: async () => undefined });
  try {
    const { store, accept, bindings, members } = await legacyBundleFixture(app);
    expect((await accept()).status).toBe(202);
    const ids = await store.listRecoverableBusinessRunIds();
    expect(ids).toHaveLength(2);
    const first = await store.findPackageAcceptanceRun(members[0].id);
    const claim = await store.claimUnitRun(first!.id, members[0].name, "lost-worker");
    await store.saveUnitOfficialSession(claim!.id, "lost-worker", "fixture-session");
    await store.db.query("UPDATE unit_runs SET updated_at=? WHERE id=?").run("2000-01-01T00:00:00.000Z", claim!.id);
    const ordinary = await ordinaryQueuedRun(store);
    await app.shutdown();
    const launches: string[][] = [];
    const sync = createApp({ storageRoot: root, dbPath: database, legacyPath: database,
      vault: new VaultStore(join(root, "vault.json"), join(root, "vault.key")),
      operator: { spawn: async argv => {
        launches.push([...argv]);
        return { stdout: new Blob([JSON.stringify({ type: "result", result: "done" }) + "\n"]).stream(), exited: Promise.resolve(0), kill() {} };
      } },
    });
    try {
      sync.recoverQueuedWork();
      sync.recoverQueuedWork();
      const runs = await Promise.all(ids.map(id => waitForAcceptanceRun(sync.store, id)));
      expect(runs.map(run => run.status)).toEqual(["completed", "completed"]);
      expect(launches).toHaveLength(2);
      expect(launches.filter(argv => argv.includes("fixture-session"))).toHaveLength(1);
      expect(sync.store.getBusinessRun(ordinary.id)?.status).toBe("queued");
      const check = await sync.fetch(new Request(bundleEndpoint + "/accept", {
        method: "POST", body: JSON.stringify({ members: bindings.members }),
      }));
      expect(await check.json()).toMatchObject({ state: "accepted" });
    } finally { await sync.shutdown(); }
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("default Web archive bridge retains bundle rollback and blocks delayed synchronous claims", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-archive-bridge-"));
  const initial = factory(root);
  await initial.shutdown();
  const database = join(root, "factory.db");
  const app = createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_DB_PATH: database, MAO_SQLITE_DSN: "sqlite://" + database }, dispatchers: {} });
  try {
    const { members, store, accept } = await legacyBundleFixture(app);
    expect((await accept()).status).toBe(202);
    const runs = await Promise.all(members.map(async member => (await store.listBusinessRuns(member.id))[0]));
    await app.shutdown();
    const sync = factory(root);
    try {
      const projection = await sync.fetch(new Request("http://localhost/api/web/graph?scope=workarea&workarea=" + members[0].id));
      expect(await projection.json()).toMatchObject({ metadata: { bundleInstallationId: "installation", portability: { state: "needs_acceptance" } } });
      const run = await sync.fetch(new Request("http://localhost/api/v1/business-systems/" + members[0].id + "/runs", { method: "POST", body: "{}" }));
      expect(run.status).toBe(409);
      expect(await run.json()).toMatchObject({ code: "BUSINESS_ACCEPTANCE_REQUIRED" });
      expect(() => sync.store.createBusinessRun(members[0].id)).toThrow("BUSINESS_ACCEPTANCE_REQUIRED");
      expect(await (await sync.fetch(new Request(bundleEndpoint + "/rollback", { method: "POST" }))).json()).toMatchObject({ state: "rolled_back" });
      for (const [index, run] of runs.entries()) {
        expect(sync.store.getBusinessRun(run.id)?.status).toBe("cancelled");
        expect(sync.store.claimUnitRun(run.id, members[index].name, "late-claim")).toBeUndefined();
      }
    } finally { await sync.shutdown(); }
    const reopened = factory(root);
    try {
      expect(await (await reopened.fetch(new Request(bundleEndpoint))).json()).toMatchObject({ state: "rolled_back", rollbackAvailable: false });
    } finally { await reopened.shutdown(); }
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

