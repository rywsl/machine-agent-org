import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createGitGateway } from "../src/git-gateway";
import { CommandLedger } from "../src/management-command";
import { ResourceManager } from "../src/management-resources";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { LocalBlobProvider, type SecretProvider } from "../src/providers";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mao-git-identities-"));
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const blob = new LocalBlobProvider(join(root, "cas"));
  const values = new Map<string, string>();
  const secret: SecretProvider = {
    kind: "local", status: () => ({ kind: "local", mode: "local", available: true }),
    put: async (key, value) => { values.set(key, value); }, delete: async key => values.delete(key),
    has: async key => values.has(key), get: async key => values.get(key),
  };
  const ledger = new CommandLedger(db);
  const resources = new ResourceManager(ledger, blob);
  const gateway = await createGitGateway(db, blob, secret, root, ledger, resources);
  const close = async () => { await db.close(); await rm(root, { recursive: true, force: true, maxRetries: 4 }); };
  return { gateway, close };
}

async function post(gateway: Awaited<ReturnType<typeof fixture>>["gateway"], action: string, input: Record<string, unknown>) {
  const response = await gateway.handle(new Request("http://localhost/api/v1/git/" + action, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  }), true);
  return { status: response!.status, body: await response!.json() as Record<string, any> };
}

test("Git identities are stored independently from repositories and cache successful remotes", async () => {
  const f = await fixture();
  try {
    const first = await post(f.gateway, "identities", { requestId: "identity-1", provider: "github", account: "alice", token: "ghp-alice", label: "Alice" });
    const second = await post(f.gateway, "identities", { requestId: "identity-2", provider: "github", account: "bob", token: "ghp-bob", label: "Bob" });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const identities = await f.gateway.handle(new Request("http://localhost/api/v1/git/identities"), true);
    const listing = await identities!.json() as { identities: Array<Record<string, unknown>> };
    expect(listing.identities.map(item => item.account)).toEqual(["alice", "bob"]);
    expect(JSON.stringify(listing)).not.toContain("ghp-");

    const firstId = String(first.body.result.identityId);
    const secondId = String(second.body.result.identityId);
    expect((await f.gateway.sourceCredentials("https://github.com/acme/project.git")).map(item => item.identityId)).toEqual([firstId, secondId]);
    await f.gateway.recordSourceCredential("https://github.com/acme/project.git", secondId);
    expect((await f.gateway.identities.credentials("https://github.com/acme/other.git"))[0])
      .toMatchObject({ kind: "http-basic", origin: "https://github.com", identityId: secondId });
    expect(await f.gateway.identities.credentials("https://github.com:9443/acme/other.git")).toEqual([]);
    await f.gateway.recordSourceCredential("https://github.com/acme/other.git", firstId);
    expect((await f.gateway.identities.credentials("https://github.com/acme/third.git"))[0])
      .toMatchObject({ identityId: firstId });
    expect((await f.gateway.sourceCredentials("https://github.com/acme/project.git")).map(item => item.identityId)).toEqual([secondId, firstId]);
    expect((await f.gateway.sourceCredentials("https://github.com/acme/project.git", firstId)).map(item => item.identityId)).toEqual([firstId]);

    const revoked = await post(f.gateway, "identity-revoke", { requestId: "identity-revoke", identityId: secondId });
    expect(revoked.status).toBe(200);
    expect(await f.gateway.identities.credentials("https://github.com/acme/project.git", secondId)).toEqual([]);
    expect((await f.gateway.sourceCredentials("https://github.com/acme/project.git")).map(item => item.identityId)).toEqual([firstId]);
  } finally { await f.close(); }
});

test("Git identity validation rejects unsupported providers and hosts", async () => {
  const f = await fixture();
  try {
    expect((await post(f.gateway, "identities", { requestId: "bad-provider", provider: "bitbucket", account: "a", token: "t" })).body.code).toBe("GIT_IDENTITY_INVALID");
    expect((await post(f.gateway, "identities", { requestId: "bad-host", provider: "github", host: "gitlab.com", account: "a", token: "t" })).body.code).toBe("GIT_IDENTITY_INVALID");
  } finally { await f.close(); }
});

test("GitLab identities accept a self-hosted host and an empty account", async () => {
  const f = await fixture();
  try {
    const created = await post(f.gateway, "identities", { requestId: "gitlab-self-hosted", provider: "gitlab", host: "gitlab.corp.example", account: "", token: "glpat-test" });
    expect(created.status).toBe(200);
    const [attempt] = await f.gateway.sourceCredentials("https://gitlab.corp.example/team/project.git");
    expect(attempt.identityId).toBe(created.body.result.identityId);
    expect(attempt.headers.authorization).toBe("Basic b2F1dGgyOmdscGF0LXRlc3Q=");
  } finally { await f.close(); }
});

test("structured Git auth materials expose HTTP credentials without environment variables", async () => {
  const f = await fixture();
  try {
    const created = await post(f.gateway, "identities", { requestId: "structured-auth", provider: "gitlab", host: "gitlab.corp.example", account: "", token: "glpat-structured" });
    const materials = await f.gateway.identities.authMaterials("https://gitlab.corp.example/team/project.git");
    expect(materials).toHaveLength(1);
    expect(materials[0]).toMatchObject({ kind: "http-basic", identityId: created.body.result.identityId,
      credential: { kind: "basic", username: "oauth2", secret: "glpat-structured" } });
    expect(JSON.stringify(materials)).not.toContain("GIT_CONFIG");
    expect(JSON.stringify(materials)).not.toContain("GIT_SSH_COMMAND");
  } finally { await f.close(); }
});
