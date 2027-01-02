import { expect, test } from "bun:test";
import { createGitProviderAdapter, GitProviderTransportError } from "../src/git-provider-adapter";
import type { ProjectRepository } from "../src/project-repositories";

const repository: ProjectRepository = {
  id: "repo-1", projectId: "project-1", provider: "github", host: "github.com", owner: "acme", name: "video", remoteUrl: "https://github.com/acme/video.git", purpose: "main", defaultBranch: "main", private: true, identityId: "vault://git/repo-1", writeAllowed: true, verificationStatus: "verified",
};

test("Git provider adapter verifies scope and creates a private GitHub remote with idempotency", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const adapter = createGitProviderAdapter({
    readCredential: async identityId => identityId === repository.identityId ? "token" : undefined,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/user")) return new Response(JSON.stringify({ login: "acme" }), { status: 200 });
      if (init?.method === "GET") return new Response(JSON.stringify({ full_name: "acme/video" }), { status: 200 });
      return new Response(JSON.stringify({ id: 42, full_name: "acme/new-video", clone_url: "https://github.com/acme/new-video.git", private: true, default_branch: "main" }), { status: 201, headers: { "x-github-request-id": "gh-receipt-1" } });
    },
  });
  expect(await adapter.verifyRepository(repository)).toEqual({ verified: true });
  const result = await adapter.createRemote(repository, { provider: "github", host: "github.com", owner: "acme", name: "new-video", private: true }, "request-1");
  expect(result).toMatchObject({ remoteId: "42", remoteUrl: "https://github.com/acme/new-video.git", private: true, providerReceiptId: "gh-receipt-1" });
  const createCall = calls.find(call => call.init?.method === "POST");
  expect(createCall?.init?.headers).toMatchObject({ "idempotency-key": "request-1" });
});

test("GitHub organization creation uses the organization endpoint after resolving the account", async () => {
  const calls: string[] = [];
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      if (String(url).endsWith("/user")) return Response.json({ login: "alice" });
      return new Response(JSON.stringify({ id: 43, full_name: "acme/org-video", clone_url: "https://github.com/acme/org-video.git", private: true }), { status: 201 });
    },
  });
  await adapter.createRemote(repository, { provider: "github", host: "github.com", owner: "acme", name: "org-video", private: true }, "request-org");
  expect(calls[0]).toBe("GET https://api.github.com/user");
  expect(calls[1]).toBe("POST https://api.github.com/orgs/acme/repos");
});

test("Git provider adapter fails closed when provider returns a different namespace", async () => {
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async () => new Response(JSON.stringify({ full_name: "other/video" }), { status: 200 }),
  });
  expect(await adapter.verifyRepository(repository)).toEqual({ verified: false, reason: "PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH" });
});

test("Git provider refuses an empty identity, redirected credential or unexpected clone URL", async () => {
  let reply = {};
  const adapter = createGitProviderAdapter({
    readCredential: async () => "opaque",
    fetch: async (_url, init) => {
      expect(init?.redirect).toBe("error");
      return Response.json(reply);
    },
  });
  expect(await adapter.verifyRepository(repository)).toMatchObject({ verified: false });
  reply = { full_name: "acme/video", private: true, clone_url: "https://other.example/acme/video.git" };
  await expect(adapter.reconcileCreateRemote(repository, repository, "request")).rejects.toThrow("PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH");
});

test("Git provider POST with a truncated response or upstream error has unknown effect", async () => {
  for (const status of [201, 503]) {
    const adapter = createGitProviderAdapter({
      readCredential: async () => "opaque",
      fetch: async (_url, init) => init?.method === "POST"
        ? new Response("not-json", { status })
        : Response.json({ login: "acme" }),
    });
    await expect(adapter.createRemote(repository, repository, "request")).rejects.toBeInstanceOf(GitProviderTransportError);
  }
});

test("Git provider adapter reconciles a lost create response with a read and never posts again", async () => {
  const calls: string[] = [];
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(JSON.stringify({ id: 77, full_name: "acme/lost-video", clone_url: "https://github.com/acme/lost-video.git", private: true, default_branch: "main" }), { status: 200, headers: { "x-github-request-id": "gh-reconcile-1" } });
    },
  });
  const result = await adapter.reconcileCreateRemote(repository, { provider: "github", host: "github.com", owner: "acme", name: "lost-video", private: true }, "request-lost");
  expect(result).toMatchObject({ remoteId: "77", providerReceiptId: "gh-reconcile-1", private: true });
  expect(calls).toEqual(["GET https://api.github.com/repos/acme/lost-video"]);
});

test("Git provider adapter classifies transport loss as uncertain for durable reconcile", async () => {
  const adapter = createGitProviderAdapter({ readCredential: async () => "token", fetch: async () => { throw new Error("socket reset"); } });
  await expect(adapter.createRemote(repository, { provider: "github", host: "github.com", owner: "acme", name: "lost-video", private: true }, "request-lost")).rejects.toBeInstanceOf(GitProviderTransportError);
});

test("Git provider adapter rejects a private create when the provider reports public", async () => {
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async (url, init) => {
      if (String(url).endsWith("/user")) return Response.json({ login: "acme" });
      if (init?.method === "POST") return Response.json({ id: 88, full_name: "acme/public-by-mistake", clone_url: "https://github.com/acme/public-by-mistake.git", private: false }, { status: 201 });
      return Response.json({ full_name: "acme/video" });
    },
  });
  await expect(adapter.createRemote(repository, { provider: "github", host: "github.com", owner: "acme", name: "public-by-mistake", private: true }, "request-private-mismatch"))
    .rejects.toThrow("GIT_PROVIDER_PRIVACY_MISMATCH");
});

test("Git provider adapter rejects reconciliation without an authoritative privacy state", async () => {
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async () => Response.json({ id: 89, full_name: "acme/unknown-privacy", clone_url: "https://github.com/acme/unknown-privacy.git" }),
  });
  await expect(adapter.reconcileCreateRemote(repository, { provider: "github", host: "github.com", owner: "acme", name: "unknown-privacy", private: true }, "request-privacy-unknown"))
    .rejects.toThrow("GIT_PROVIDER_PRIVACY_UNCONFIRMED");
});

test("GitLab reconciliation encodes the namespace path and preserves private visibility", async () => {
  const gitlab: ProjectRepository = { ...repository, provider: "gitlab", host: "gitlab.example", owner: "group", name: "video" };
  let requested = "";
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async (url) => {
      requested = String(url);
      return new Response(JSON.stringify({ id: 9, path_with_namespace: "group/video", http_url_to_repo: "https://gitlab.example/group/video.git", visibility: "private" }), { status: 200, headers: { "x-request-id": "gl-reconcile-1" } });
    },
  });
  const result = await adapter.reconcileCreateRemote(gitlab, { provider: "gitlab", host: "gitlab.example", owner: "group", name: "video", private: true }, "request-gl");
  expect(requested).toBe("https://gitlab.example/api/v4/projects/group%2Fvideo");
  expect(result).toMatchObject({ remoteId: "9", private: true, providerReceiptId: "gl-reconcile-1" });
});

test("GitLab group creation resolves namespace_id and sends the private-token header", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const gitlab: ProjectRepository = { ...repository, provider: "gitlab", host: "gitlab.example", owner: "group", name: "video" };
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/user")) return Response.json({ username: "alice" });
      if (String(url).includes("/namespaces?")) return Response.json([{ id: 99, full_path: "group" }]);
      return new Response(JSON.stringify({ id: 10, path_with_namespace: "group/new-video", http_url_to_repo: "https://gitlab.example/group/new-video.git", visibility: "private" }), { status: 201, headers: { "x-request-id": "gl-create-1" } });
    },
  });
  const result = await adapter.createRemote(gitlab, { provider: "gitlab", host: "gitlab.example", owner: "group", name: "new-video", private: true }, "request-gl-create");
  expect(result.remoteId).toBe("10");
  expect(calls[2]!.init?.headers).toMatchObject({ "private-token": "token" });
  expect(JSON.parse(String(calls[2]!.init?.body))).toMatchObject({ namespace_id: 99, visibility: "private" });
});

test("Git provider adapter lists accessible repositories with provider-specific search", async () => {
  const calls: string[] = [];
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(JSON.stringify([
        { id: 7, full_name: "acme/frontend", clone_url: "https://github.com/acme/frontend.git", private: true, default_branch: "trunk" },
        { id: 8, full_name: "acme/docs", clone_url: "https://github.com/acme/docs.git", private: false },
      ]), { status: 200 });
    },
  });
  const rows = await adapter.listRepositories(repository, "front");
  expect(rows).toEqual([
    { remoteId: "7", owner: "acme", name: "frontend", remoteUrl: "https://github.com/acme/frontend.git", private: true, defaultBranch: "trunk", provider: "github" },
  ]);
  expect(calls[0]).toContain("/user/repos?per_page=100&visibility=all&affiliation=owner,collaborator,organization_member");
  expect(calls[0]).not.toContain("q=front");
});
