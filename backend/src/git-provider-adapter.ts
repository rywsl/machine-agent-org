import { repositoryRemote, type OAuthPkceStart, type ProjectRepository, type RepositoryCreateRequest } from "./project-repositories";

export type GitProviderFetch = typeof fetch;
export type GitProviderCredentialReader = (identityId: string) => Promise<string | undefined>;
export type GitProviderRemoteResult = { remoteId: string; remoteUrl: string; private: boolean; providerReceiptId: string; defaultBranch?: string };
export type GitProviderReconcileResult = GitProviderRemoteResult;
export type GitProviderRepositorySummary = {
  remoteId: string;
  owner: string;
  name: string;
  remoteUrl: string;
  private: boolean;
  defaultBranch?: string;
  provider: "github" | "gitlab";
};

/** A provider response that cannot establish whether the remote was created. */
export class GitProviderTransportError extends Error {
  readonly uncertain = true;
  constructor(message = "GIT_PROVIDER_TRANSPORT_UNKNOWN") {
    super(message);
    this.name = "GitProviderTransportError";
  }
}

const providerApi = (repository: ProjectRepository): string => repository.provider === "github"
  ? "https://api.github.com"
  : `https://${repository.host}/api/v4`;

/** Provider request identifiers are evidence only. Never treat a missing ID as success proof. */
const providerToken = (headers: Headers): string | undefined => headers.get("x-github-request-id")
  ?? headers.get("x-gitlab-request-id")
  ?? headers.get("x-request-id")
  ?? headers.get("request-id")
  ?? headers.get("trace-id")
  ?? undefined;

function providerPrivateState(body: Record<string, unknown>): boolean | undefined {
  if (typeof body.private === "boolean") return body.private;
  if (body.visibility === "private") return true;
  if (body.visibility === "public" || body.visibility === "internal") return false;
  return undefined;
}

function requireRequestedPrivacy(body: Record<string, unknown>, requestedPrivate: boolean): boolean {
  const actual = providerPrivateState(body);
  if (actual === undefined) throw new Error("GIT_PROVIDER_PRIVACY_UNCONFIRMED");
  if (actual !== requestedPrivate) throw new Error("GIT_PROVIDER_PRIVACY_MISMATCH");
  return actual;
}

type ProviderCredential = { token: string; privateToken: boolean };

function credentialHeaders({ token, privateToken }: ProviderCredential): Record<string, string> {
  return privateToken ? { "private-token": token } : { authorization: `Bearer ${token}` };
}

function checkedRemoteUrl(repository: ProjectRepository, request: RepositoryCreateRequest, body: Record<string, unknown>) {
  const expected = repositoryRemote(repository.provider, repository.host, request.owner, request.name);
  const remote = body.clone_url ?? body.http_url_to_repo ?? expected;
  if (typeof remote !== "string" || remote.toLowerCase() !== expected.toLowerCase()) throw new Error("PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH");
  return remote;
}

function remoteResult(repository: ProjectRepository, request: RepositoryCreateRequest, response: Response, body: Record<string, unknown>): GitProviderRemoteResult {
  const remoteUrl = checkedRemoteUrl(repository, request, body);
  const fullName = repository.provider === "github" ? body.full_name : body.path_with_namespace;
  if (typeof fullName !== "string" || fullName.toLowerCase() !== `${request.owner}/${request.name}`.toLowerCase()) throw new Error("PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH");
  const isPrivate = requireRequestedPrivacy(body, request.private !== false);
  if (!Number.isSafeInteger(body.id) || Number(body.id) < 1) throw new Error("GIT_PROVIDER_REPOSITORY_ID_UNCONFIRMED");
  return {
    remoteId: String(body.id), remoteUrl, private: isPrivate,
    providerReceiptId: providerToken(response.headers) ?? `${repository.provider}:repository:${body.id}`,
    ...(typeof body.default_branch === "string" ? { defaultBranch: body.default_branch } : {}),
  };
}

async function providerRequest(fetcher: GitProviderFetch, url: string, token: ProviderCredential, init: RequestInit): Promise<{ response: Response; body: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      redirect: "error",
      headers: { accept: "application/json", ...credentialHeaders(token), "content-type": "application/json", ...(init.headers ?? {}) },
    });
  } catch {
    throw new GitProviderTransportError();
  }
  const parsed = await response.json().catch(() => ({}));
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  if (init.method === "POST" && (response.status >= 500 || response.status === 408 || response.ok && !Object.keys(body).length)) throw new GitProviderTransportError();
  if (!response.ok) throw new Error(`GIT_PROVIDER_${response.status}`);
  return { response, body };
}

async function providerListRequest(fetcher: GitProviderFetch, url: string, token: ProviderCredential): Promise<unknown[]> {
  let response: Response;
  try {
    response = await fetcher(url, { method: "GET", redirect: "error", headers: { accept: "application/json", ...credentialHeaders(token) } });
  } catch {
    throw new GitProviderTransportError();
  }
  const parsed = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(`GIT_PROVIDER_${response.status}`);
  if (!Array.isArray(parsed)) throw new Error("GIT_PROVIDER_INVENTORY_INVALID");
  return parsed;
}

export function createGitProviderAdapter(input: { fetch?: GitProviderFetch; readCredential: GitProviderCredentialReader }) {
  const fetcher = input.fetch ?? globalThis.fetch;
  const tokenFor = async (repository: ProjectRepository) => {
    if (!repository.identityId) throw new Error("PROJECT_REPOSITORY_PROVIDER_CREDENTIAL_UNAVAILABLE");
    const token = await input.readCredential(repository.identityId);
    if (!token) throw new Error("PROJECT_REPOSITORY_PROVIDER_CREDENTIAL_UNAVAILABLE");
    return { token, privateToken: repository.provider === "gitlab" && repository.credentialKind !== "oauth2" };
  };
  return {
    exchangeOAuthCode: async (repository: ProjectRepository, start: OAuthPkceStart, code: string, clientSecretRef?: string) => {
      const origin = `https://${repository.host}`;
      if (start.provider !== repository.provider || new URL(start.authorizationUrl).origin !== origin) throw new Error("PROJECT_REPOSITORY_OAUTH_HOST_MISMATCH");
      const endpoint = origin + (repository.provider === "github" ? "/login/oauth/access_token" : "/oauth/token");
      const form = new URLSearchParams({
        client_id: start.clientId, code, code_verifier: start.verifier, redirect_uri: start.redirectUri, grant_type: "authorization_code",
      });
      if (clientSecretRef) {
        const secret = await input.readCredential(clientSecretRef);
        if (!secret) throw new Error("PROJECT_REPOSITORY_OAUTH_CLIENT_SECRET_UNAVAILABLE");
        form.set("client_secret", secret);
      }
      const response = await fetcher(endpoint, {
        method: "POST", redirect: "error", body: form,
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      });
      const data = await response.json() as { access_token?: string; error?: unknown; token_type?: string };
      if (!response.ok || data.error || typeof data.access_token !== "string" || !/^[!-~]{1,8192}$/.test(data.access_token)
        || (data.token_type && data.token_type.toLowerCase() !== "bearer")) throw new Error("PROJECT_REPOSITORY_OAUTH_EXCHANGE_FAILED");
      return data.access_token;
    },
    listRepositories: async (repository: ProjectRepository, query = ""): Promise<GitProviderRepositorySummary[]> => {
      const token = await tokenFor(repository);
      const encodedQuery = encodeURIComponent(query.trim());
      const url = repository.provider === "github"
        ? `${providerApi(repository)}/user/repos?per_page=100&visibility=all&affiliation=owner,collaborator,organization_member`
        : `${providerApi(repository)}/projects?membership=true&per_page=100&simple=true${encodedQuery ? `&search=${encodedQuery}` : ""}`;
      const rows = await providerListRequest(fetcher, url, token);
      const results = rows.flatMap(item => {
        if (!item || typeof item !== "object") return [];
        const value = item as Record<string, unknown>;
        const fullName = typeof value.full_name === "string" ? value.full_name : typeof value.path_with_namespace === "string" ? value.path_with_namespace : "";
        const parts = fullName.split("/");
        const name = parts.pop();
        const owner = parts.join("/");
        if (!owner || !name) return [];
        let remoteUrl: string;
        try { remoteUrl = checkedRemoteUrl(repository, { provider: repository.provider, host: repository.host, owner, name }, value); }
        catch { return []; }
        return [{ remoteId: String(value.id ?? fullName), owner, name, remoteUrl, private: providerPrivateState(value) === true, ...(typeof value.default_branch === "string" ? { defaultBranch: value.default_branch } : {}), provider: repository.provider }];
      });
      const needle = query.trim().toLocaleLowerCase();
      return needle && repository.provider === "github"
        ? results.filter(item => `${item.owner}/${item.name} ${item.remoteUrl}`.toLocaleLowerCase().includes(needle))
        : results;
    },
    verifyRepository: async (repository: ProjectRepository) => {
      const token = await tokenFor(repository);
      const path = repository.provider === "github"
        ? `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`
        : `/projects/${encodeURIComponent(`${repository.owner}/${repository.name}`)}`;
      const { body } = await providerRequest(fetcher, `${providerApi(repository)}${path}`, token, { method: "GET" });
      const fullName = repository.provider === "github" ? body.full_name : body.path_with_namespace;
      if (typeof fullName !== "string" || fullName.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase()) return { verified: false, reason: "PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH" };
      try { checkedRemoteUrl(repository, repository, body); }
      catch { return { verified: false, reason: "PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH" }; }
      return { verified: true };
    },
    createRemote: async (repository: ProjectRepository, request: RepositoryCreateRequest, requestId: string): Promise<GitProviderRemoteResult> => {
      const token = await tokenFor(repository);
      let path: string;
      let payload: Record<string, unknown>;
      if (repository.provider === "github") {
        // GitHub uses different create endpoints for a personal namespace and
        // an organization. Resolve the authenticated login before POST so an
        // organization request cannot accidentally create a personal remote.
        const current = await providerRequest(fetcher, `${providerApi(repository)}/user`, token, { method: "GET" });
        const login = typeof current.body.login === "string" ? current.body.login : "";
        if (!login) throw new Error("GIT_PROVIDER_ACCOUNT_UNAVAILABLE");
        path = login.toLowerCase() === request.owner.toLowerCase()
          ? "/user/repos"
          : `/orgs/${encodeURIComponent(request.owner)}/repos`;
        payload = { name: request.name, ...(request.description ? { description: request.description } : {}), private: request.private !== false };
      } else {
        // GitLab requires namespace_id for group projects. Personal projects
        // omit it, while group projects resolve the exact full_path first.
        const current = await providerRequest(fetcher, `${providerApi(repository)}/user`, token, { method: "GET" });
        const username = typeof current.body.username === "string" ? current.body.username : typeof current.body.name === "string" ? current.body.name : "";
        payload = { name: request.name, ...(request.description ? { description: request.description } : {}), visibility: request.private === false ? "public" : "private" };
        if (username.toLowerCase() !== request.owner.toLowerCase()) {
          const namespaces = await providerListRequest(fetcher, `${providerApi(repository)}/namespaces?search=${encodeURIComponent(request.owner.split("/").at(-1)!)}`, token);
          const namespace = namespaces.find(item => item && typeof item === "object" && String((item as Record<string, unknown>).full_path ?? "").toLowerCase() === request.owner.toLowerCase());
          const namespaceId = namespace && typeof namespace === "object" ? Number((namespace as Record<string, unknown>).id) : NaN;
          if (!Number.isSafeInteger(namespaceId) || namespaceId <= 0) throw new Error("GIT_PROVIDER_NAMESPACE_UNAVAILABLE");
          payload.namespace_id = namespaceId;
        }
        path = "/projects";
      }
      const { response, body } = await providerRequest(fetcher, `${providerApi(repository)}${path}`, token, { method: "POST", headers: { "idempotency-key": requestId }, body: JSON.stringify(payload) });
      try { return remoteResult(repository, request, response, body); }
      catch (error) {
        // The provider acknowledged a POST, but the response cannot prove
        // the requested result. New writes require reconciliation first.
        throw new GitProviderTransportError(error instanceof Error ? error.message : "GIT_PROVIDER_RESPONSE_UNCONFIRMED");
      }
    },
    /**
     * Reconcile a create request after a transport failure or lost response.
     * The provider is queried by the canonical owner/name. No second POST is
     * issued, so recovery cannot create a duplicate remote.
     */
    reconcileCreateRemote: async (repository: ProjectRepository, request: RepositoryCreateRequest, requestId: string): Promise<GitProviderReconcileResult> => {
      const token = await tokenFor(repository);
      const path = repository.provider === "github"
        ? `/repos/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.name)}`
        : `/projects/${encodeURIComponent(`${request.owner}/${request.name}`)}`;
      const { response, body } = await providerRequest(fetcher, `${providerApi(repository)}${path}`, token, { method: "GET", headers: { "idempotency-key": requestId } });
      return remoteResult(repository, request, response, body);
    },
  };
}
