import { createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { SshAgentClient, SshAgentIdentity } from "./git-core/ssh/agent";

/** Structured credentials consumed by a TypeScript Git transport. */
export type GitRemote = {
  protocol: "https" | "ssh";
  host: string;
  port: number;
  user?: string;
  repositoryPath: string;
  canonical: string;
};

export type GitHttpCredential = {
  kind: "basic" | "bearer";
  username?: string;
  secret: string;
};

export type SshHostKeyPolicy = {
  allowed(host: string, port: number, algorithm: string, keyBlob: Uint8Array): Promise<boolean>;
};

export type GitSshSigner = {
  keyId: string;
  publicKeyBlob: Uint8Array;
  algorithmNames: readonly string[];
  sign(data: Uint8Array, algorithm: string): Promise<Uint8Array>;
  close(): Promise<void>;
};

export type GitAuthMaterial =
  | { kind: "anonymous" }
  | { kind: "http-basic"; identityId: string; origin: string; credential: GitHttpCredential }
  | { kind: "http-bearer"; identityId: string; origin: string; credential: GitHttpCredential }
  | { kind: "ssh-key"; identityId: string; signer: GitSshSigner; hostKeyPolicy: SshHostKeyPolicy }
  | { kind: "ssh-agent"; identityId: string; agent: SshAgentClient; hostKeyPolicy: SshHostKeyPolicy; fingerprint?: string };

export interface GitAuthResolver {
  resolve(remote: GitRemote, preferredId?: string): Promise<GitAuthMaterial[]>;
}

export const gitCredentialErrorCodes = {
  unsupported: "GIT_CREDENTIAL_PROVIDER_UNSUPPORTED",
  deployKeyLocked: "GIT_DEPLOY_KEY_LOCKED",
  deployKeyInvalid: "GIT_DEPLOY_KEY_INVALID",
  sshAlgorithmUnsupported: "GIT_SSH_ALGORITHM_UNSUPPORTED",
} as const;

const hostPattern = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
const safeRepoPath = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/;

export function parseGitRemote(value: unknown): GitRemote | undefined {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  const raw = value.trim();
  let parsed: URL;
  try {
    const scp = /^(?<user>[A-Za-z0-9._-]+)@(?<host>[A-Za-z0-9.-]+):(?:(?<port>[0-9]{1,5})\/)?(?<path>.+)$/.exec(raw);
    // URL normalizes dot segments, including percent-encoded ones. Validate
    // the original path before that can change the authorized repository.
    if (scp?.groups || /^ssh:/i.test(raw)) {
      const path = scp?.groups?.path ?? /^ssh:\/\/(?:[A-Za-z0-9._+-]+@)?[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/(.+)$/i.exec(raw)?.[1];
      if (!path || raw !== value || path.includes("..") || path.split("/").some(part =>
        !/^[A-Za-z0-9._-]+$/.test(part) || part === "." || part.startsWith("-"))) return undefined;
    }
    parsed = scp?.groups
      ? new URL(`ssh://${scp.groups.user}@${scp.groups.host}${scp.groups.port ? `:${scp.groups.port}` : ""}/${scp.groups.path}`)
      : new URL(raw);
  } catch {
    return undefined;
  }
  const protocol = parsed.protocol === "https:" ? "https" : parsed.protocol === "ssh:" ? "ssh" : undefined;
  if (!protocol || !parsed.hostname || parsed.username && protocol === "https" || parsed.password
    || parsed.search || parsed.hash || !safeRepoPath.test(parsed.pathname) || parsed.pathname.includes("//")) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (!hostPattern.test(host) || host.includes("..")) return undefined;
  const repositoryPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "") + ".git";
  if (!safeRepoPath.test(repositoryPath) || repositoryPath === "/.git") return undefined;
  const port = parsed.port ? Number(parsed.port) : protocol === "ssh" ? 22 : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const user = parsed.username || undefined;
  const authority = parsed.host.toLowerCase();
  const canonical = `${protocol}://${user ? encodeURIComponent(user) + "@" : ""}${authority}${repositoryPath}`;
  return { protocol, host, port, ...(user ? { user } : {}), repositoryPath, canonical };
}

export function basicAuthorization(username: string, secret: string): string {
  return "Basic " + Buffer.from(username + ":" + secret).toString("base64");
}

export function bearerAuthorization(secret: string): string {
  return "Bearer " + secret;
}

/** Adapt one authorized SSH-agent identity to the signer contract consumed by the SSH transport. */
export async function loadSshAgentSigner(agent: SshAgentClient, preferredFingerprint?: string): Promise<GitSshSigner> {
  const identities=await agent.identities();
  const identity=preferredFingerprint
    ? identities.find(item=>item.fingerprint===preferredFingerprint)
    : identities.length===1 ? identities[0] : undefined;
  if(!identity) throw new Error("GIT_SSH_AGENT_FAILURE");
  const name=sshBlobAlgorithm(identity);
  const algorithmNames=name === "ssh-ed25519" ? ["ssh-ed25519"] as const
    : name === "ecdsa-sha2-nistp256" ? ["ecdsa-sha2-nistp256"] as const
      : name === "ssh-rsa" ? ["rsa-sha2-512","rsa-sha2-256"] as const : undefined;
  if(!algorithmNames) throw new Error(gitCredentialErrorCodes.sshAlgorithmUnsupported);
  return {
    keyId:identity.fingerprint,
    publicKeyBlob:new Uint8Array(identity.blob),
    algorithmNames,
    async sign(data,algorithm) {
      const flags=algorithm === "rsa-sha2-256" ? 2 : algorithm === "rsa-sha2-512" ? 4 : 0;
      return agent.sign(identity,data,flags);
    },
    async close() { await agent.close(); },
  };
}

function sshBlobAlgorithm(identity:SshAgentIdentity):string {
  const blob=Buffer.from(identity.blob);
  if(blob.length<4) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  const length=blob.readUInt32BE(0);
  if(length<1 || length>blob.length-4) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  return blob.subarray(4,4+length).toString("ascii");
}

function wireString(value: Uint8Array | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  if (bytes.length > 0xffff_ffff) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  const result = Buffer.alloc(4 + bytes.length);
  result.writeUInt32BE(bytes.length, 0);
  bytes.copy(result, 4);
  return result;
}

function mpint(value: Uint8Array): Buffer {
  let bytes = Buffer.from(value);
  while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
  if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return wireString(bytes);
}

function base64url(value: string): Buffer { return Buffer.from(value, "base64url"); }

function publicBlob(key: KeyObject): { algorithm: string; blob: Buffer } {
  const jwk = createPublicKey(key).export({ format: "jwk" });
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519" && jwk.x) {
    return { algorithm: "ssh-ed25519", blob: Buffer.concat([wireString("ssh-ed25519"), wireString(base64url(jwk.x))]) };
  }
  if (jwk.kty === "RSA" && jwk.n && jwk.e) {
    return { algorithm: "rsa-sha2-512", blob: Buffer.concat([wireString("ssh-rsa"), mpint(base64url(jwk.e)), mpint(base64url(jwk.n))]) };
  }
  if (jwk.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y) {
    return { algorithm: "ecdsa-sha2-nistp256", blob: Buffer.concat([
      wireString("ecdsa-sha2-nistp256"), wireString("nistp256"), wireString(Buffer.concat([Buffer.from([4]), base64url(jwk.x), base64url(jwk.y)])),
    ]) };
  }
  throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
}

function derInteger(bytes: Buffer, offset: number): { value: Buffer; next: number } {
  if (bytes[offset] !== 0x02) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  const length = bytes[offset + 1]!;
  if (length & 0x80) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  const start = offset + 2;
  return { value: bytes.subarray(start, start + length), next: start + length };
}

function ecdsaSshSignature(der: Buffer): Buffer {
  if (der[0] !== 0x30 || der[1]! & 0x80) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  const first = derInteger(der, 2);
  const second = derInteger(der, first.next);
  return Buffer.concat([mpint(first.value), mpint(second.value)]);
}

function signerForKey(key: KeyObject, keyId: string): GitSshSigner {
  const publicKey = publicBlob(key);
  const algorithms = publicKey.algorithm === "ssh-ed25519"
    ? ["ssh-ed25519"] as const
    : publicKey.algorithm === "ecdsa-sha2-nistp256"
      ? ["ecdsa-sha2-nistp256"] as const
      : ["rsa-sha2-512", "rsa-sha2-256"] as const;
  return {
    keyId,
    publicKeyBlob: new Uint8Array(publicKey.blob),
    algorithmNames: algorithms,
    async sign(data, algorithm) {
      if (!algorithms.includes(algorithm as never)) throw new Error(gitCredentialErrorCodes.sshAlgorithmUnsupported);
      let signature: Buffer;
      if (algorithm === "ssh-ed25519") signature = sign(null, Buffer.from(data), key);
      else if (algorithm === "rsa-sha2-256") signature = sign("RSA-SHA256", Buffer.from(data), key);
      else if (algorithm === "rsa-sha2-512") signature = sign("RSA-SHA512", Buffer.from(data), key);
      else signature = ecdsaSshSignature(sign("SHA256", Buffer.from(data), key));
      return new Uint8Array(signature);
    },
    async close() { /* KeyObject owns no external resource. */ },
  };
}

export function loadDeployKeySigner(root: string, repoId: string, keyId = repoId, passphrase?: string): GitSshSigner {
  if (!/^[a-z0-9][a-z0-9_-]{0,95}$/.test(repoId)) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  const directory = join(realpathSync(root), "git-keys");
  const path = join(directory, repoId + ".key");
  const folder = lstatSync(directory);
  const info = lstatSync(path);
  if (!folder.isDirectory() || !info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 65536
    || realpathSync(directory) !== directory || realpathSync(path) !== path) throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  if (process.platform !== "win32") {
    if ((folder.mode & 0o077) !== 0 || (info.mode & 0o077) !== 0 || folder.uid !== process.getuid?.() || info.uid !== folder.uid) {
      throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
    }
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let bytes: Buffer | undefined;
  const password = passphrase === undefined ? undefined : Buffer.from(passphrase);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.uid !== info.uid
      || actual.mode !== info.mode || actual.nlink !== 1 || actual.size !== info.size) throw new Error();
    bytes = readFileSync(fd);
    if (!bytes || bytes.length !== info.size) throw new Error();
    const key = createPrivateKey({ key: bytes, format: "pem", ...(password && { passphrase: password }) });
    return signerForKey(key, keyId);
  } catch {
    if (bytes?.includes("ENCRYPTED")) throw new Error(gitCredentialErrorCodes.deployKeyLocked);
    throw new Error(gitCredentialErrorCodes.deployKeyInvalid);
  } finally {
    password?.fill(0);
    bytes?.fill(0);
    closeSync(fd);
  }
}
