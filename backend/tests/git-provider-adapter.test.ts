import { expect, test } from "bun:test";
import { createGitProviderAdapter } from "../src/git-provider-adapter";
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
      if (init?.method === "GET") return new Response(JSON.stringify({ full_name: "acme/video" }), { status: 200 });
      return new Response(JSON.stringify({ id: 42, full_name: "acme/new-video", clone_url: "https://github.com/acme/new-video.git", private: true, default_branch: "main" }), { status: 201, headers: { "x-github-request-id": "gh-receipt-1" } });
    },
  });
  expect(await adapter.verifyRepository(repository)).toEqual({ verified: true });
  const result = await adapter.createRemote(repository, { provider: "github", host: "github.com", owner: "acme", name: "new-video", private: true }, "request-1");
  expect(result).toMatchObject({ remoteId: "42", remoteUrl: "https://github.com/acme/new-video.git", private: true, providerReceiptId: "gh-receipt-1" });
  expect(calls[1]?.init?.headers).toMatchObject({ "idempotency-key": "request-1" });
});

test("Git provider adapter fails closed when provider returns a different namespace", async () => {
  const adapter = createGitProviderAdapter({
    readCredential: async () => "token",
    fetch: async () => new Response(JSON.stringify({ full_name: "other/video" }), { status: 200 }),
  });
  expect(await adapter.verifyRepository(repository)).toEqual({ verified: false, reason: "PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH" });
});
