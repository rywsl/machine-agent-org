import { createHash } from "node:crypto";
import { loadDeployKeySigner, loadSshAgentSigner, type GitRemote, type GitSshSigner, type SshHostKeyPolicy } from "./git-credentials";
import { SshAgentClient, SocketSshAgentChannel } from "./git-core/ssh/agent";
import { sshErrorCodes, SshTransportError } from "./git-core/ssh/errors";
import { rejectManagement } from "./management-command";

// The algorithm identifies the public key blob. The TCP client only accepts
// SHA-2 signatures for an RSA host key.
export type GitSshPin = { host: string; port: number; algorithm: "ssh-ed25519" | "ssh-rsa"; fingerprint: string };
export type GitSshIdentity = { identityId: string; fingerprint: string };
export type GitSshPolicy = {
  policyId: string;
  connectionId: string;
  remote: string;
  pin: GitSshPin;
  identities: GitSshIdentity[];
  expiresAt: number;
};

export const sshFingerprint = (blob: Uint8Array): string =>
  "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");

export function validSshFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value)
    && Buffer.from(value.slice(7), "base64").toString("base64").slice(0, -1) === value.slice(7);
}
function fields(value: unknown, keys: string): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.keys(value).sort().join(",") === keys;
}

export function validateGitSshPin(remote: GitRemote, pin: unknown): GitSshPin {
  if (remote.protocol !== "ssh" || !fields(pin, "algorithm,fingerprint,host,port")
    || pin.host !== remote.host || pin.port !== remote.port
    || (pin.algorithm !== "ssh-ed25519" && pin.algorithm !== "ssh-rsa") || !validSshFingerprint(pin.fingerprint)) {
    throw new SshTransportError(sshErrorCodes.hostKeyUnknown, "SSH host key is not pinned");
  }
  return { host: pin.host, port: pin.port, algorithm: pin.algorithm, fingerprint: pin.fingerprint };
}

export function validateGitSshIdentity(identity: unknown): GitSshIdentity {
  if (!fields(identity, "fingerprint,identityId") || typeof identity.identityId !== "string"
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(identity.identityId) || !validSshFingerprint(identity.fingerprint))
    rejectManagement("GIT_IDENTITY_INVALID");
  return { identityId: identity.identityId, fingerprint: identity.fingerprint };
}

type Options = {
  root: string;
  repoId?: string;
  remote: GitRemote;
  login: "deploy-key" | "ssh-agent";
  pin: GitSshPin;
  identity: GitSshIdentity;
  agentPath?: string;
  passphrase?: string;
  authorize: () => Promise<void>;
};

async function loadSigner(options: Options, identity: GitSshIdentity): Promise<GitSshSigner> {
  if (options.login === "deploy-key") {
    if (!options.repoId) rejectManagement("GIT_DEPLOY_KEY_INVALID");
    try {
      return loadDeployKeySigner(options.root, options.repoId, identity.identityId, options.passphrase);
    } catch (error) {
      rejectManagement(error instanceof Error && error.message === "GIT_DEPLOY_KEY_LOCKED"
        ? "GIT_DEPLOY_KEY_LOCKED" : "GIT_DEPLOY_KEY_INVALID");
    }
  }
  const path = options.agentPath;
  if (options.login !== "ssh-agent" || !path || /[\0\r\n]/.test(path) || (process.platform === "win32"
    ? !/^\\\\\.\\pipe\\[A-Za-z0-9][A-Za-z0-9_.-]*$/i.test(path) : !/^\/[^/]/.test(path)))
    throw new SshTransportError(sshErrorCodes.agentUnavailable, "SSH agent endpoint is unavailable");
  const agent = new SshAgentClient(new SocketSshAgentChannel({ path }));
  try {
    return await loadSshAgentSigner(agent, identity.fingerprint);
  } catch (error) {
    await agent.close();
    if (error instanceof SshTransportError) throw error;
    throw new SshTransportError(sshErrorCodes.agentFailure, "SSH identity is unavailable");
  }
}

/** One policy check authorizes one SSH userauth signature. Neither a previous
 * session nor an earlier agent identity listing authorizes another signature. */
export async function openGitSshCredential(options: Options): Promise<{ signer: GitSshSigner; hostKeyPolicy: SshHostKeyPolicy }> {
  const pin = validateGitSshPin(options.remote, options.pin);
  const identity = validateGitSshIdentity(options.identity);
  await options.authorize();
  const signer = await loadSigner(options, identity);
  if (sshFingerprint(signer.publicKeyBlob) !== identity.fingerprint) {
    await signer.close();
    rejectManagement("GIT_IDENTITY_INVALID");
  }
  let matched = false;
  let closed = false;
  return {
    hostKeyPolicy: {
      async allowed(host, port, algorithm, blob) {
        matched = false;
        if (host !== pin.host || port !== pin.port)
          throw new SshTransportError(sshErrorCodes.hostKeyUnknown, "SSH host key is not pinned");
        if (algorithm !== pin.algorithm || sshFingerprint(blob) !== pin.fingerprint)
          throw new SshTransportError(sshErrorCodes.hostKeyChanged, "SSH host key changed");
        await options.authorize();
        matched = true;
        return true;
      },
    },
    signer: {
      ...signer,
      async sign(data, algorithm) {
        if (closed || !matched || !signer.algorithmNames.includes(algorithm)) rejectManagement("GIT_LOGIN_REQUIRED");
        matched = false;
        await options.authorize();
        const signature = await signer.sign(data, algorithm);
        await options.authorize();
        return signature;
      },
      async close() { closed = true; await signer.close(); },
    },
  };
}
