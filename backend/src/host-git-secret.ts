import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hash, record, requireExecution } from "./execution-model";
import { VaultStore, vaultRandomBytes } from "./vault";
import { parseGitRemote } from "./git-credentials";

// The execution node never opens the control plane Vault. The owner supplies
// only a local identifier, never an arbitrary secret reference or file path.
export function hostGitSecretRef(rule: Record<string, unknown>) {
  const remote = parseGitRemote(rule.url);
  const token = rule.login === "token";
  const id = token ? rule.identityId : rule.passphraseId;
  requireExecution((token || rule.login === "deploy-key") && remote?.protocol === (token ? "https" : "ssh")
    && typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id)
    && typeof rule.account === "string", "GIT_IDENTITY_INVALID");
  return "vault://" + (token ? "git-identity/" : "git-passphrase/") +
    hash([remote.canonical, rule.account, id]).slice(7);
}

function localVault(root: string, create = false) {
  const directory = realpathSync(root);
  const key = join(directory, "git-vault.key");
  const data = join(directory, "git-vault.json");
  if (create && !lstatSync(key, { throwIfNoEntry: false })) {
    // A lost key needs recovery. Never silently replace it or overwrite a
    // key created concurrently by another owner command.
    requireExecution(!lstatSync(data, { throwIfNoEntry: false }), "GIT_LOGIN_REQUIRED");
    const bytes = vaultRandomBytes(32);
    try { writeFileSync(key, bytes, { mode: 0o600, flag: "wx" }); }
    finally { bytes.fill(0); }
  }
  for (const path of [key, data]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info && path === data && create) continue;
    requireExecution(info?.isFile() && info.nlink === 1 && realpathSync(path) === path
      && (path !== key || info.size === 32)
      && (process.platform === "win32" || info.uid === process.getuid?.() && !(info.mode & 0o077)), "GIT_LOGIN_REQUIRED");
  }
  // Never inherit MAO_VAULT_KEY, MAO_VAULT_PATH, or other manager settings.
  return new VaultStore(data, key, undefined, {});
}

export function readHostGitSecret(root: string, ref: string, expected?: string) {
  const value = localVault(root).get(ref);
  requireExecution(value && (!expected || hash(value) === expected), "GIT_LOGIN_REQUIRED");
  return value;
}

/** Local CLI only. No paired operation can write credentials. */
export function provisionHostGitSecret(root: string, resource: string, value: string) {
  const directory = realpathSync(root);
  const path = join(directory, "git.json");
  const info = lstatSync(path);
  requireExecution(info.isFile() && info.size <= 65536 && realpathSync(path) === path);
  const rules: unknown = JSON.parse(readFileSync(path, "utf8"));
  requireExecution(record(rules) && Object.hasOwn(rules, resource));
  const rule = rules[resource];
  requireExecution(record(rule) && rule.enabled === true && value.length > 0 && value.length <= 8192
    && !/[\r\n\0]/.test(value) && (rule.login !== "token" || /^[!-~]+$/.test(value)));
  const ref = hostGitSecretRef(rule);
  localVault(directory, true).put(ref, value);
}
