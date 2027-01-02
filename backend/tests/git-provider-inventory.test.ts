import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { handleProfessorDevelopmentHttp, type GitRepositoryHttpOptions } from "../src/professor-development-http";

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
  const secrets = new Map<string, string>();
  const options = {
    gitCredentialVault: {
      put: async (id: string, value: string) => { secrets.set(id, value); },
      get: async (id: string) => secrets.get(id),
      delete: async (id: string) => { secrets.delete(id); },
    },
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

// Keep production provider URLs in the adapter. Redirect only the transport to
// a loopback protocol peer so no vendor credentials or internet are required.
for (const prefix of ["/api/v1", "/api/async"] as const) {
  for (const provider of ["github", "gitlab"] as const) {
    test(`${prefix} ${provider} PKCE survives restart and reconciles a private remote without repeating the create`, { timeout: 90_000 }, async () => {
      const root = mkdtempSync(join(tmpdir(), "mao-provider-protocol-"));
      const github = provider === "github";
      const host = github ? "github.com" : "gitlab.example";
      const authorizationUrl = "https://" + host + (github ? "/login/oauth/authorize" : "/oauth/authorize");
      const tokenUrl = "https://" + host + (github ? "/login/oauth/access_token" : "/oauth/token");
      const api = github ? "https://api.github.com" : "https://gitlab.example/api/v4";
      const redirectUri = "http://localhost" + prefix + "/git/oauth/callback";
      const remoteUrl = "https://" + host + "/acme/video.git";
      const remote = github
        ? { id: 15, full_name: "acme/video", clone_url: remoteUrl, private: true }
        : { id: 15, path_with_namespace: "acme/video", http_url_to_repo: remoteUrl, visibility: "private" };
      const calls: Request[] = [];
      let exchangeDenied = false;
      let remoteExists = false;
      const createUrl = api + (github ? "/orgs/acme/repos" : "/projects");
      const peer = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(request) {
          const target = new URL(request.url);
          const req = new Request(request.headers.get("x-test-origin")! + target.pathname + target.search, {
            method: request.method, headers: request.headers,
            body: request.method === "POST" ? await request.text() : undefined,
          });
          calls.push(req);
          if (req.url === tokenUrl) return Response.json(exchangeDenied
            ? { error: "invalid_grant", error_description: "do-not-record-this" }
            : { access_token: "opaque-test-access", token_type: "bearer" });
          if (req.url === api + "/user") return Response.json(github ? { login: "alice" } : { username: "alice" });
          if (req.url === api + "/namespaces?search=acme") return Response.json([{ id: 123, full_path: "acme" }]);
          if (req.url === createUrl && req.method === "POST") {
            if (remoteExists) return Response.json({ error: "duplicate" }, { status: 409 });
            remoteExists = true;
            return Response.json(remote, { status: 201 });
          }
          if (remoteExists && req.url === api + (github ? "/repos/acme/video" : "/projects/acme%2Fvideo")) {
            return Response.json(remote, { headers: { "x-request-id": "found-15" } });
          }
          return Response.json({ error: "unexpected request" }, { status: 404 });
        },
      });
      const gitRepositories: GitRepositoryHttpOptions = {
        oauth: { [provider]: { clientId: "test-client", authorizationUrl, clientSecretRef: "vault://git/client" }, redirectUri },
        foremanGrant: async () => ({ id: "grant", projectId: "proj", provider, host, owner: "acme", repository: "video", actions: ["create"], revision: "1", grantedBy: "foreman" }),
        providerFetch: async (url, init) => {
          const original = new URL(String(url));
          expect(init?.redirect).toBe("error");
          const headers = new Headers(init?.headers);
          headers.set("x-test-origin", original.origin);
          const response = await fetch(new URL(original.pathname + original.search, peer.url), { ...init, headers });
          if (original.href === createUrl && response.status === 201) {
            await response.arrayBuffer();
            throw new Error("lost response with opaque-test-access");
          }
          return response;
        },
      };
      const open = () => prefix === "/api/v1"
        ? createApp({ storageRoot: root, dbPath: join(root, "db.sqlite"), legacyPath: ":memory:", dispatchWork: false, gitRepositories })
        : createAsyncApp({ root, env: { FACTORY_ROOT: root, MAO_STORAGE_MODE: "local", MAO_SQLITE_DSN: "sqlite://" + join(root, "db.sqlite") }, gitRepositories });
      let app = open();
      const reopen = async () => { await app.shutdown(); app = open(); };
      const path = "/development/repositories/repo";
      const post = async (suffix: string, payload: Record<string, unknown> = {}) => app.fetch(new Request("http://localhost" + prefix + suffix, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
      }));
      const begin = async () => {
        const response = await post(path + "/oauth/start", { returnTo: "/development/proj" });
        expect(response.status).toBe(201);
        expect(response.headers.get("set-cookie")).toContain("Path=" + prefix + "/git/oauth/");
        const { authorizationUrl: url, flowId } = await response.json() as { authorizationUrl: string; flowId: string };
        const auth = new URL(url);
        expect(auth.origin + auth.pathname).toBe(authorizationUrl);
        expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
        expect(auth.searchParams.get("redirect_uri")).toBe(redirectUri);
        expect(auth.searchParams.get("scope")?.split(" ")).toContain(github ? "repo" : "api");
        const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
        const callback = new URL(redirectUri);
        callback.searchParams.set("state", auth.searchParams.get("state")!);
        callback.searchParams.set("code", "one-time-code");
        const invoke = (accept = "application/json") => app.fetch(new Request(callback, { headers: { cookie: "other=1; " + cookie, accept } }));
        return { auth, flowId, invoke, callback, cookie };
      };
      try {
        const create = await post("/development/projects/proj/repositories", {
          id: "repo", provider, host, owner: "acme", name: "video", remoteUrl, purpose: "main", writeAllowed: true,
          identityId: "vault://forged", verificationStatus: "verified",
        });
        expect(create.status).toBe(201);
        const binding = (await create.json() as any).payload;
        expect(binding).toMatchObject({ verificationStatus: "unverified", private: true });
        expect(binding.identityId).toBeUndefined();
        expect((await post("/projects/proj/repositories", {
          id: "repo-other", provider, host, owner: "acme", name: "other", remoteUrl: "https://" + host + "/acme/other.git", purpose: "main",
        })).status).toBe(400);
        expect((await post(path + "/oauth/start", { returnTo: "/\\other.example" })).status).toBe(400);
        await app.storage.secret.put("vault://git/client", "opaque-client-secret");
        const first = await begin();
        await reopen();
        const callback = await first.invoke("text/html");
        expect(callback.status).toBe(303);
        expect(callback.headers.get("location")).toBe("/development/proj");
        expect(calls[0]!.url).toBe(tokenUrl);
        expect(calls[0]!.method).toBe("POST");
        expect(calls[0]!.headers.get("content-type")).toContain("application/x-www-form-urlencoded");
        const form = new URLSearchParams(await calls[0]!.text());
        expect(form.get("client_id")).toBe("test-client");
        expect(form.get("client_secret")).toBe("opaque-client-secret");
        expect(form.get("code")).toBe("one-time-code");
        expect(form.get("redirect_uri")).toBe(redirectUri);
        const verifier = form.get("code_verifier")!;
        expect(createHash("sha256").update(verifier).digest("base64url")).toBe(first.auth.searchParams.get("code_challenge"));
        expect(await app.storage.secret.get("vault://git/oauth/" + first.flowId + "/pkce")).toBeUndefined();
        expect(await app.storage.secret.get("vault://git/oauth/" + first.flowId)).toBe("opaque-test-access");
        await reopen();
        const replay = await first.invoke();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ repositoryId: "repo", receiptId: "git-oauth:" + first.flowId });
        expect(calls.filter(r => r.url === tokenUrl)).toHaveLength(1);
        const requestId = "create-test";
        const createRemote = () => post(path + "/create-remote", { name: "video", requestId });
        expect((await post(path + "/create-remote", { name: "other", requestId })).status).toBe(403);
        const pair = await Promise.all([createRemote(), createRemote()]);
        expect(pair.map(result => result.status)).toEqual([202, 202]);
        const posts = calls.filter(r => r.method === "POST" && r.url !== tokenUrl);
        expect(posts).toHaveLength(1);
        expect(remoteExists).toBe(true);
        expect(posts[0]!.url).toBe(api + (github ? "/orgs/acme/repos" : "/projects"));
        expect(posts[0]!.headers.get("authorization")).toBe("Bearer opaque-test-access");
        expect(posts[0]!.headers.has("private-token")).toBe(false);
        expect(posts[0]!.headers.get("idempotency-key")).toBe(requestId);
        expect(await posts[0]!.json()).toMatchObject(github ? { name: "video", private: true } : { name: "video", visibility: "private", namespace_id: 123 });
        await reopen();
        const retry = await createRemote();
        expect(await retry.json()).toMatchObject({ status: "unknown", needsReconcile: true });
        expect((await post(path + "/create-remote", { name: "video", requestId: "duplicate" })).status).toBe(409);
        expect((await post(path + "/create-remote", { name: "video", private: false, requestId })).status).toBe(409);
        const bindings = async () => await (await app.fetch(new Request("http://localhost" + prefix + "/development/projects/proj/repositories"))).json() as any[];
        expect((await bindings())[0].payload).toMatchObject({ needsReconcile: true, requestId });
        const settle = await post(path + "/create-remote/reconcile", { requestId });
        expect(settle.status).toBe(200);
        expect(await settle.json()).toMatchObject({ status: "succeeded", reconciled: true, providerReceiptId: "found-15", private: true });
        expect((await bindings())[0].payload.needsReconcile).toBeUndefined();
        expect((await createRemote()).status).toBe(200);
        expect(calls.filter(r => r.method === "POST" && r.url !== tokenUrl)).toHaveLength(1);
        const token = await post(path + "/token", { token: "opaque-pat", account: github ? "alice" : "" });
        expect(token.status).toBe(202);
        const tokenBinding = await token.json() as any;
        expect(await app.storage.secret.get(tokenBinding.identityId)).toBe("opaque-pat");
        expect((await post(path + "/verify")).status).toBe(200);
        expect(calls.at(-1)!.headers.get(github ? "authorization" : "private-token")).toBe(github ? "Bearer opaque-pat" : "opaque-pat");
        exchangeDenied = true;
        const denied = await begin();
        expect((await denied.invoke()).status).toBe(400);
        await reopen();
        expect((await denied.invoke()).status).toBe(400);
        expect(calls.filter(r => r.url === tokenUrl)).toHaveLength(2);
        expect(await app.storage.secret.get("vault://git/oauth/" + denied.flowId + "/pkce")).toBeUndefined();
        const forged = await begin();
        forged.callback.searchParams.set("cookie", forged.cookie.split("=")[1]!);
        expect((await app.fetch(new Request(forged.callback))).status).toBe(400);
        expect(calls.filter(r => r.url === tokenUrl)).toHaveLength(2);
        const repository = (await app.store).professorDevelopment;
        expect((await repository.get("project_repository_auth", "repo"))?.payload).toMatchObject({ vaultRef: tokenBinding.identityId, verificationStatus: "verified" });
        const records = JSON.stringify(await Promise.all(["project_repositories", "project_repository_auth", "git_provider_sessions", "mao_action_receipts"].map(t => repository.list(t))));
        for (const secret of ["opaque-client-secret", "one-time-code", "opaque-test-access", "opaque-pat", "do-not-record-this", verifier]) expect(records).not.toContain(secret);
      } finally {
        peer.stop(true);
        await app.shutdown();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
