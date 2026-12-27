import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createGitGateway } from "../src/git-gateway";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import type { GitAuthMaterial } from "../src/git-credentials";
import { randomUuid } from "../src/legacy/foundation";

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
