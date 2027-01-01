import type { ProjectRepository, RepositoryCreateRequest } from "./project-repositories";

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

async function providerRequest(fetcher: GitProviderFetch, url: string, token: string, init: RequestInit): Promise<{ response: Response; body: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(url.includes("/api/v4") ? { "private-token": token } : {}), "content-type": "application/json", ...(init.headers ?? {}) },
    });
  } catch (error) {
    throw new GitProviderTransportError(error instanceof Error ? error.message : "GIT_PROVIDER_TRANSPORT_UNKNOWN");
  }
  const parsed = await response.json().catch(() => ({}));
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  if (!response.ok) throw new Error(`GIT_PROVIDER_${response.status}`);
  return { response, body };
}

async function providerListRequest(fetcher: GitProviderFetch, url: string, token: string): Promise<unknown[]> {
  let response: Response;
  try {
    response = await fetcher(url, { method: "GET", headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(url.includes("/api/v4") ? { "private-token": token } : {}) } });
  } catch (error) {
    throw new GitProviderTransportError(error instanceof Error ? error.message : "GIT_PROVIDER_TRANSPORT_UNKNOWN");
  }
  const parsed = await response.json().catch(() => []);
  if (!response.ok) throw new Error(`GIT_PROVIDER_${response.status}`);
  return Array.isArray(parsed) ? parsed : [];
}

export function createGitProviderAdapter(input: { fetch?: GitProviderFetch; readCredential: GitProviderCredentialReader }) {
  const fetcher = input.fetch ?? globalThis.fetch;
  const tokenFor = async (repository: ProjectRepository) => {
    if (!repository.identityId) throw new Error("PROJECT_REPOSITORY_PROVIDER_CREDENTIAL_UNAVAILABLE");
    const token = await input.readCredential(repository.identityId);
    if (!token) throw new Error("PROJECT_REPOSITORY_PROVIDER_CREDENTIAL_UNAVAILABLE");
    return token;
  };
  return {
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
        const [owner, ...nameParts] = fullName.split("/");
        const name = nameParts.join("/") || (typeof value.name === "string" ? value.name : "");
        const resolvedOwner = owner || (typeof value.namespace === "object" && value.namespace && typeof (value.namespace as Record<string, unknown>).full_path === "string" ? String((value.namespace as Record<string, unknown>).full_path) : repository.owner);
        if (!resolvedOwner || !name) return [];
        const remoteUrl = typeof value.clone_url === "string" ? value.clone_url : typeof value.http_url_to_repo === "string" ? value.http_url_to_repo : `https://${repository.host}/${resolvedOwner}/${name}.git`;
        return [{ remoteId: String(value.id ?? `${resolvedOwner}/${name}`), owner: resolvedOwner, name, remoteUrl, private: value.private === true || value.visibility === "private" || value.visibility === "internal" ? value.visibility !== "public" : false, ...(typeof value.default_branch === "string" ? { defaultBranch: value.default_branch } : {}), provider: repository.provider }];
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
      const fullName = typeof body.full_name === "string" ? body.full_name : typeof body.path_with_namespace === "string" ? body.path_with_namespace : `${repository.owner}/${repository.name}`;
      if (fullName.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase()) return { verified: false, reason: "PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH" };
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
          const namespaces = await providerListRequest(fetcher, `${providerApi(repository)}/namespaces?search=${encodeURIComponent(request.owner)}`, token);
          const namespace = namespaces.find(item => item && typeof item === "object" && String((item as Record<string, unknown>).full_path ?? "").toLowerCase() === request.owner.toLowerCase());
          const namespaceId = namespace && typeof namespace === "object" ? Number((namespace as Record<string, unknown>).id) : NaN;
          if (!Number.isSafeInteger(namespaceId) || namespaceId <= 0) throw new Error("GIT_PROVIDER_NAMESPACE_UNAVAILABLE");
          payload.namespace_id = namespaceId;
        }
        path = "/projects";
      }
      const { response, body } = await providerRequest(fetcher, `${providerApi(repository)}${path}`, token, { method: "POST", headers: { "idempotency-key": requestId }, body: JSON.stringify(payload) });
      const remoteUrl = typeof body.clone_url === "string" ? body.clone_url : typeof body.http_url_to_repo === "string" ? body.http_url_to_repo : `https://${repository.host}/${request.owner}/${request.name}.git`;
      const fullName = typeof body.full_name === "string" ? body.full_name : typeof body.path_with_namespace === "string" ? body.path_with_namespace : `${request.owner}/${request.name}`;
      if (fullName.toLowerCase() !== `${request.owner}/${request.name}`.toLowerCase()) throw new Error("PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH");
      const isPrivate = requireRequestedPrivacy(body, request.private !== false);
      return {
        remoteId: String(body.id ?? `${request.owner}/${request.name}`),
        remoteUrl,
        private: isPrivate,
        providerReceiptId: providerToken(response.headers) ?? `provider:${requestId}`,
        ...(typeof body.default_branch === "string" ? { defaultBranch: body.default_branch } : {}),
      };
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
      const fullName = typeof body.full_name === "string" ? body.full_name : typeof body.path_with_namespace === "string" ? body.path_with_namespace : `${request.owner}/${request.name}`;
      if (fullName.toLowerCase() !== `${request.owner}/${request.name}`.toLowerCase()) throw new Error("PROJECT_REPOSITORY_PROVIDER_SCOPE_MISMATCH");
      const remoteUrl = typeof body.clone_url === "string" ? body.clone_url : typeof body.http_url_to_repo === "string" ? body.http_url_to_repo : `https://${repository.host}/${request.owner}/${request.name}.git`;
      const isPrivate = requireRequestedPrivacy(body, request.private !== false);
      return {
        remoteId: String(body.id ?? `${request.owner}/${request.name}`),
        remoteUrl,
        private: isPrivate,
        providerReceiptId: providerToken(response.headers) ?? `provider:${requestId}:reconcile`,
        ...(typeof body.default_branch === "string" ? { defaultBranch: body.default_branch } : {}),
      };
    },
  };
}
