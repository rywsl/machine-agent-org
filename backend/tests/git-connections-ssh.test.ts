import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createGitGateway, loadRepository } from "../src/git-gateway";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { GitProjection } from "../src/git-projection";
import type { GitAuthMaterial } from "../src/git-credentials";
import { randomUuid } from "../src/legacy/foundation";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";

const fixtureSshAuth = (): GitAuthMaterial => ({
  kind: "ssh-key",
  identityId: "fixture",
  signer: {
    keyId: "fixture",
    publicKeyBlob: new Uint8Array([0, 0, 0, 11, ...Buffer.from("ssh-ed25519")]),
    algorithmNames: ["ssh-ed25519"] as const,
    sign: async () => new Uint8Array(),
    close: async () => undefined,
  },
  hostKeyPolicy: { allowed: async () => true },
});

test("createApp keeps direct SSH fail-closed when no resolver is configured", async () => {
  const app = createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false });
  try {
    const { git } = await app.management.start();
    const gateway = await git();
    const send = async (operation: string, data: Record<string, unknown> = {}) => {
      const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + operation, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoId: "orders", requestId: randomUuid(), ...data }),
      }), true);
      return { status: response!.status, body: await response!.json() as Record<string, unknown> };
    };
    expect((await send("repositories")).status).toBe(200);
    expect((await send("connect", { login: "deploy-key", account: "git", url: "ssh://git@example.invalid/team/orders.git" })).status).toBe(200);
    const result = await send("fetch");
    expect(result.body.code).toBe("GIT_TRANSPORT_UNSUPPORTED");
  } finally {
    await app.shutdown();
  }
});

test("createApp passes explicit GitConnectionsOptions to the direct SSH gateway", async () => {
  let calls = 0;
  const app = createApp({
    dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false,
    gitConnectionsOptions: {
      sshAuthResolver: async () => [fixtureSshAuth()],
      sshTransport: {
        fetch: async () => {
          calls += 1;
          return { revision: "", digest: "", checkout: "", protocol: 0 };
        },
        observe: async () => null,
        push: async () => ({ remoteOid: "", ref: "", status: "ok" as const }),
      },
    },
  });
  try {
    const { git } = await app.management.start();
    const gateway = await git();
    const send = async (operation: string, data: Record<string, unknown> = {}) => {
      const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + operation, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoId: "orders", requestId: randomUuid(), ...data }),
      }), true);
      return { status: response!.status, body: await response!.json() as Record<string, unknown> };
    };
    expect((await send("repositories")).status).toBe(200);
    expect((await send("connect", { login: "deploy-key", account: "git", url: "ssh://git@example.invalid/team/orders.git" })).status).toBe(200);
    const result = await send("fetch");
    expect(result.body.code).toBe("GIT_TRANSPORT_UNSUPPORTED");
    expect(calls).toBe(1);
  } finally {
    await app.shutdown();
  }
});

test("createAsyncApp passes explicit GitConnectionsOptions to the direct SSH gateway", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-async-git-ssh-wiring-"));
  let calls = 0;
  const app = createAsyncApp({
    root,
    env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" },
    gitConnectionsOptions: {
      sshAuthResolver: async () => [fixtureSshAuth()],
      sshTransport: {
        fetch: async () => {
          calls += 1;
          return { revision: "", digest: "", checkout: "", protocol: 0 };
        },
        observe: async () => null,
        push: async () => ({ remoteOid: "", ref: "", status: "ok" as const }),
      },
    },
  });
  try {
    const { git } = await app.management.start();
    const gateway = await git();
    const send = async (operation: string, data: Record<string, unknown> = {}) => {
      const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + operation, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoId: "orders", requestId: randomUuid(), ...data }),
      }), true);
      return { status: response!.status, body: await response!.json() as Record<string, unknown> };
    };
    expect((await send("repositories")).status).toBe(200);
    expect((await send("connect", { login: "deploy-key", account: "git", url: "ssh://git@example.invalid/team/orders.git" })).status).toBe(200);
    const result = await send("fetch");
    expect(result.body.code).toBe("GIT_TRANSPORT_UNSUPPORTED");
    expect(calls).toBe(1);
  } finally {
    await app.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("GitConnections dispatches direct deploy-key SSH fetch through the TypeScript transport", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-ssh-connection-"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const blob = new LocalBlobProvider(join(root, "cas"));
  const vault = new Map<string, string>();
  const secret: SecretProvider = { kind: "local", status: () => ({ kind: "local", mode: "local", available: true }),
    put: async (key, value) => { vault.set(key, value); }, delete: async key => vault.delete(key), has: async key => vault.has(key), get: async key => vault.get(key) };
  const ledger = new CommandLedger(db);
  const resources = new ResourceManager(ledger, blob);
  let calls = 0;
  const signer = { keyId: "fixture", publicKeyBlob: new Uint8Array([0, 0, 0, 11, ...Buffer.from("ssh-ed25519")]), algorithmNames: ["ssh-ed25519"] as const,
    sign: async () => new Uint8Array(), close: async () => undefined };
  const auth: GitAuthMaterial = { kind: "ssh-key", identityId: "fixture", signer, hostKeyPolicy: { allowed: async () => true } };
  const gateway = await createGitGateway(db, blob, secret, root, ledger, resources, undefined, undefined, {
    sshAuthResolver: async () => [auth],
    sshTransport: {
      fetch: async () => { calls += 1; return { revision: "", digest: "", checkout: "", protocol: 0 }; },
      observe: async () => null,
      push: async () => ({ remoteOid: "", ref: "", status: "ok" as const }),
    },
  });
  const send = async (operation: string, data: Record<string, unknown> = {}) => {
    const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + operation, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ repoId: "orders", requestId: randomUuid(), ...data }) }), true);
    return { status: response!.status, body: await response!.json() as Record<string, unknown> };
  };
  try {
    expect((await send("repositories")).status).toBe(200);
    expect((await send("connect", { login: "deploy-key", account: "git", url: "ssh://git@example.invalid/team/orders.git" })).status).toBe(200);
    const result = await send("fetch");
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("GIT_TRANSPORT_UNSUPPORTED");
    expect(calls).toBe(1);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("GitConnections direct deploy-key push uses remote URL destination and reconcile semantics", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-git-ssh-push-"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const blob = new LocalBlobProvider(join(root, "cas"));
  const vault = new Map<string, string>();
  const secret: SecretProvider = { kind: "local", status: () => ({ kind: "local", mode: "local", available: true }),
    put: async (key, value) => { vault.set(key, value); }, delete: async key => vault.delete(key), has: async key => vault.has(key), get: async key => vault.get(key) };
  const ledger = new CommandLedger(db);
  const resources = new ResourceManager(ledger, blob);
  const signer = { keyId: "fixture", publicKeyBlob: new Uint8Array([0, 0, 0, 11, ...Buffer.from("ssh-ed25519")]), algorithmNames: ["ssh-ed25519"] as const,
    sign: async () => new Uint8Array(), close: async () => undefined };
  const auth: GitAuthMaterial = { kind: "ssh-key", identityId: "fixture", signer, hostKeyPolicy: { allowed: async () => true } };
  let remoteOid: string | null = null;
  let pushCalls = 0;
  const gateway = await createGitGateway(db, blob, secret, root, ledger, resources, undefined, undefined, {
    sshAuthResolver: async () => [auth],
    sshTransport: {
      fetch: async () => ({ revision: "", digest: "", checkout: "", protocol: 0 }),
      observe: async () => remoteOid,
      push: async (_remote, _signer, _policy, _repository, ref, commit) => { pushCalls += 1; remoteOid = commit; return { remoteOid: commit, ref, status: "ok" as const }; },
    },
  });
  const send = async (operation: string, data: Record<string, unknown> = {}) => {
    const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + operation, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ repoId: "orders", requestId: randomUuid(), ...data }) }), true);
    return { status: response!.status, body: await response!.json() as Record<string, any> };
  };
  try {
    expect((await send("repositories")).status).toBe(200);
    const initial = await send("connect", { login: "deploy-key", account: "git", url: "ssh://git@example.invalid/team/orders.git", write: true });
    expect(initial.status).toBe(200);
    const repo = await loadRepository(db, "orders");
    let commit = "";
    await GitProjection.with(blob, repo, async git => {
      commit = await git.exportRevision(new Map([["README", Buffer.from("fixture")]]), "fixture", [], new Map());
      await git.repository.refs.update("refs/heads/main", commit, null);
      await gateway.publish(repo, await git.snapshot("push"), "git.receive", randomUuid(), "administrator", async () => undefined);
    });
    const result = await send("push", { branch: "main", oid: commit, expectedRemoteOid: null });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "confirmed", oid: commit });
    expect(pushCalls).toBe(1);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
