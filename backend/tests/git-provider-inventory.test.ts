import { expect, test } from "bun:test";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("project repository inventory lists provider repositories with a durable receipt", async () => {
  const rows = new Map<string, any>();
  const store = {
    async get(table: string, id: string) { return rows.get(`${table}:${id}`); },
    async list(table: string) { return [...rows.values()].filter(item => item.table === table); },
    async saveRepository(entity: any) { rows.set(`project_repositories:${entity.id}`, { ...entity, table: "project_repositories" }); },
    async saveActionReceipt(entity: any) { rows.set(`mao_action_receipts:${entity.id}`, { ...entity, table: "mao_action_receipts" }); },
  } as any;
  await store.saveRepository({ id: "repo-1", status: "verified", revision: 1, payload: {
    id: "repo-1", projectId: "project-1", provider: "github", host: "github.com", owner: "acme", name: "seed",
    remoteUrl: "https://github.com/acme/seed.git", purpose: "main", defaultBranch: "main", private: true,
    identityId: "vault://git/identity-1", writeAllowed: true, verificationStatus: "verified",
  } });
  const request = new Request("http://localhost/api/v1/development/repositories/repo-1/provider-repositories?q=front");
  const response = await handleProfessorDevelopmentHttp(request, "/api/v1/development/repositories/repo-1/provider-repositories", { role: "foreman" }, store, respond, "/api/v1", undefined, {
    gitCredentialVault: { put: async () => {}, get: async () => "token" },
    providerFetch: async (url, init) => {
      expect(init?.method).toBe("GET");
      expect(String(url)).toContain("/user/repos?");
      expect(String(url)).not.toContain("q=front");
      return new Response(JSON.stringify([{ id: 7, full_name: "acme/frontend", clone_url: "https://github.com/acme/frontend.git", private: true, default_branch: "trunk" }]), { status: 200 });
    },
  });
  expect(response?.status).toBe(200);
  const body = await response!.json() as { items: Array<{ name: string; private: boolean }>; receiptId: string };
  expect(body.items).toEqual([{ remoteId: "7", owner: "acme", name: "frontend", remoteUrl: "https://github.com/acme/frontend.git", private: true, defaultBranch: "trunk", provider: "github" }]);
  expect(body.receiptId).toContain("git-provider-list:repo-1");
  expect(rows.has(`mao_action_receipts:${body.receiptId}`)).toBe(true);
});

test("project repository inventory rejects invalid or missing credentials without provider access", async () => {
  const store = { async get() { return { id: "repo-1", payload: { projectId: "project-1", provider: "github", host: "github.com", owner: "acme", name: "seed", identityId: "vault://missing" } }; }, async list() { return []; } } as any;
  const response = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/repositories/repo-1/provider-repositories"), "/api/v1/development/repositories/repo-1/provider-repositories", { role: "foreman" }, store, respond, "/api/v1", undefined, { gitCredentialVault: { put: async () => {}, get: async () => undefined } });
  expect(response?.status).toBe(502);
  expect(await response!.json()).toMatchObject({ code: "PROJECT_REPOSITORY_PROVIDER_CREDENTIAL_UNAVAILABLE" });
});

test("OAuth start and callback preserve a validated project return path", async () => {
  const rows = new Map<string, any>();
  const store = {
    async get(table: string, id: string) { return rows.get(`${table}:${id}`); },
    async list(table: string) { return [...rows.values()].filter(item => item.table === table); },
    async saveRepository(entity: any) { rows.set(`project_repositories:${entity.id}`, { ...entity, table: "project_repositories" }); },
    async saveRepositoryAuth(entity: any) { rows.set(`project_repository_auth:${entity.id}`, { ...entity, table: "project_repository_auth" }); },
    async saveGitProviderSession(entity: any) { rows.set(`git_provider_sessions:${entity.id}`, { ...entity, table: "git_provider_sessions" }); },
    async saveActionReceipt(entity: any) { rows.set(`mao_action_receipts:${entity.id}`, { ...entity, table: "mao_action_receipts" }); },
  } as any;
  await store.saveRepository({ id: "repo-oauth", status: "unverified", revision: 1, payload: {
    id: "repo-oauth", projectId: "project-ctx", provider: "github", host: "github.com", owner: "acme", name: "seed",
    remoteUrl: "https://github.com/acme/seed.git", purpose: "main", defaultBranch: "main", private: true, writeAllowed: true,
    verificationStatus: "unverified",
  } });
  const options = {
    oauth: { github: { clientId: "client", authorizationUrl: "https://github.com/login/oauth/authorize" }, redirectUri: "https://mao.example/git/oauth/callback" },
    uuid: () => "flow-context",
    clock: { now: () => new Date("2027-01-01T00:00:00.000Z"), monotonic: () => 0, sleep: async () => {} },
    exchangeOAuthCode: async () => ({ identityId: "vault://git/identity-context", verified: true }),
  } as any;
  const start = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/repositories/repo-oauth/oauth/start", { method: "POST", body: JSON.stringify({ returnTo: "/development/project-ctx?tab=repositories" }) }), "/api/v1/development/repositories/repo-oauth/oauth/start", { role: "foreman" }, store, respond, "/api/v1", undefined, options);
  expect(start?.status).toBe(201);
  const started = await start!.json() as { flowId: string; state: string; returnTo: string };
  expect(started.returnTo).toBe("/development/project-ctx?tab=repositories");
  const cookie = start!.headers.get("set-cookie")!.match(/mao_git_oauth=([^;]+)/)![1]!;
  const callback = new URL(`http://localhost/api/v1/git/oauth/${started.flowId}/callback`);
  callback.searchParams.set("state", started.state);
  callback.searchParams.set("code", "one-time-code");
  const result = await handleProfessorDevelopmentHttp(new Request(callback, { headers: { cookie: `mao_git_oauth=${cookie}` } }), callback.pathname, { role: "foreman" }, store, respond, "/api/v1", undefined, options);
  expect(result?.status).toBe(200);
  expect(await result!.json()).toMatchObject({ repositoryId: "repo-oauth", verified: true, returnTo: "/development/project-ctx?tab=repositories" });
});

test("OAuth start rejects an external return path", async () => {
  const store = { async get() { return { id: "repo-oauth", payload: { projectId: "project-ctx", provider: "github", host: "github.com", owner: "acme", name: "seed", identityId: "vault://git/id" } }; }, async list() { return []; } } as any;
  const result = await handleProfessorDevelopmentHttp(new Request("http://localhost/api/v1/development/repositories/repo-oauth/oauth/start", { method: "POST", body: JSON.stringify({ returnTo: "https://evil.example/" }) }), "/api/v1/development/repositories/repo-oauth/oauth/start", { role: "foreman" }, store, respond, "/api/v1", undefined, { oauth: { github: { clientId: "client", authorizationUrl: "https://github.com/login/oauth/authorize" }, redirectUri: "https://mao.example/git/oauth/callback" } });
  expect(result?.status).toBe(400);
  expect(await result!.json()).toMatchObject({ code: "PROJECT_REPOSITORY_RETURN_TO_INVALID" });
});
