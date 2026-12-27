import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { requireExecution } from "./execution-model";
import { SystemClock } from "./legacy/foundation";
import type { approvedGit } from "./host-git";
import type { GitNetwork, HostGitAuth } from "./host-git-pack";
import type { HostServiceContext } from "./host-service";
import { readHostGitSecret } from "./host-git-secret";
import { openGitSshCredential } from "./git-ssh-policy";
import { HttpGitTransport, type GitRemoteTransportResult } from "./git-http-transport";
import { SshGitTransport } from "./git-core/ssh/transport";
import type { GitRepository } from "./git-core/repository";
import { infoRefsUrl } from "./git-core/protocol/smart-http";

type BoundTransport = {
  observe(): Promise<string | null>;
  fetch(cache: string): Promise<GitRemoteTransportResult>;
  push(repository: GitRepository, oid: string, expected: string | null): Promise<{ remoteOid: string }>;
};
type Target = { url: string; ref: string; auth: HostGitAuth };

/** Credentials, Vault references and agent endpoints remain on the owner.
 * The caller controls neither the repository path nor the wire service. */
export function hostGitNetwork(root: string, binding: ReturnType<typeof approvedGit>, context: HostServiceContext): GitNetwork {
  const { login, url, ref, account, action, remote, secret, ssh, repoId, expiresAt } = binding;
  const service = action === "git.push" ? "git-receive-pack" : "git-upload-pack";
  async function use<T>(target: Target, signal: AbortSignal, run: (backend: BoundTransport) => Promise<T>): Promise<T> {
    requireExecution(target.ref === ref && target.url === url && target.auth.account === account && target.auth.login === login);
    const authorize = async () => {
      signal.throwIfAborted();
      requireExecution(context.authorize, "EXECUTION_FENCED");
      await context.authorize();
      signal.throwIfAborted();
      requireExecution(expiresAt === undefined || expiresAt > new SystemClock().now().getTime(), "GIT_LOGIN_REQUIRED");
    };
    await authorize();
    const value = secret && readHostGitSecret(root, secret.ref, secret.version);
    if (login === "token") {
      requireExecution(remote.protocol === "https" && secret && value, "GIT_LOGIN_REQUIRED");
      const auth = { kind: "http-basic" as const, origin: new URL(remote.canonical).origin, identityId: secret.ref, credential: { kind: "basic" as const, username: account, secret: value } };
      const http = new HttpGitTransport(async (input, init) => {
        const endpoint = init?.method === "GET" ? infoRefsUrl(remote.canonical, service) : remote.canonical + "/" + service;
        requireExecution(input === endpoint && (init?.method === "GET" || init?.method === "POST" && action !== "git.read")
          && init.redirect === "error", "GIT_REMOTE_INVALID");
        // Check the owner rule, live connection, lease and effect again after
        // discovery/packing, immediately before each authenticated request.
        await authorize();
        return fetch(input, { ...init, credentials: "omit", redirect: "error", signal });
      });
      return run({
        observe: () => http.observe(url, auth, ref, signal, service),
        fetch: cache => http.fetch(url, auth, cache, signal, ref),
        push: (repository, oid, expected) => http.push(url, auth, repository, ref, oid, expected, signal),
      });
    }
    requireExecution(ssh && remote.protocol === "ssh", "GIT_SSH_HOST_KEY_UNKNOWN");
    const { signer, hostKeyPolicy } = await openGitSshCredential({
      root, repoId, remote, login, ...ssh, passphrase: value, authorize,
    });
    try {
      const transport = new SshGitTransport({ tcp: true });
      return await run({
        observe: async () => {
          const advertised = await transport.discover(remote, signer, hostKeyPolicy, service, signal);
          return advertised.refs.find(item => item.name === ref)?.oid ?? null;
        },
        fetch: cache => transport.fetch(remote, signer, hostKeyPolicy, cache, signal, ref),
        push: (repository, oid, expected) => transport.push(remote, signer, hostKeyPolicy, repository, ref, oid, expected, signal, authorize),
      });
    } finally { await signer.close(); }
  }
  return {
    observe: (request, signal) => use(request, signal, backend => backend.observe()),
    async fetch(request, signal) {
      requireExecution(action === "git.fetch" && context.gitStep === "fetch");
      const stage = await mkdtemp(join(tmpdir(), "mao-host-fetch-"));
      try {
        const { repository, refs, revision } = await use(request, signal, backend => backend.fetch(stage));
        requireExecution(repository && refs?.size === 1 && refs.get(ref) === revision, "GIT_REF_INVALID");
        // The peer might include extra objects. Repack only the approved tip.
        return { oid: revision, pack: await repository.exportPack([revision]) };
      } finally { await rm(stage, { recursive: true, force: true, maxRetries: 4 }); }
    },
    async push(request, signal) {
      requireExecution(action === "git.push" && context.gitStep === "push" && context.effect, "EXECUTION_FENCED");
      const { remoteOid } = await use(request, signal, backend => backend.push(request.repository, request.oid, request.expected));
      return { oid: remoteOid };
    },
  };
}
