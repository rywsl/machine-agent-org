import { createHash, randomBytes } from "node:crypto";

export type RepositoryProvider = "github" | "gitlab";
export type RepositoryPurpose = "main" | "frontend" | "backend" | "infrastructure" | "docs" | "other";
export type RepositoryVerificationStatus = "unverified" | "verified" | "failed" | "reauthorize";
export type RepositoryAction = "read" | "write" | "create";

export type ProjectRepository = {
  id: string;
  projectId: string;
  provider: RepositoryProvider;
  host: string;
  owner: string;
  name: string;
  remoteUrl: string;
  purpose: RepositoryPurpose;
  defaultBranch: string;
  currentRevision?: string;
  private: boolean;
  identityId?: string;
  credentialKind?: "token" | "oauth2";
  writeAllowed: boolean;
  verificationStatus: RepositoryVerificationStatus;
  verifiedAt?: string;
};

export type ExternalGitGrant = {
  id: string;
  projectId: string;
  professorId?: string;
  provider: RepositoryProvider;
  host: string;
  owner?: string;
  repository?: string;
  actions: RepositoryAction[];
  expiresAt?: number;
  revision: string;
  grantedBy: string;
};

export type OAuthPkceStart = {
  provider: RepositoryProvider;
  clientId: string;
  authorizationUrl: string;
  redirectUri: string;
  state: string;
  verifier: string;
  challenge: string;
  scopes: string[];
  expiresAt: number;
  cookieValue: string;
};

export type OAuthCallbackInput = {
  state?: string | null;
  code?: string | null;
  cookieValue?: string | null;
  now: number;
};

export type OAuthCallbackExpectation = {
  stateHash: string;
  cookieHash: string;
  expiresAt: number;
};

export type TokenCredential = {
  provider: RepositoryProvider;
  host: string;
  account: string;
  token: string;
  username: string;
};

export type RepositoryCreateRequest = {
  provider: RepositoryProvider;
  host: string;
  owner: string;
  name: string;
  description?: string;
  private?: boolean;
};

export class ProjectRepositoryError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.name = "ProjectRepositoryError";
    this.code = code;
  }
}

const fail = (code: string): never => { throw new ProjectRepositoryError(code); };
const text = (value: unknown, name: string, limit = 191): string => {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) {
    return fail(`PROJECT_REPOSITORY_${name.toUpperCase()}_INVALID`);
  }
  return value.trim();
};
const provider = (value: unknown): RepositoryProvider => value === "github" || value === "gitlab"
  ? value : fail("PROJECT_REPOSITORY_PROVIDER_INVALID");
const hostPattern = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
const safeHost = (value: unknown, kind: RepositoryProvider): string => {
  const host = text(value ?? (kind === "github" ? "github.com" : "gitlab.com"), "host", 255).toLowerCase();
  if (!hostPattern.test(host) || host.includes("..") || kind === "github" && host !== "github.com") {
    return fail("PROJECT_REPOSITORY_HOST_INVALID");
  }
  return host;
};
const slug = (value: unknown, name: string): string => {
  const result = text(value, name, 191);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(result) || result === "." || result === "..") {
    return fail(`PROJECT_REPOSITORY_${name.toUpperCase()}_INVALID`);
  }
  return result;
};

function repositoryOwner(value: unknown, kind: RepositoryProvider): string {
  const owner = text(value, "owner");
  return kind === "gitlab" ? owner.split("/").map(part => slug(part, "owner")).join("/") : slug(owner, "owner");
}

function parseRemote(remoteUrl: string) {
  let parsed: URL;
  try { parsed = new URL(remoteUrl); } catch { return fail("PROJECT_REPOSITORY_REMOTE_INVALID"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return fail("PROJECT_REPOSITORY_REMOTE_INVALID");
  }
  const host = parsed.host.toLowerCase();
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (!host || parts.length < 2 || parts.some(part => !part || !/^[A-Za-z0-9_.-]+$/.test(part))) {
    return fail("PROJECT_REPOSITORY_REMOTE_INVALID");
  }
  return { host, owner: parts.slice(0, -1).join("/"), name: parts.at(-1)! };
}

export function repositoryRemote(providerKind: RepositoryProvider, host: string, owner: string, name: string): string {
  const kind = provider(providerKind);
  const normalizedHost = safeHost(host, kind);
  return `https://${normalizedHost}/${repositoryOwner(owner, kind)}/${slug(name, "name")}.git`;
}

export function validateProjectRepository(input: Record<string, unknown>): ProjectRepository {
  const kind = provider(input.provider);
  const projectId = text(input.projectId, "project_id");
  const id = text(input.id, "id");
  const parsedRemote = parseRemote(text(input.remoteUrl, "remote_url", 2048));
  const host = safeHost(input.host ?? parsedRemote.host, kind);
  const owner = repositoryOwner(input.owner ?? parsedRemote.owner, kind);
  const name = slug(input.name ?? parsedRemote.name, "name");
  if (parsedRemote.host !== host || parsedRemote.owner.toLowerCase() !== owner.toLowerCase() || parsedRemote.name.toLowerCase() !== name.toLowerCase()) {
    return fail("PROJECT_REPOSITORY_REMOTE_MISMATCH");
  }
  const purpose = input.purpose;
  if (!["main", "frontend", "backend", "infrastructure", "docs", "other"].includes(String(purpose))) {
    return fail("PROJECT_REPOSITORY_PURPOSE_INVALID");
  }
  const defaultBranch = slug(input.defaultBranch ?? "main", "default_branch");
  const status = input.verificationStatus ?? "unverified";
  if (!["unverified", "verified", "failed", "reauthorize"].includes(String(status))) {
    return fail("PROJECT_REPOSITORY_VERIFICATION_INVALID");
  }
  if (input.private !== undefined && typeof input.private !== "boolean") return fail("PROJECT_REPOSITORY_PRIVATE_INVALID");
  if (input.writeAllowed !== undefined && typeof input.writeAllowed !== "boolean") return fail("PROJECT_REPOSITORY_WRITE_ALLOWED_INVALID");
  return {
    id, projectId, provider: kind, host, owner, name,
    remoteUrl: repositoryRemote(kind, host, owner, name),
    purpose: purpose as RepositoryPurpose,
    defaultBranch,
    ...(typeof input.currentRevision === "string" ? { currentRevision: text(input.currentRevision, "revision", 128) } : {}),
    private: input.private !== false,
    ...(typeof input.identityId === "string" ? { identityId: text(input.identityId, "identity_id") } : {}),
    writeAllowed: input.writeAllowed === true,
    verificationStatus: status as RepositoryVerificationStatus,
    ...(typeof input.verifiedAt === "string" ? { verifiedAt: text(input.verifiedAt, "verified_at", 64) } : {}),
  };
}

export function validateProjectRepositories(repositories: readonly ProjectRepository[]): ProjectRepository[] {
  const ids = new Set<string>();
  const remotes = new Set<string>();
  let mainCount = 0;
  for (const repository of repositories) {
    const normalized = validateProjectRepository(repository as unknown as Record<string, unknown>);
    if (ids.has(normalized.id)) fail("PROJECT_REPOSITORY_DUPLICATE_ID");
    ids.add(normalized.id);
    const remoteKey = `${normalized.host.toLowerCase()}/${normalized.owner.toLowerCase()}/${normalized.name.toLowerCase()}`;
    if (remotes.has(remoteKey)) fail("PROJECT_REPOSITORY_DUPLICATE_REMOTE");
    remotes.add(remoteKey);
    if (normalized.purpose === "main") mainCount++;
  }
  if (mainCount > 1) fail("PROJECT_REPOSITORY_MULTIPLE_MAIN");
  return repositories.map(repository => validateProjectRepository(repository as unknown as Record<string, unknown>));
}

function base64Url(value: Uint8Array): string { return Buffer.from(value).toString("base64url"); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("base64url"); }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

export function createGitOAuthPkceStart(input: {
  provider: RepositoryProvider;
  clientId: string;
  authorizationUrl: string;
  redirectUri: string;
  scopes?: string[];
  now: number;
  ttlMs?: number;
  random?: (size: number) => Uint8Array;
}): OAuthPkceStart {
  const kind = provider(input.provider);
  const clientId = text(input.clientId, "client_id", 192);
  let authorization: URL;
  let redirect: URL;
  try { authorization = new URL(input.authorizationUrl); redirect = new URL(input.redirectUri); } catch { return fail("PROJECT_REPOSITORY_OAUTH_URL_INVALID"); }
  if (authorization.protocol !== "https:" || authorization.username || authorization.password || authorization.hash ||
    redirect.username || redirect.password || redirect.hash ||
    (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname)))) {
    return fail("PROJECT_REPOSITORY_OAUTH_URL_INVALID");
  }
  if (!Number.isSafeInteger(input.now) || input.now < 0) return fail("PROJECT_REPOSITORY_OAUTH_TIME_INVALID");
  const random = input.random ?? randomBytes;
  const state = base64Url(random(32));
  const verifier = base64Url(random(48));
  const cookieValue = base64Url(random(32));
  const scopes = [...new Set((input.scopes ?? (kind === "github" ? ["repo", "read:user"] : ["api"])).map(scope => text(scope, "scope", 128)))];
  const expiresAt = input.now + (input.ttlMs ?? 600_000);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= input.now) return fail("PROJECT_REPOSITORY_OAUTH_EXPIRY_INVALID");
  authorization.search = new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirect.href,
    scope: scopes.join(" "), state, code_challenge: sha256(verifier), code_challenge_method: "S256" }).toString();
  return { provider: kind, clientId, authorizationUrl: authorization.href, redirectUri: redirect.href, state, verifier,
    challenge: sha256(verifier), scopes, expiresAt, cookieValue };
}

export function oauthCallbackExpectation(start: OAuthPkceStart): OAuthCallbackExpectation {
  return { stateHash: hash(start.state), cookieHash: hash(start.cookieValue), expiresAt: start.expiresAt };
}

export function validateGitOAuthCallback(input: OAuthCallbackInput, expected: OAuthCallbackExpectation): { code: string } {
  if (!input.state || !input.code || !input.cookieValue) return fail("PROJECT_REPOSITORY_OAUTH_CALLBACK_INVALID");
  if (!Number.isSafeInteger(input.now) || input.now >= expected.expiresAt) return fail("PROJECT_REPOSITORY_OAUTH_EXPIRED");
  if (hash(input.state) !== expected.stateHash || hash(input.cookieValue) !== expected.cookieHash) {
    return fail("PROJECT_REPOSITORY_OAUTH_STATE_MISMATCH");
  }
  if (!/^[!-~]{1,4096}$/.test(input.code)) return fail("PROJECT_REPOSITORY_OAUTH_CODE_INVALID");
  return { code: input.code };
}

export function parseGitTokenCredential(input: Record<string, unknown>): TokenCredential {
  const kind = provider(input.provider);
  const host = safeHost(input.host, kind);
  const token = text(input.token, "token", 8192);
  const account = typeof input.account === "string" ? input.account.trim() : "";
  if (kind === "github" && !account) return fail("PROJECT_REPOSITORY_ACCOUNT_REQUIRED");
  if (account.length > 191) return fail("PROJECT_REPOSITORY_ACCOUNT_INVALID");
  return { provider: kind, host, account, token, username: kind === "gitlab" && !account ? "oauth2" : account };
}

export function repositoryCreateRequest(input: Record<string, unknown>): RepositoryCreateRequest {
  const kind = provider(input.provider);
  const host = safeHost(input.host, kind);
  const owner = repositoryOwner(input.owner, kind);
  const name = slug(input.name, "name");
  const description = input.description === undefined ? undefined : text(input.description, "description", 2000);
  if (input.private !== undefined && typeof input.private !== "boolean") return fail("PROJECT_REPOSITORY_PRIVATE_INVALID");
  return { provider: kind, host, owner, name, ...(description ? { description } : {}), private: input.private !== false };
}

function sameScope(grant: ExternalGitGrant, repository: Pick<ProjectRepository, "projectId" | "provider" | "host" | "owner" | "name">) {
  return grant.projectId === repository.projectId && grant.provider === repository.provider && grant.host.toLowerCase() === repository.host.toLowerCase()
    && (!grant.owner || grant.owner.toLowerCase() === repository.owner.toLowerCase())
    && (!grant.repository || grant.repository.toLowerCase() === repository.name.toLowerCase());
}

export function assertExternalGitGrant(input: {
  grant?: ExternalGitGrant;
  repository: Pick<ProjectRepository, "projectId" | "provider" | "host" | "owner" | "name">;
  action: RepositoryAction;
  now: number;
}): ExternalGitGrant {
  const grant = input.grant;
  if (!grant || !sameScope(grant, input.repository)) return fail("PROJECT_REPOSITORY_FOREMAN_GRANT_REQUIRED");
  if (!grant.actions.includes(input.action)) return fail("PROJECT_REPOSITORY_FOREMAN_GRANT_ACTION_DENIED");
  if (grant.expiresAt !== undefined && (!Number.isSafeInteger(grant.expiresAt) || input.now >= grant.expiresAt)) return fail("PROJECT_REPOSITORY_FOREMAN_GRANT_EXPIRED");
  return grant;
}

export function assertRepositoryAction(repository: Pick<ProjectRepository, "private" | "writeAllowed" | "verificationStatus">, action: RepositoryAction) {
  if (repository.verificationStatus !== "verified") return fail("PROJECT_REPOSITORY_UNVERIFIED");
  if ((action === "write" || action === "create") && !repository.writeAllowed) return fail("PROJECT_REPOSITORY_WRITE_NOT_ALLOWED");
  return true;
}
