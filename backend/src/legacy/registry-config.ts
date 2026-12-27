import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GitSignaturePolicy } from "../git-core/signature";

function readGovernance(root: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(join(root, "factory.json"), "utf8"))?.governance;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function readGovernedRegistry(root: string): { registry: string; gitTimeoutSeconds?: number } | undefined {
  const config = readGovernance(root);
  if (typeof config?.registry !== "string" || !config.registry.trim()) return undefined;
  return { registry: resolve(root, config.registry), gitTimeoutSeconds: typeof config.git_timeout_s === "number" ? config.git_timeout_s : undefined };
}

const signatureAlgorithms = [
  "ssh-ed25519", "rsa-sha2-256", "rsa-sha2-512", "ecdsa-sha2-nistp256",
  ...["rsa", "ecdsa-p256", "eddsa-legacy", "ed25519"].flatMap(name =>
    ["sha256", "sha384", "sha512"].map(digest => `${name}-${digest}`)),
];

/** Trust is scoped to the configured host Registry, never to a proposed checkout. */
export function readRegistrySignaturePolicy(root: string, registry: string): GitSignaturePolicy {
  const config = readGovernance(root);
  const denied = { required: true, publicKeys: [], allowedAlgorithms: signatureAlgorithms };
  if (typeof config?.registry !== "string" || resolve(root, config.registry) !== registry) return denied;
  const hostConfig = relative(realpathSync(registry), realpathSync(join(root, "factory.json")));
  if (!isAbsolute(hostConfig) && !hostConfig.startsWith(".." + sep)) return denied;
  const keys = config.git_signature_public_keys;
  if (!Array.isArray(keys) || !keys.every(key => typeof key === "string"
    && /^-----BEGIN PUBLIC KEY-----\s+[a-zA-Z0-9+/=\s]+-----END PUBLIC KEY-----\s*$/.test(key))) return denied;
  const requested = config.git_signature_algorithms;
  const allowedAlgorithms = requested === undefined ? signatureAlgorithms
    : signatureAlgorithms.filter(name => Array.isArray(requested) && requested.includes(name));
  return { required: true, publicKeys: keys, allowedAlgorithms };
}
