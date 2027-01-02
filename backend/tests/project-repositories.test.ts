import { expect, test } from "bun:test";
import {
  assertExternalGitGrant,
  assertRepositoryAction,
  createGitOAuthPkceStart,
  oauthCallbackExpectation,
  parseGitTokenCredential,
  repositoryCreateRequest,
  repositoryRemote,
  validateGitOAuthCallback,
  validateProjectRepositories,
  validateProjectRepository,
  ProjectRepositoryError,
  type ExternalGitGrant,
  type ProjectRepository,
} from "../src/project-repositories";

const repo = (overrides: Partial<ProjectRepository> = {}): ProjectRepository => ({
  id: "repo-main", projectId: "project-1", provider: "github", host: "github.com", owner: "acme", name: "video",
  remoteUrl: "https://github.com/acme/video.git", purpose: "main", defaultBranch: "main", private: true,
  writeAllowed: true, verificationStatus: "verified", ...overrides,
});

test("project repositories support one main repository and multiple auxiliary repositories", () => {
  const result = validateProjectRepositories([
    repo(),
    repo({ id: "repo-frontend", name: "video-web", remoteUrl: "https://github.com/acme/video-web.git", purpose: "frontend" }),
    repo({ id: "repo-docs", name: "video-docs", remoteUrl: "https://github.com/acme/video-docs.git", purpose: "docs" }),
  ]);
  expect(result).toHaveLength(3);
  expect(() => validateProjectRepositories([repo(), repo({ id: "repo-2", name: "other", remoteUrl: "https://github.com/acme/other.git", purpose: "main" })]))
    .toThrow("PROJECT_REPOSITORY_MULTIPLE_MAIN");
  expect(() => validateProjectRepositories([repo(), repo({ id: "repo-2", remoteUrl: repo().remoteUrl, purpose: "backend" })]))
    .toThrow("PROJECT_REPOSITORY_DUPLICATE_REMOTE");
});

test("repository validation canonicalizes remotes and defaults private", () => {
  expect(repositoryRemote("github", "github.com", "Acme", "Video")).toBe("https://github.com/Acme/Video.git");
  expect(validateProjectRepository({ ...repo(), remoteUrl: "https://github.com/acme/video.git", private: undefined })).toMatchObject({ private: true });
  expect(() => validateProjectRepository({ ...repo(), remoteUrl: "https://github.com/other/video.git" })).toThrow("PROJECT_REPOSITORY_REMOTE_MISMATCH");
});

test("self-hosted GitLab retains its HTTPS port and subgroup scope", () => {
  const group = { provider: "gitlab", host: "gitlab.example:8443", owner: "org/acme", name: "video" };
  const remoteUrl = "https://gitlab.example:8443/org/acme/video.git";
  expect(validateProjectRepository({ ...repo(), ...group, remoteUrl })).toMatchObject({ ...group, remoteUrl });
  expect(repositoryCreateRequest(group)).toMatchObject({ ...group, private: true });
  expect(() => repositoryCreateRequest({ ...group, owner: "org/../acme" })).toThrow("PROJECT_REPOSITORY_OWNER_INVALID");
  expect(() => repositoryCreateRequest({ provider: "github", owner: group.owner, name: group.name })).toThrow("PROJECT_REPOSITORY_OWNER_INVALID");
});

test("GitHub OAuth PKCE state, cookie and expiry are validated", () => {
  let seed = 0;
  const start = createGitOAuthPkceStart({ provider: "github", clientId: "client", authorizationUrl: "https://github.com/login/oauth/authorize",
    redirectUri: "https://mao.example/git/oauth/repo/callback", now: 1000, random: size => Uint8Array.from({ length: size }, () => ++seed & 255) });
  expect(new URL(start.authorizationUrl).searchParams.get("code_challenge")).toBe(start.challenge);
  const expected = oauthCallbackExpectation(start);
  expect(validateGitOAuthCallback({ state: start.state, code: "code-1", cookieValue: start.cookieValue, now: 1001 }, expected)).toEqual({ code: "code-1" });
  expect(() => validateGitOAuthCallback({ state: "wrong", code: "code-1", cookieValue: start.cookieValue, now: 1001 }, expected))
    .toThrow("PROJECT_REPOSITORY_OAUTH_STATE_MISMATCH");
  expect(() => validateGitOAuthCallback({ state: start.state, code: "code-1", cookieValue: start.cookieValue, now: start.expiresAt }, expected))
    .toThrow("PROJECT_REPOSITORY_OAUTH_EXPIRED");
});

test("token compatibility preserves GitLab oauth2 username for empty accounts", () => {
  expect(parseGitTokenCredential({ provider: "gitlab", host: "gitlab.example", account: "", token: "glpat" })).toMatchObject({ username: "oauth2" });
  expect(parseGitTokenCredential({ provider: "github", account: "alice", token: "ghp", host: "github.com" })).toMatchObject({ username: "alice" });
  expect(() => parseGitTokenCredential({ provider: "github", account: "", token: "ghp" })).toThrow("PROJECT_REPOSITORY_ACCOUNT_REQUIRED");
});

test("repository creation is private by default and rejects malformed visibility", () => {
  expect(repositoryCreateRequest({ provider: "github", owner: "acme", name: "new-repo" })).toMatchObject({ private: true });
  expect(repositoryCreateRequest({ provider: "github", owner: "acme", name: "new-repo", private: false })).toMatchObject({ private: false });
  expect(() => repositoryCreateRequest({ provider: "github", owner: "acme", name: "new-repo", private: "false" })).toThrow("PROJECT_REPOSITORY_PRIVATE_INVALID");
});

test("external Git access requires a matching Foreman grant and action", () => {
  const repository = repo();
  const grant: ExternalGitGrant = { id: "grant-1", projectId: "project-1", provider: "github", host: "github.com", owner: "acme", repository: "video",
    actions: ["read", "write"], revision: "r1", grantedBy: "foreman-1" };
  expect(assertExternalGitGrant({ grant, repository, action: "write", now: 100 })).toBe(grant);
  expect(() => assertExternalGitGrant({ grant: { ...grant, projectId: "other" }, repository, action: "read", now: 100 }))
    .toThrow("PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED");
  expect(() => assertExternalGitGrant({ grant, repository, action: "create", now: 100 }))
    .toThrow("PROJECT_REPOSITORY_FOREMAN_GRANT_ACTION_DENIED");
  expect(() => assertExternalGitGrant({ grant: { ...grant, expiresAt: 100 }, repository, action: "read", now: 100 }))
    .toThrow("PROJECT_REPOSITORY_FOREMAN_GRANT_EXPIRED");
});

test("repository writes require verified and explicitly writable bindings", () => {
  expect(assertRepositoryAction(repo(), "write")).toBe(true);
  expect(() => assertRepositoryAction(repo({ verificationStatus: "unverified" }), "read")).toThrow("PROJECT_REPOSITORY_UNVERIFIED");
  expect(() => assertRepositoryAction(repo({ writeAllowed: false }), "write")).toThrow("PROJECT_REPOSITORY_WRITE_NOT_ALLOWED");
  expect(ProjectRepositoryError).toBeDefined();
});
